import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HeterogeneousRoleDispatcher,
  ScriptedFakeAgentDriver,
} from "@foundry/agent-drivers";
import {
  type CartridgeManifest,
  FrozenClock,
  loadCartridgeManifestFile,
} from "@foundry/contracts";
import { CrucibleSandboxManager, HostSlotGovernor } from "@foundry/crucible-sandbox";
import { DecisionGatewayService, LocalApiCliAdapter } from "@foundry/decision-gateway";
import { FoundryStateStore } from "@foundry/state-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FoundryOrchestrator,
  NightlyRetroAuditor,
} from "../src/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const EXAMPLE_MANIFEST_PATH = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");
const TEST_HMAC_SECRET = "orchestrator-test-hmac-secret-32-bytes-key";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function buildValidG4Message(subject: string): string {
  return [
    subject,
    "",
    "Fix discount clamping bug and add runtime Revert-to-Red regression coverage.",
    "",
    "Before-fix reproduction (base 0516028):",
    "- discount.test.mjs: FAIL — off-by-one returned 79 instead of 80",
    "",
    "Verified (darwin-arm64, Node v26.15.1, isolated temp HOME):",
    "- guard:oss & tests/guards: ok",
    "- pnpm typecheck && pnpm build: ok",
    "- node --test: ok (10ms)",
    "- Revert-to-Red check: reverted discount.mjs to merge-base and observed runtime AssertionError",
    "",
    "Not run: live external SaaS billing gateway.",
  ].join("\n");
}

