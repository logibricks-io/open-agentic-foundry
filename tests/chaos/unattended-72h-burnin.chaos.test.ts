import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ScriptedFakeAgentDriver } from "@foundry/agent-drivers";
import { FoundryDaemonRuntime } from "@foundry/cli";
import {
  type CartridgeManifest,
  FrozenClock,
  loadCartridgeManifestFile,
} from "@foundry/contracts";
import { SlackInteractiveAdapter } from "@foundry/decision-gateway";
import { NightlyRetroAuditor } from "@foundry/orchestrator";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXAMPLE_MANIFEST_PATH = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");
const INSTALL_SCRIPT_PATH = path.join(REPO_ROOT, "deploy", "macos-launchd", "install-launchd.sh");

const BURNIN_HMAC_SECRET = "burnin-72h-hmac-secret-32-bytes-0123456789";
const BURNIN_SLACK_SECRET = "burnin-72h-slack-signing-secret-32bytes!";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function buildValidG4Commit(subject: string): string {
  return [
    subject,
    "",
    "Apply deterministic 72-hour unattended daemon burn-in verification patch.",
    "",
    "Before-fix reproduction (base 0516028):",
    "- service.test.mjs: FAIL — boundary offset mismatch",
    "",
    "Verified (darwin-arm64, Node v26.15.1, isolated temp HOME):",
    "- guard:oss & tests/guards: ok",
    "- pnpm typecheck && pnpm build: ok",
    "- node --test: ok (8ms)",
    "- Revert-to-Red check: reverted production module to merge-base and observed runtime AssertionError",
    "",
    "Not run: external third-party payment APIs.",
  ].join("\n");
}

