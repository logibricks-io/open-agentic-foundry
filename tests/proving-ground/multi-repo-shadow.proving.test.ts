import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HeterogeneousRoleDispatcher,
  ScriptedFakeAgentDriver,
} from "@foundry/agent-drivers";
import { runFoundryCli } from "@foundry/cli";
import {
  type CartridgeManifest,
  FrozenClock,
  loadCartridgeManifestFile,
} from "@foundry/contracts";
import { CrucibleSandboxManager, HostSlotGovernor } from "@foundry/crucible-sandbox";
import { DecisionGatewayService, LocalApiCliAdapter } from "@foundry/decision-gateway";
import { FoundryOrchestrator, PairedCapsuleExecutor } from "@foundry/orchestrator";
import { FoundryStateStore } from "@foundry/state-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildG4CommitMessage, gitExec } from "./synthetic-cartridge-harness.js";

const M4_HMAC_SECRET = "m4-multi-repo-shadow-hmac-secret-32bytes!";

describe("Tier-3 / Milestone 4: Multi-Repo Cartridge Onboarding, Paired Capsules & Shadow Mode Burn-In", () => {
  let tempRoot = "";
  let coreOrigin = "";
  let extOrigin = "";
  let clock: FrozenClock;
  let stateStore: FoundryStateStore;
  let crucibleManager: CrucibleSandboxManager;
  let coreInitialSha = "";
  let extInitialSha = "";

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-m4-multirepo-"));
    coreOrigin = path.join(tempRoot, "origins", "core-platform");
    extOrigin = path.join(tempRoot, "origins", "ext-packs");
    fs.mkdirSync(coreOrigin, { recursive: true });
    fs.mkdirSync(extOrigin, { recursive: true });

    for (const dir of [coreOrigin, extOrigin]) {
      gitExec(dir, ["init", "-b", "main"]);
      gitExec(dir, ["config", "user.name", "LogiBricks.AI Labs"]);
      gitExec(dir, ["config", "user.email", "contact@logibricks.ai"]);
      fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}\n", "utf8");
    }

    clock = new FrozenClock("2026-06-15T12:00:00.000Z");

    // 1. Onboard BOTH repositories via `foundry init --with-guard-die` (and `--sibling-link` on downstream)!
    const noopIo = {
      cwd: tempRoot,
      clock,
      stdout: () => undefined,
      stderr: () => undefined,
    };

    const coreInitCode = await runFoundryCli(
      [
        "init",
        "--target",
        coreOrigin,
        "--project-id",
        "acme-core-platform",
        "--repo",
        "acme-org/core-platform",
        "--with-guard-die",
      ],
      noopIo,
    );
    expect(coreInitCode).toBe(0);

    const extInitCode = await runFoundryCli(
      [
        "init",
        "--target",
        extOrigin,
        "--project-id",
        "acme-ext-packs",
        "--repo",
        "acme-org/ext-packs",
        "--sibling-link",
        "../core-platform:acme-core-platform",
        "--with-guard-die",
      ],
      noopIo,
    );
    expect(extInitCode).toBe(0);

    // Seed production contract in upstream (`core-platform`) & sibling consumer in downstream (`ext-packs`).
    fs.mkdirSync(path.join(coreOrigin, "packages/contracts"), { recursive: true });
    fs.writeFileSync(
      path.join(coreOrigin, "packages/contracts/plugin-api.mjs"),
      [
        "export const PLUGIN_PROTOCOL_VERSION = 1;",
        "export function formatPluginHeader(pluginId) {",
        "  return `v1:${pluginId}`;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.mkdirSync(path.join(coreOrigin, "catalog"), { recursive: true });
    fs.writeFileSync(
      path.join(coreOrigin, "catalog/ext-packs-lock.json"),
      '{"extPacksCommit":"initial"}\n',
      "utf8",
    );

    // Downstream imports directly across `../../core-platform/packages/contracts/plugin-api.mjs`!
    fs.mkdirSync(path.join(extOrigin, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(extOrigin, "src/adapter.mjs"),
      [
        'import { formatPluginHeader } from "../../core-platform/packages/contracts/plugin-api.mjs";',
        "export function buildExtEnvelope(name) {",
        "  return `[ext] ${formatPluginHeader(name)}`;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    gitExec(coreOrigin, ["add", "-A"]);
    gitExec(coreOrigin, ["commit", "-m", "chore: onboard core-platform cartridge"]);
    coreInitialSha = gitExec(coreOrigin, ["rev-parse", "HEAD"]);

    gitExec(extOrigin, ["add", "-A"]);
    gitExec(extOrigin, ["commit", "-m", "chore: onboard ext-packs cartridge"]);
    extInitialSha = gitExec(extOrigin, ["rev-parse", "HEAD"]);

    const dataDir = path.join(tempRoot, "foundry-data");
    stateStore = new FoundryStateStore({
      dbPath: path.join(dataDir, "foundry.sqlite"),
      clock,
    });
    crucibleManager = new CrucibleSandboxManager({
      dataDir,
      worktreeRoot: path.join(tempRoot, "worktrees.repo"),
      allowTempRootForTesting: true,
    });

    const coreLoaded = loadCartridgeManifestFile(path.join(coreOrigin, ".foundry/manifest.yaml"));
    const coreManifest: CartridgeManifest = {
      ...coreLoaded,
      verification: {
        ...coreLoaded.verification,
        guards_cmd: `${process.execPath} .foundry/guards.mjs`,
        targeted_test_cmd: `${process.execPath} --test {{test_files}}`,
      },
      project: {
        ...coreLoaded.project,
        downstream_dependents: [
          {
            project_id: "acme-ext-packs",
            repo: "acme-org/ext-packs",
            trigger_on_globs: ["packages/contracts/**"],
            post_release_sync: {
              enabled: true,
              lockfile_globs: ["catalog/ext-packs-lock.json"],
            },
          },
        ],
      },
      release: {
        strategy: "direct-merge",
        require_head_sha_match: true,
        channels: [],
      },
    };

    const extLoaded = loadCartridgeManifestFile(path.join(extOrigin, ".foundry/manifest.yaml"));
    const extManifest: CartridgeManifest = {
      ...extLoaded,
      verification: {
        ...extLoaded.verification,
        guards_cmd: `${process.execPath} .foundry/guards.mjs`,
        targeted_test_cmd: `${process.execPath} --test {{test_files}}`,
      },
      release: {
        strategy: "direct-merge",
        require_head_sha_match: true,
        channels: [],
      },
    };

    const coreMirror = crucibleManager.mirrorPool.ensureBareMirror(
      coreManifest.project.id,
      coreOrigin,
    );
    const extMirror = crucibleManager.mirrorPool.ensureBareMirror(
      extManifest.project.id,
      extOrigin,
    );

    stateStore.upsertProject({ manifest: coreManifest, bareMirrorPath: coreMirror });
    stateStore.upsertProject({ manifest: extManifest, bareMirrorPath: extMirror });
  });

  afterEach(() => {
    stateStore.close();
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  function createPairedOrchestrator(): {
    orchestrator: FoundryOrchestrator;
    capsuleExecutor: PairedCapsuleExecutor;
  } {
    const implementer = new ScriptedFakeAgentDriver({
      driverId: "claude-code",
      modelFamily: "anthropic",
      handler: (req) => {
        const wt = req.worktreePath;
        fs.mkdirSync(path.join(wt, "tests"), { recursive: true });
        if (req.taskId.startsWith("up-")) {
          fs.writeFileSync(
            path.join(wt, "packages/contracts/plugin-api.mjs"),
            [
              "export const PLUGIN_PROTOCOL_VERSION = 2;",
              "export function formatPluginHeader(pluginId) {",
              "  return `v2:${pluginId}`;",
              "}",
              "",
            ].join("\n"),
            "utf8",
          );
          fs.writeFileSync(
            path.join(wt, "tests/plugin-api.test.mjs"),
            [
              'import test from "node:test";',
              'import assert from "node:assert/strict";',
              'import { formatPluginHeader } from "../packages/contracts/plugin-api.mjs";',
              'test("upgrades header format to v2", () => {',
              '  assert.equal(formatPluginHeader("billing"), "v2:billing");',
              "});",
              "",
            ].join("\n"),
            "utf8",
          );
          gitExec(wt, ["add", "-A"]);
          gitExec(wt, [
            "commit",
            "-m",
            buildG4CommitMessage({
              subject: "feat(contracts): upgrade formatPluginHeader protocol prefix to v2",
              summary: "Advance plugin contract header prefix from v1 to v2.",
            }),
          ]);
        } else {
          // Downstream modifies adapter to expect v2 from sibling `../core-platform` symlink!
          fs.writeFileSync(
            path.join(wt, "src/adapter.mjs"),
            [
              'import { formatPluginHeader } from "../../core-platform/packages/contracts/plugin-api.mjs";',
              "export function buildExtEnvelope(name) {",
              "  return `[ext-v2] ${formatPluginHeader(name)}`;",
              "}",
              "",
            ].join("\n"),
            "utf8",
          );
          fs.writeFileSync(
            path.join(wt, "tests/adapter.test.mjs"),
            [
              'import test from "node:test";',
              'import assert from "node:assert/strict";',
              'import { buildExtEnvelope } from "../src/adapter.mjs";',
              'test("formats v2 envelope across SiblingLinkResolver", () => {',
              '  assert.equal(buildExtEnvelope("ledger"), "[ext-v2] v2:ledger");',
              "});",
              "",
            ].join("\n"),
            "utf8",
          );
          gitExec(wt, ["add", "-A"]);
          gitExec(wt, [
            "commit",
            "-m",
            buildG4CommitMessage({
              subject: "feat(ext): adopt v2 plugin header envelope",
              summary: "Update downstream extension envelope against paired v2 contract.",
            }),
          ]);
        }
        return { ok: true, outputText: "paired turn complete" };
      },
    });

    const reviewer = new ScriptedFakeAgentDriver({
      driverId: "codex",
      modelFamily: "openai",
      handler: () => ({
        ok: true,
        outputText: JSON.stringify({
          approved: true,
          summary: "Cross-repo contract and Revert-to-Red tests verified.",
        }),
      }),
    });

    const gateway = new DecisionGatewayService({
      stateStore,
      hmacSecret: M4_HMAC_SECRET,
      clock,
      adapters: [new LocalApiCliAdapter({ hmacSecret: M4_HMAC_SECRET, clock })],
    });

    const orchestrator = new FoundryOrchestrator({
      stateStore,
      crucibleManager,
      slotGovernor: new HostSlotGovernor({ lightSlots: 2, heavySlots: 1 }),
      roleDispatcher: new HeterogeneousRoleDispatcher([implementer, reviewer]),
      decisionGateway: gateway,
      clock,
    });

    return {
      orchestrator,
      capsuleExecutor: new PairedCapsuleExecutor(orchestrator),
    };
  }

  it("verifies cross-repo PairedCapsule in `--shadow-merge` burn-in mode without mutating bare mirror main branches", async () => {
    const { orchestrator, capsuleExecutor } = createPairedOrchestrator();

    capsuleExecutor.enqueuePairedCapsule({
      capsuleId: "cap-shadow-1",
      upstreamTask: {
        id: "up-shadow-1",
        projectId: "acme-core-platform",
        title: "Upgrade plugin contract to v2 (shadow)",
        priority: 0,
      },
      downstreamTasks: [
        {
          id: "down-shadow-1",
          projectId: "acme-ext-packs",
          title: "Adopt v2 plugin contract in ext-packs (shadow)",
          priority: 0,
        },
      ],
    });

    const shadowResult = await capsuleExecutor.executePairedCapsule({
      capsuleId: "cap-shadow-1",
      shadowMergeOnly: true,
    });

    expect(shadowResult.upstreamReport.status).toBe("SHADOW_READY_TO_MERGE");
    expect(shadowResult.downstreamReports[0]?.status).toBe("SHADOW_READY_TO_MERGE");
    expect(shadowResult.enqueuedLockfileSyncTasks).toEqual([]);

    // Neither upstream nor downstream bare mirror `main` moved during `--shadow-merge`!
    expect(
      crucibleManager.mirrorPool.resolveRef("acme-core-platform", "refs/heads/main"),
    ).toBe(coreInitialSha);
    expect(
      crucibleManager.mirrorPool.resolveRef("acme-ext-packs", "refs/heads/main"),
    ).toBe(extInitialSha);

    // Clean up shadow Crucible worktrees after human audit pass.
    orchestrator.discardActiveShadowCrucible("down-shadow-1");
    orchestrator.discardActiveShadowCrucible("up-shadow-1");
  });

  it("executes full cross-repo PairedCapsule DAG merge and auto-enqueues upstream post-release lockfile sync task", async () => {
    const { capsuleExecutor } = createPairedOrchestrator();

    capsuleExecutor.enqueuePairedCapsule({
      capsuleId: "cap-prod-1",
      upstreamTask: {
        id: "up-prod-1",
        projectId: "acme-core-platform",
        title: "Upgrade plugin contract to v2",
        priority: 0,
      },
      downstreamTasks: [
        {
          id: "down-prod-1",
          projectId: "acme-ext-packs",
          title: "Adopt v2 plugin contract in ext-packs",
          priority: 0,
        },
      ],
    });

    const prodResult = await capsuleExecutor.executePairedCapsule({
      capsuleId: "cap-prod-1",
      shadowMergeOnly: false,
    });

    expect(prodResult.capsule.status).toBe("COMPLETED");
    expect(prodResult.upstreamReport.status).toBe("COMPLETED");
    expect(prodResult.downstreamReports[0]?.status).toBe("COMPLETED");

    // Both upstream and downstream `main` branches advanced cleanly!
    expect(
      crucibleManager.mirrorPool.resolveRef("acme-core-platform", "refs/heads/main"),
    ).not.toBe(coreInitialSha);
    expect(
      crucibleManager.mirrorPool.resolveRef("acme-ext-packs", "refs/heads/main"),
    ).not.toBe(extInitialSha);

    // Upstream lockfile-sync PR task (`catalog/ext-packs-lock.json`) was auto-enqueued!
    expect(prodResult.enqueuedLockfileSyncTasks).toHaveLength(1);
    const syncTask = prodResult.enqueuedLockfileSyncTasks[0]!;
    expect(syncTask.project_id).toBe("acme-core-platform");
    expect(syncTask.state).toBe("QUEUED");
    expect(syncTask.title).toContain("catalog/ext-packs-lock.json");
  });
});