describe("@foundry/orchestrator — End-to-End 7-Agent Loop, Rebase, Soak Promoter & Nightly Retro", () => {
  let tempRoot = "";
  let originDir = "";
  let clock: FrozenClock;
  let store: FoundryStateStore;
  let crucibleManager: CrucibleSandboxManager;
  let slotGovernor: HostSlotGovernor;
  let manifest: CartridgeManifest;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-orchestrator-e2e-"));
    originDir = path.join(tempRoot, "origin-cartridge");
    fs.mkdirSync(originDir, { recursive: true });

    git(originDir, ["init", "-b", "main"]);
    git(originDir, ["config", "user.name", "LogiBricks.AI Labs"]);
    git(originDir, ["config", "user.email", "contact@logibricks.ai"]);

    const seedFiles: Record<string, string> = {
      "CLAUDE.md": ["@AGENTS.md", "@LESSONS.md", ""].join("\n"),
      "AGENTS.md": "# Cartridge Rules\n",
      "LESSONS.md": "# Cartridge Lessons\n",
      "docs/code-standards.md": "# Standards\n",
      "scripts/guard.mjs": 'process.stdout.write("guards ok\\n");\n',
      "packages/contracts/billing.mjs": "export const SCHEMA_V = 1;\n",
      "packages/billing/discount.mjs":
        "export function calcNet(price, discount) {\n  return price - discount - 1; // buggy\n}\n",
      "packages/billing/tax.mjs": "export function calcTax(amount) {\n  return amount * 0.1;\n}\n",
    };

    for (const [rel, content] of Object.entries(seedFiles)) {
      const abs = path.join(originDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }

    git(originDir, ["add", "-A"]);
    git(originDir, ["commit", "-m", "chore: seed target cartridge"]);

    clock = new FrozenClock("2026-06-15T12:00:00.000Z");
    const dataDir = path.join(tempRoot, "foundry-data");
    store = new FoundryStateStore({
      dbPath: path.join(dataDir, "foundry.sqlite"),
      clock,
    });
    crucibleManager = new CrucibleSandboxManager({
      worktreeRoot: path.join(tempRoot, "worktrees.repo"),
      dataDir,
      allowTempRootForTesting: true,
    });
    slotGovernor = new HostSlotGovernor({ lightSlots: 2, heavySlots: 1 });

    const baseManifest = loadCartridgeManifestFile(EXAMPLE_MANIFEST_PATH);
    manifest = {
      ...baseManifest,
      boundaries: {
        ...baseManifest.boundaries,
        test_globs: ["**/*.test.mjs", "tests/**"],
      },
      verification: {
        ...baseManifest.verification,
        guards_cmd: `${process.execPath} scripts/guard.mjs`,
        targeted_test_cmd: `${process.execPath} --test {{test_files}}`,
        ui_preview: {
          ...baseManifest.verification.ui_preview!,
          enabled: false,
        },
      },
      decision_gateway: {
        ...baseManifest.decision_gateway,
        notify_channels: ["local-api"],
      },
    };

    const mirrorPath = crucibleManager.mirrorPool.ensureBareMirror(manifest.project.id, originDir);
    store.upsertProject({ manifest, bareMirrorPath: mirrorPath });
  });

  afterEach(() => {
    store.close();
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("drives full 7-role pipeline: G3 rejects tautological test at 0 review tokens -> orthogonal Codex rejects once -> approves -> --match-head-commit merge -> edge/rc/stable soak -> COMPLETED", async () => {
    let reviewerInvocations = 0;

    // Role 3 (Claude Code):
    // - Call 0: commits tautological test (`assert.equal(1, 1)`) -> must be caught by Gate G3 BEFORE Codex is ever called!
    // - Call 1: commits real Red-to-Green fix, but missing negative discount clamp -> Codex rejects in Round 1!
    // - Call 2: adds negative discount clamp + updates contracts -> passes G1..G4 + Codex approves!
    const claudeImplementer = new ScriptedFakeAgentDriver({
      driverId: "claude-code",
      modelFamily: "anthropic",
      handler: (req, callIdx) => {
        const wt = req.worktreePath;
        if (callIdx === 0) {
          fs.writeFileSync(
            path.join(wt, "packages/billing/discount.mjs"),
            "export function calcNet(price, discount) {\n  return price - discount;\n}\n",
            "utf8",
          );
          fs.writeFileSync(
            path.join(wt, "packages/billing/discount.test.mjs"),
            'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("tautological", () => { assert.equal(1, 1); });\n',
            "utf8",
          );
          git(wt, ["add", "-A"]);
          git(wt, ["commit", "-m", buildValidG4Message("fix(billing): first attempt with weak test")]);
        } else if (callIdx === 1) {
          // Verify reviewer was NEVER invoked on call 0's tautological test!
          expect(reviewerInvocations).toBe(0);
          expect(req.prompt).toContain("TAUTOLOGICAL_TEST_STAYED_GREEN");

          fs.writeFileSync(
            path.join(wt, "packages/billing/discount.test.mjs"),
            [
              'import test from "node:test";',
              'import assert from "node:assert/strict";',
              'import { calcNet } from "./discount.mjs";',
              'test("calcNet removes off-by-one", () => { assert.equal(calcNet(100, 20), 80); });',
              "",
            ].join("\n"),
            "utf8",
          );
          git(wt, ["add", "-A"]);
          git(wt, ["commit", "--amend", "-m", buildValidG4Message("fix(billing): real red-to-green test")]);
        } else {
          expect(req.prompt).toContain("Clamp negative discount");
          fs.writeFileSync(
            path.join(wt, "packages/billing/discount.mjs"),
            "export function calcNet(price, discount) {\n  return price - Math.max(0, discount);\n}\n",
            "utf8",
          );
          fs.writeFileSync(
            path.join(wt, "packages/contracts/billing.mjs"),
            "export const SCHEMA_V = 2;\n",
            "utf8",
          );
          fs.writeFileSync(
            path.join(wt, "packages/billing/discount.test.mjs"),
            [
              'import test from "node:test";',
              'import assert from "node:assert/strict";',
              'import { calcNet } from "./discount.mjs";',
              'test("calcNet removes off-by-one and clamps negative discounts", () => {',
              "  assert.equal(calcNet(100, 20), 80);",
              "  assert.equal(calcNet(100, -15), 100);",
              "});",
              "",
            ].join("\n"),
            "utf8",
          );
          git(wt, ["add", "-A"]);
          git(wt, [
            "commit",
            "--amend",
            "-m",
            buildValidG4Message("fix(billing): clamp negative discounts in calcNet"),
          ]);
        }
        return { ok: true, outputText: "Implementer turn complete" };
      },
    });

    const codexReviewer = new ScriptedFakeAgentDriver({
      driverId: "codex",
      modelFamily: "openai",
      handler: () => {
        reviewerInvocations += 1;
        if (reviewerInvocations === 1) {
          return {
            ok: true,
            outputText: JSON.stringify({
              approved: false,
              summary: "Negative discount increases price unexpectedly.",
              quantifiedFindings: ["Clamp negative discount to 0 in calcNet(100, -15)"],
            }),
          };
        }
        return {
          ok: true,
          outputText: JSON.stringify({
            approved: true,
            summary: "All boundary invariants and Revert-to-Red checks verified.",
          }),
        };
      },
    });

    const dispatcher = new HeterogeneousRoleDispatcher([claudeImplementer, codexReviewer]);
    const gateway = new DecisionGatewayService({
      stateStore: store,
      hmacSecret: TEST_HMAC_SECRET,
      clock,
      adapters: [new LocalApiCliAdapter({ hmacSecret: TEST_HMAC_SECRET, clock })],
    });

    const orchestrator = new FoundryOrchestrator({
      stateStore: store,
      crucibleManager,
      slotGovernor,
      roleDispatcher: dispatcher,
      decisionGateway: gateway,
      clock,
    });

    store.enqueueTask({
      id: "task-e2e-1",
      projectId: manifest.project.id,
      title: "Fix calcNet off-by-one rounding",
      priority: 0,
    });

    const report = await orchestrator.processNextOrResumedTask();
    expect(report.status).toBe("SOAKING");
    expect(report.implementerDriverId).toBe("claude-code");
    expect(report.reviewerDriverId).toBe("codex");
    expect(reviewerInvocations).toBe(2);

    // RepoGraph detected `packages/contracts/billing.mjs` -> triggered downstream `acme-ext-packs`!
    expect(report.triggeredDownstreamTargets?.map((t) => t.downstreamProjectId)).toEqual([
      "acme-ext-packs",
    ]);

    // Worktree was verified-merged into bare mirror `main` and reaped cleanly!
    expect(orchestrator.getActiveCrucible("task-e2e-1")).toBeUndefined();
    const mergedMainSha = crucibleManager.mirrorPool.resolveRef(manifest.project.id, "refs/heads/main");
    expect(mergedMainSha).toBe(report.task?.merged_sha);

    // Drive Staged Soak Release Promoter across edge (0h) -> rc (24h) -> stable (48h) -> COMPLETED!
    // edge (0h soak) promotes immediately to rc!
    const toRc = await orchestrator.releasePromoter.runScheduledSoakTick({
      taskId: "task-e2e-1",
      manifest,
      releaseCwd: tempRoot,
    });
    expect(toRc.action).toBe("PROMOTED_TO_NEXT_CHANNEL");
    expect(toRc.nextChannel).toBe("rc");

    // 12h into rc's 24h soak -> STILL_SOAKING.
    clock.advanceMs(12 * 3_600_000);
    const midRc = await orchestrator.releasePromoter.runScheduledSoakTick({
      taskId: "task-e2e-1",
      manifest,
      releaseCwd: tempRoot,
    });
    expect(midRc.action).toBe("STILL_SOAKING");

    // Remaining 12h -> promotes rc -> stable (48h soak)!
    clock.advanceMs(12 * 3_600_000);
    const toStable = await orchestrator.releasePromoter.runScheduledSoakTick({
      taskId: "task-e2e-1",
      manifest,
      releaseCwd: tempRoot,
    });
    expect(toStable.action).toBe("PROMOTED_TO_NEXT_CHANNEL");
    expect(toStable.nextChannel).toBe("stable");

    // Complete 48h stable soak -> task reaches terminal COMPLETED!
    clock.advanceMs(48 * 3_600_000);
    const done = await orchestrator.releasePromoter.runScheduledSoakTick({
      taskId: "task-e2e-1",
      manifest,
      releaseCwd: tempRoot,
    });
    expect(done.action).toBe("COMPLETED");
    expect(done.task.state).toBe("COMPLETED");
    expect(store.listReleasesForTask("task-e2e-1").map((r) => r.channel)).toEqual([
      "edge",
      "rc",
      "stable",
    ]);
  });

  it("parks G1 redline tasks non-blockingly, resumes on resolution, rebases cleanly onto concurrent main commits, and aborts rc soak on regression labels", async () => {
    // Advance bare mirror `main` with a concurrent commit on adjacent `tax.mjs` AFTER we record initial baseSha!
    const initialMainSha = crucibleManager.mirrorPool.resolveRef(manifest.project.id, "refs/heads/main");

    let implTurn = 0;
    const claudeDriver = new ScriptedFakeAgentDriver({
      driverId: "claude-code",
      modelFamily: "anthropic",
      handler: (req) => {
        implTurn += 1;
        const wt = req.worktreePath;
        fs.mkdirSync(path.join(wt, ".github/workflows"), { recursive: true });
        fs.writeFileSync(
          path.join(wt, ".github/workflows/ci.yml"),
          "name: ci\n",
          "utf8",
        );
        fs.writeFileSync(
          path.join(wt, "packages/billing/discount.mjs"),
          "export function calcNet(price, discount) {\n  return price - discount;\n}\n",
          "utf8",
        );
        fs.writeFileSync(
          path.join(wt, "packages/billing/discount.test.mjs"),
          [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { calcNet } from "./discount.mjs";',
            'test("calcNet exact", () => { assert.equal(calcNet(50, 10), 40); });',
            "",
          ].join("\n"),
          "utf8",
        );
        git(wt, ["add", "-A"]);
        git(wt, ["commit", "-m", buildValidG4Message("fix(billing): fix calcNet and add ci workflow")]);
        return { ok: true, outputText: "Committed candidate" };
      },
    });

    const codexDriver = new ScriptedFakeAgentDriver({
      driverId: "codex",
      modelFamily: "openai",
      handler: () => ({
        ok: true,
        outputText: JSON.stringify({ approved: true, summary: "Rebased diff clean." }),
      }),
    });

    const gateway = new DecisionGatewayService({
      stateStore: store,
      hmacSecret: TEST_HMAC_SECRET,
      clock,
      adapters: [new LocalApiCliAdapter({ hmacSecret: TEST_HMAC_SECRET, clock })],
    });
    const orchestrator = new FoundryOrchestrator({
      stateStore: store,
      crucibleManager,
      slotGovernor,
      roleDispatcher: new HeterogeneousRoleDispatcher([claudeDriver, codexDriver]),
      decisionGateway: gateway,
      clock,
    });

    store.enqueueTask({
      id: "task-concurrent-redline",
      projectId: manifest.project.id,
      title: "Update workflow and calcNet concurrently",
      baseSha: initialMainSha,
    });

    // Step 1: Parks at Gate G1 (`HARM_REDLINE` on `.github/workflows/ci.yml`), releasing LightSlot!
    const parkedReport = await orchestrator.processNextOrResumedTask();
    expect(parkedReport.status).toBe("PARKED_AWAITING_HUMAN");
    expect(parkedReport.task?.state).toBe("AWAITING_HUMAN");
    expect(slotGovernor.snapshot().light.inUse).toBe(0);

    // While Task 2 is parked awaiting human approval, another commit lands on `origin` and syncs into bare mirror `main`!
    fs.writeFileSync(
      path.join(originDir, "packages/billing/tax.mjs"),
      "export function calcTax(amount) {\n  return amount * 0.15; // concurrent tax update\n}\n",
      "utf8",
    );
    git(originDir, ["add", "-A"]);
    git(originDir, ["commit", "-m", "feat(tax): update tax rate to 15%"]);
    const concurrentMainSha = git(originDir, ["rev-parse", "HEAD"]);
    crucibleManager.mirrorPool.ensureBareMirror(manifest.project.id, originDir);
    expect(
      crucibleManager.mirrorPool.resolveRef(manifest.project.id, "refs/heads/main"),
    ).toBe(concurrentMainSha);

    // Step 2: Maintainer approves the redline ticket -> resumes at ANVIL_GATING -> rebases onto concurrentMainSha -> merges BOTH changes!
    const ticket = store.getDecisionTicket(parkedReport.ticketId!)!;
    store.resolveDecisionTicket({
      resolutionId: "res-unlock-ci",
      ticketId: ticket.id,
      selectedOptionId: "unlock-redline",
      actorId: "maintainer@example.com",
      channel: "local-api",
      deliveryId: "deliv-unlock-1",
      reviewedHeadSha: ticket.base_head_sha,
      rawPayloadSha256: "f".repeat(64),
    });

    const resumedReport = await orchestrator.processNextOrResumedTask({
      taskId: "task-concurrent-redline",
    });
    expect(resumedReport.status).toBe("SOAKING");
    expect(implTurn).toBe(1); // Did NOT re-run implementer unnecessarily!

    // Verify bare mirror `main` contains BOTH the concurrent `tax.mjs` commit AND `task-concurrent-redline`'s commit!
    const mirrorDir = crucibleManager.mirrorPool.getMirrorPath(manifest.project.id);
    const mergedTaxContent = git(mirrorDir, ["show", "refs/heads/main:packages/billing/tax.mjs"]);
    const mergedDiscountContent = git(mirrorDir, [
      "show",
      "refs/heads/main:packages/billing/discount.mjs",
    ]);
    expect(mergedTaxContent).toContain("0.15");
    expect(mergedDiscountContent).toContain("return price - discount;");

    // Step 3: Promote edge -> rc, then inject `"regression:rc"` label during rc soak -> aborts into FAILED with DegradationAlertIssue!
    const relLease = store.acquireLease({
      resourceKey: "task:task-concurrent-redline",
      ownerWorkerId: "promoter",
      ttlMs: 60_000,
    });
    await orchestrator.releasePromoter.evaluateSoakTick({
      taskId: "task-concurrent-redline",
      fencingToken: relLease.fencing_token,
      manifest,
      releaseCwd: tempRoot,
    });

    const aborted = await orchestrator.releasePromoter.evaluateSoakTick({
      taskId: "task-concurrent-redline",
      fencingToken: relLease.fencing_token,
      manifest,
      releaseCwd: tempRoot,
      activeRegressionLabels: ["regression:rc"],
    });
    expect(aborted.action).toBe("ABORTED_REGRESSION");
    expect(aborted.task.state).toBe("FAILED");
    expect(aborted.degradationAlert?.matchedLabels).toEqual(["regression:rc"]);
  });

  it("NightlyRetroAuditor counts distinct UTC dates and promotes 3-day recurring Sparks into Alloy (docs/code-standards.md)", () => {
    const auditor = new NightlyRetroAuditor({ escalationDayThreshold: 3 });
    const seedLessons = fs.readFileSync(path.join(REPO_ROOT, "LESSONS.md"), "utf8");
    const seedStandards = fs.readFileSync(path.join(REPO_ROOT, "docs/code-standards.md"), "utf8");

    const recurringIncident = {
      ruleTitle: "Always validate integer port bounds before binding ephemeral preview servers.",
      why: "Unvalidated NaN port numbers cause silent binding to random OS interfaces.",
      actionableRule: "Parse and check `1 <= port <= 65535` with FailClosedError before `server.listen`.",
    };

    // Day 1 + two duplicate incidents on Day 2 -> Seen: 2× (MUST NOT promote yet!).
    const afterDay2 = auditor.auditAndPromote({
      lessonsMarkdown: seedLessons,
      standardsMarkdown: seedStandards,
      incidents: [
        { ...recurringIncident, evidenceRef: "task-101", observedDateUtc: "2026-06-13" },
        { ...recurringIncident, evidenceRef: "task-108", observedDateUtc: "2026-06-14" },
        { ...recurringIncident, evidenceRef: "task-109", observedDateUtc: "2026-06-14" },
      ],
      newCursorTag: "nightly-2026-06-14",
      auditedAtIso: "2026-06-14T23:59:00.000Z",
    });

    expect(afterDay2.alloyPromotions).toEqual([]);
    expect(afterDay2.updatedLessonsMarkdown).toContain("Seen: 2× (2026-06-13, 2026-06-14)");

    // Day 3 -> Seen reaches 3× across 3 distinct UTC dates -> promoted permanently to Alloy!
    const afterDay3 = auditor.auditAndPromote({
      lessonsMarkdown: afterDay2.updatedLessonsMarkdown,
      standardsMarkdown: afterDay2.updatedStandardsMarkdown,
      incidents: [
        { ...recurringIncident, evidenceRef: "task-120", observedDateUtc: "2026-06-15" },
      ],
      newCursorTag: "nightly-2026-06-15",
      auditedAtIso: "2026-06-15T23:59:00.000Z",
    });

    expect(afterDay3.alloyPromotions).toHaveLength(1);
    expect(afterDay3.alloyPromotions[0]?.seenDaysCount).toBe(3);
    expect(afterDay3.updatedLessonsMarkdown).toContain(
      "<!-- reviewed-through: nightly-2026-06-15 (2026-06-15T23:59:00.000Z) -->",
    );
    expect(afterDay3.updatedLessonsMarkdown).toContain(
      "Seen: 3× (2026-06-13, 2026-06-14, 2026-06-15)",
    );
    expect(afterDay3.updatedStandardsMarkdown).toContain(
      "## 4. Auto-Promoted Alloy Rules (3-Strike Escalations)",
    );
    expect(afterDay3.updatedStandardsMarkdown).toContain(recurringIncident.ruleTitle);
  });

  it("heartbeats active task lease automatically across long multi-minute implementer and reviewer turns", async () => {
    const slowImplementer = new ScriptedFakeAgentDriver({
      driverId: "codex",
      modelFamily: "openai",
      handler: async (req) => {
        const wt = req.worktreePath;
        await new Promise((r) => setTimeout(r, 45));
        clock.advanceMs(60);
        await new Promise((r) => setTimeout(r, 45));
        clock.advanceMs(60);

        fs.writeFileSync(
          path.join(wt, "packages/billing/discount.mjs"),
          "export function calcNet(price, discount) {\n  return Math.max(0, price - Math.max(0, discount));\n}\n",
          "utf8",
        );
        fs.writeFileSync(
          path.join(wt, "packages/billing/discount.test.mjs"),
          [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { calcNet } from "./discount.mjs";',
            'test("calcNet", () => { assert.equal(calcNet(100, 20), 80); });',
            "",
          ].join("\n"),
          "utf8",
        );
        git(wt, ["add", "-A"]);
        git(wt, ["commit", "-m", buildValidG4Message("fix(billing): fix discount calculation under short lease TTL")]);
        return { ok: true, outputText: "implemented" };
      },
    });

    const slowReviewer = new ScriptedFakeAgentDriver({
      driverId: "grok",
      modelFamily: "xai",
      handler: async () => {
        await new Promise((r) => setTimeout(r, 45));
        clock.advanceMs(60);
        return {
          ok: true,
          outputText: JSON.stringify({ approved: true, summary: "Orthogonal Grok approved." }),
        };
      },
    });

    const customManifest: CartridgeManifest = {
      ...manifest,
      agents: {
        ...manifest.agents!,
        implementer: { primary: "codex", fallback: "kimi", max_turns: 4 },
        reviewer: { primary: "grok", fallback: "kimi", require_orthogonal_family: true },
      },
    };
    store.upsertProject({
      manifest: customManifest,
      bareMirrorPath: crucibleManager.mirrorPool.getMirrorPath(customManifest.project.id),
    });

    const orchestrator = new FoundryOrchestrator({
      stateStore: store,
      crucibleManager,
      slotGovernor,
      roleDispatcher: new HeterogeneousRoleDispatcher([slowImplementer, slowReviewer]),
      decisionGateway: new DecisionGatewayService({
        stateStore: store,
        hmacSecret: TEST_HMAC_SECRET,
        clock,
      }),
      clock,
    });

    store.enqueueTask({
      id: "task-heartbeat-ttl",
      projectId: customManifest.project.id,
      title: "Verify automatic task lease heartbeating across 180ms with 90ms lease TTL",
      priority: 0,
    });

    // Total simulated elapsed clock is 180ms (> 90ms initial leaseTtlMs!), kept alive by automatic 30ms heartbeats!
    const report = await orchestrator.processNextOrResumedTask({
      leaseTtlMs: 90,
    });
    expect(report.status).toBe("SOAKING");
    expect(report.implementerDriverId).toBe("codex");
    expect(report.reviewerDriverId).toBe("grok");
  });
});