describe("Tier-4 / Milestone 5: macOS launchd Installer & 72-Hour Unattended Host Burn-In", () => {
  let tempRoot = "";

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-72h-burnin-"));
  });

  afterEach(() => {
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("validates fail-closed guardrails and renders `plutil -lint`-valid macOS launchd plists", () => {
    const renderOut = path.join(tempRoot, "rendered-plists");
    const safeWorktreeRoot = path.join(os.homedir(), "Documents", "GitHub", "worktrees.repo");
    const safeDataDir = path.join(tempRoot, "launchd-data");

    // 1. Placeholder HMAC secret must fail closed!
    let placeholderExit = 0;
    try {
      execFileSync("bash", [INSTALL_SCRIPT_PATH, "--render-only", renderOut], {
        stdio: "pipe",
        env: {
          ...process.env,
          FOUNDRY_DECISION_HMAC_SECRET: "replace-with-32-byte-random-hex",
          FOUNDRY_WORKTREE_ROOT: safeWorktreeRoot,
          FOUNDRY_DATA_DIR: safeDataDir,
        },
      });
    } catch (err) {
      if (err && typeof err === "object" && "status" in err && typeof err.status === "number") {
        placeholderExit = err.status;
      }
    }
    expect(placeholderExit).toBe(1);

    // 2. `/tmp` worktree root must fail closed!
    let tmpRootExit = 0;
    try {
      execFileSync("bash", [INSTALL_SCRIPT_PATH, "--render-only", renderOut], {
        stdio: "pipe",
        env: {
          ...process.env,
          FOUNDRY_DECISION_HMAC_SECRET: BURNIN_HMAC_SECRET,
          FOUNDRY_WORKTREE_ROOT: "/tmp/forbidden-worktree-root",
          FOUNDRY_DATA_DIR: safeDataDir,
        },
      });
    } catch (err) {
      if (err && typeof err === "object" && "status" in err && typeof err.status === "number") {
        tmpRootExit = err.status;
      }
    }
    expect(tmpRootExit).toBe(1);

    // 3. Valid configuration renders both plists with mode 0600 and passes `plutil -lint` on macOS (and renders cleanly on Linux CI where os.tmpdir() is /tmp)!
    execFileSync("bash", [INSTALL_SCRIPT_PATH, "--render-only", renderOut], {
      stdio: "pipe",
      env: {
        ...process.env,
        FOUNDRY_DECISION_HMAC_SECRET: BURNIN_HMAC_SECRET,
        FOUNDRY_WORKTREE_ROOT: "/var/lib/foundry/worktrees.repo",
        FOUNDRY_DATA_DIR: "/var/lib/foundry/data",
      },
    });

    const daemonPlist = path.join(renderOut, "io.logibricks.foundry.daemon.plist");
    const retroPlist = path.join(renderOut, "io.logibricks.foundry.retro.plist");

    expect(fs.existsSync(daemonPlist)).toBe(true);
    expect(fs.existsSync(retroPlist)).toBe(true);
    expect(fs.readFileSync(daemonPlist, "utf8")).not.toContain("{{");
    expect(fs.readFileSync(retroPlist, "utf8")).toContain("<integer>30</integer>");
  });

  it("operates unattended across a simulated 72-hour daemon timeline with hourly sweeps, >75% disk GC, Slack webhooks, edge->rc->stable soaks, and 3-night Alloy hardening", async () => {
    const originDir = path.join(tempRoot, "origin-service");
    fs.mkdirSync(originDir, { recursive: true });
    git(originDir, ["init", "-b", "main"]);
    git(originDir, ["config", "user.name", "LogiBricks.AI Labs"]);
    git(originDir, ["config", "user.email", "contact@logibricks.ai"]);

    fs.mkdirSync(path.join(originDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(originDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(originDir, "docs"), { recursive: true });
    fs.writeFileSync(
      path.join(originDir, "LESSONS.md"),
      "<!-- reviewed-through: bootstrap (2026-06-14T00:00:00.000Z) -->\n# Lessons\n",
      "utf8",
    );
    fs.writeFileSync(path.join(originDir, "docs/code-standards.md"), "# Standards\n", "utf8");
    fs.writeFileSync(
      path.join(originDir, "scripts/guard.mjs"),
      'process.stdout.write("ok\\n");\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(originDir, "src/burnin_wave_0.mjs"),
      'export const marker_burnin_wave_0 = "buggy";\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(originDir, "src/burnin_redline.mjs"),
      'export const marker_burnin_redline = "buggy";\n',
      "utf8",
    );
    git(originDir, ["add", "-A"]);
    git(originDir, ["commit", "-m", "chore: initial 72h cartridge"]);

    const clock = new FrozenClock("2026-06-15T00:00:00.000Z");
    const previewDir = path.join(tempRoot, "ui-previews");
    fs.mkdirSync(previewDir, { recursive: true });

    let simulatedDiskPct = 62;

    const implementer = new ScriptedFakeAgentDriver({
      driverId: "claude-code",
      modelFamily: "anthropic",
      handler: (req) => {
        const wt = req.worktreePath;
        const safeName = req.taskId.replace(/[^a-z0-9]/gi, "_");
        fs.mkdirSync(path.join(wt, "tests"), { recursive: true });
        fs.writeFileSync(
          path.join(wt, `src/${safeName}.mjs`),
          `export const marker_${safeName} = "${req.taskId}";\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(wt, `tests/${safeName}.test.mjs`),
          [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            `import { marker_${safeName} } from "../src/${safeName}.mjs";`,
            `test("${safeName}", () => { assert.equal(marker_${safeName}, "${req.taskId}"); });`,
            "",
          ].join("\n"),
          "utf8",
        );
        if (req.taskId === "burnin-redline") {
          fs.mkdirSync(path.join(wt, ".github/workflows"), { recursive: true });
          fs.writeFileSync(
            path.join(wt, ".github/workflows/nightly.yml"),
            "name: nightly\n",
            "utf8",
          );
        }
        git(wt, ["add", "-A"]);
        if (git(wt, ["status", "--porcelain"]).length > 0) {
          git(wt, ["commit", "-m", buildValidG4Commit(`fix(core): land ${req.taskId}`)]);
        }
        return { ok: true, outputText: "implemented" };
      },
    });

    const reviewer = new ScriptedFakeAgentDriver({
      driverId: "codex",
      modelFamily: "openai",
      handler: () => ({
        ok: true,
        outputText: JSON.stringify({ approved: true, summary: "Approved in 72h soak." }),
      }),
    });

    const runtime = new FoundryDaemonRuntime({
      dataDir: path.join(tempRoot, "foundry-data"),
      worktreeRoot: path.join(tempRoot, "worktrees.repo"),
      allowTempRootForTesting: true,
      hmacSecret: BURNIN_HMAC_SECRET,
      slackSigningSecret: BURNIN_SLACK_SECRET,
      port: 0,
      pollIntervalMs: 3_600_000,
      diskWatermarkPct: 75,
      diskUsagePctProvider: () => simulatedDiskPct,
      previewArtifactsDir: previewDir,
      clock,
      customDrivers: [implementer, reviewer],
    });

    const baseManifest = loadCartridgeManifestFile(EXAMPLE_MANIFEST_PATH);
    const manifest: CartridgeManifest = {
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
        notify_channels: ["slack-webhook"],
      },
    };

    const mirrorPath = runtime.crucibleManager.mirrorPool.ensureBareMirror(
      manifest.project.id,
      originDir,
    );
    runtime.stateStore.upsertProject({ manifest, bareMirrorPath: mirrorPath });

    const slackHelper = new SlackInteractiveAdapter({
      signingSecret: BURNIN_SLACK_SECRET,
      clock,
    });
    const retroAuditor = new NightlyRetroAuditor();

    const started = await runtime.start();
    try {
      // Seed an aged preview video directory + a leftover already-merged worktree to verify HourlyResourceSweeper!
      const agedVideoDir = path.join(previewDir, "old-preview-1");
      fs.mkdirSync(agedVideoDir, { recursive: true });
      fs.writeFileSync(path.join(agedVideoDir, "preview-2x.mp4"), "video-bytes", "utf8");
      const oldEpochSec = (clock.nowMs() - 7_200_000) / 1000;
      fs.utimesSync(agedVideoDir, oldEpochSec, oldEpochSec);

      const leftoverMergedCrucible = runtime.crucibleManager.provisionCrucible({
        taskId: "leftover-merged",
        taskSlug: "leftover-merged",
        manifest,
      });

      // Enqueue 3 waves of tasks across the 72-hour run (including a Slack-gated redline task).
      runtime.stateStore.enqueueTask({
        id: "burnin-wave-0",
        projectId: manifest.project.id,
        title: "Hour 0 baseline release task (72h full edge->rc->stable soak)",
        priority: 0,
      });
      runtime.stateStore.enqueueTask({
        id: "burnin-redline",
        projectId: manifest.project.id,
        title: "Hour 1 workflow update requiring Slack interactive approval",
        priority: 1,
      });

      // Step through 73 hourly ticks (`Hour 0` .. `Hour 72` = 259,200,000 ms across 3 UTC midnights!).
      for (let hour = 0; hour <= 72; hour += 1) {
        await runtime.runSingleTick();

        // At Hour 2, approve `burnin-redline` via live Slack Block Kit webhook!
        if (hour === 2) {
          const parkedTask = runtime.stateStore.getTask("burnin-redline");
          expect(parkedTask?.state).toBe("AWAITING_HUMAN");
          const ticket = runtime.stateStore.getDecisionTicket(parkedTask!.active_ticket_id!)!;

          const tsSec = String(Math.floor(clock.nowMs() / 1000));
          const formBody = Buffer.from(
            new URLSearchParams({
              payload: JSON.stringify({
                type: "block_actions",
                trigger_id: "burnin.slack.trigger.1",
                user: { id: "U999", username: "oncall_principal" },
                actions: [
                  {
                    value: `foundry:v1:${ticket.id}:unlock-redline:${ticket.base_head_sha}`,
                  },
                ],
              }),
            }).toString(),
            "utf8",
          );
          const sig = slackHelper.computeSlackSignature(tsSec, formBody);
          const resp = await fetch(`${started.webhookBaseUrl}/api/v1/webhooks/slack-webhook`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "x-slack-request-timestamp": tsSec,
              "x-slack-signature": sig,
            },
            body: formBody,
          });
          expect(resp.status).toBe(200);
          await runtime.orchestrator.processNextOrResumedTask({ taskId: "burnin-redline" });
        }

        // At Hour 10, spike simulated disk usage to 78% (>= 75% watermark) so HourlyResourceSweeper evicts aged preview dir!
        if (hour === 10) {
          simulatedDiskPct = 78;
        }

        const sweepReport = await runtime.runHourlySweep([
          {
            projectId: manifest.project.id,
            repoSlug: manifest.project.repo,
            defaultBranch: manifest.project.default_branch,
          },
        ]);

        if (hour === 0) {
          // Leftover merged worktree was reaped automatically on the first hourly sweep!
          expect(sweepReport.removedMergedWorktrees).toContain(
            leftoverMergedCrucible.paths.worktreePath,
          );
        }
        if (hour === 10) {
          expect(sweepReport.watermarkTriggered).toBe(true);
          expect(sweepReport.evictedPreviewDirs).toContain(agedVideoDir);
          simulatedDiskPct = 60;
        }

        // Every 24 hours (Nights 1, 2, 3), run NightlyRetroAuditor!
        if (hour === 24 || hour === 48 || hour === 72) {
          const utcDate = clock.nowIso().slice(0, 10);
          retroAuditor.applyToWorkspaceFiles({
            lessonsFilePath: path.join(originDir, "LESSONS.md"),
            standardsFilePath: path.join(originDir, "docs/code-standards.md"),
            incidents: [
              {
                ruleTitle: "Verify disk GC watermark eviction preserves active task previews.",
                why: "Deleting in-flight task recordings breaks Role 5 Visual QA reports.",
                actionableRule: "Exclude `activeTaskSlugs` before evicting preview directories.",
                evidenceRef: `burnin-hour-${String(hour)}`,
                observedDateUtc: utcDate,
              },
            ],
            newCursorTag: `burnin-h${String(hour)}`,
            auditedAtIso: clock.nowIso(),
          });
        }

        if (hour < 72) {
          clock.advanceMs(3_600_000);
        }
      }

      // After 72 hours (`0h edge + 24h rc + 48h stable = 72h`): `burnin-wave-0` reached COMPLETED!
      // Need one final tick at Hour 72 if stable soak expired right at Hour 72 (`0h -> rc at h1 -> stable at h25 -> completed at h73` or let's advance 1 more hour tick!).
      clock.advanceMs(3_600_000);
      await runtime.runSingleTick();

      expect(runtime.stateStore.getTask("burnin-wave-0")?.state).toBe("COMPLETED");

      // Scrape `/metrics` and `/dashboard` at end of 72h burn-in!
      const metricsResp = await fetch(`${started.webhookBaseUrl}/metrics`);
      expect(metricsResp.status).toBe(200);
      const metricsText = await metricsResp.text();
      expect(metricsText).toContain("foundry_audit_chain_valid 1");
      expect(metricsText).toContain('foundry_slots_in_use{tier="light"} 0');
      expect(metricsText).toContain('foundry_slots_in_use{tier="heavy"} 0');
      expect(metricsText).toContain("foundry_open_decision_tickets 0");

      // Verify zero leaked worktrees under FOUNDRY_WORKTREE_ROOT!
      const repoWtDir = path.join(tempRoot, "worktrees.repo", "core-platform");
      const remainingWt = fs.existsSync(repoWtDir) ? fs.readdirSync(repoWtDir) : [];
      expect(remainingWt).toEqual([]);

      // Verify 3-night recurring Spark was auto-promoted into Alloy (`docs/code-standards.md`)!
      const finalStandards = fs.readFileSync(
        path.join(originDir, "docs/code-standards.md"),
        "utf8",
      );
      expect(finalStandards).toContain(
        "Verify disk GC watermark eviction preserves active task previews.",
      );

      // Verify 100% SQLite WAL audit hash-chain integrity after 72h operation!
      const finalAudit = runtime.stateStore.verifyAuditChainIntegrity();
      expect(finalAudit.valid).toBe(true);
      expect(finalAudit.eventCount).toBeGreaterThan(20);
    } finally {
      await runtime.stop();
    }
  });
});
