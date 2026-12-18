import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ScriptedFakeAgentDriver } from "@foundry/agent-drivers";
import { FrozenClock, loadCartridgeManifestFile } from "@foundry/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectRepositoryStack,
  FoundryDaemonRuntime,
  normalizeLoopbackConnectHost,
  runFoundryCli,
} from "../src/index.js";

const CLI_HMAC_SECRET = "cli-unit-test-hmac-secret-32-bytes-0123456";

describe("@foundry/cli — All 7 Subcommands (`init`, `doctor`, `enqueue`, `status`, `decide`, `retro`, `daemon`)", () => {
  let tempRoot = "";
  let clock: FrozenClock;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-cli-test-"));
    clock = new FrozenClock("2026-06-15T12:00:00.000Z");
  });

  afterEach(() => {
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  async function invokeCli(
    args: readonly string[],
    envOverrides?: Record<string, string>,
  ): Promise<{ code: number; out: string; err: string }> {
    const outParts: string[] = [];
    const errParts: string[] = [];
    const code = await runFoundryCli(args, {
      cwd: tempRoot,
      clock,
      stdout: (s) => outParts.push(s),
      stderr: (s) => errParts.push(s),
      env: {
        ...process.env,
        FOUNDRY_DATA_DIR: path.join(tempRoot, "foundry-data"),
        FOUNDRY_WORKTREE_ROOT: path.join(tempRoot, "worktrees.repo"),
        FOUNDRY_DECISION_HMAC_SECRET: CLI_HMAC_SECRET,
        ...envOverrides,
      },
    });
    return {
      code,
      out: outParts.join(""),
      err: errParts.join(""),
    };
  }

  it("detects polyglot stacks and scaffolds valid .foundry/manifest.yaml via `foundry init`", async () => {
    const goDir = path.join(tempRoot, "go-svc");
    fs.mkdirSync(goDir, { recursive: true });
    fs.writeFileSync(path.join(goDir, "go.mod"), "module example.com/svc\n", "utf8");
    expect(detectRepositoryStack(goDir).language).toBe("go");

    const rustDir = path.join(tempRoot, "rust-svc");
    fs.mkdirSync(rustDir, { recursive: true });
    fs.writeFileSync(path.join(rustDir, "Cargo.toml"), '[package]\nname = "svc"\n', "utf8");
    expect(detectRepositoryStack(rustDir).language).toBe("rust");

    const tsRepo = path.join(tempRoot, "acme-billing");
    fs.mkdirSync(tsRepo, { recursive: true });
    fs.writeFileSync(path.join(tsRepo, "tsconfig.json"), "{}\n", "utf8");

    const initRes = await invokeCli([
      "init",
      "--target",
      tsRepo,
      "--project-id",
      "acme-billing",
      "--repo",
      "acme-org/acme-billing",
      "--json",
    ]);
    expect(initRes.code).toBe(0);
    const initJson = JSON.parse(initRes.out) as {
      manifestPath: string;
      projectId: string;
      createdContextFiles: string[];
    };
    expect(initJson.projectId).toBe("acme-billing");
    expect(initJson.createdContextFiles).toContain("CLAUDE.md");

    const loaded = loadCartridgeManifestFile(initJson.manifestPath);
    expect(loaded.project.repo).toBe("acme-org/acme-billing");

    // Re-running `foundry init` without --force fails closed!
    const dupRes = await invokeCli(["init", "--target", tsRepo]);
    expect(dupRes.code).toBe(1);
    expect(dupRes.err).toContain("[HALT]");
  });

  it("runs `foundry doctor` verifying runtime, SQLite WAL, worktree policy, and orthogonal role pairing", async () => {
    const healthy = await invokeCli([
      "doctor",
      "--allow-temp-worktree-root",
      "--json",
    ]);
    expect(healthy.code).toBe(0);
    const parsed = JSON.parse(healthy.out) as {
      healthy: boolean;
      checks: Array<{ name: string; status: string }>;
    };
    expect(parsed.healthy).toBe(true);
    expect(parsed.checks.find((c) => c.name === "sqlite_wal_store")?.status).toBe("OK");
    expect(parsed.checks.find((c) => c.name === "orthogonal_role_pairing")?.status).toBe("OK");

    // Non-orthogonal pairing (`codex` vs `copilot`, both openai) fails doctor with exit code 1!
    const nonOrtho = await invokeCli(["doctor", "--allow-temp-worktree-root"], {
      FOUNDRY_DRIVER_IMPLEMENTER: "codex",
      FOUNDRY_DRIVER_REVIEWER: "copilot",
    });
    expect(nonOrtho.code).toBe(1);
    expect(nonOrtho.out).toContain("[HALT] orthogonal_role_pairing");
  });

  it("drives `enqueue`, `status`, live `FoundryDaemonRuntime` webhook `decide`, `daemon run-once`, and `retro` end-to-end", async () => {
    const targetRepo = path.join(tempRoot, "acme-target");
    fs.mkdirSync(targetRepo, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: targetRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "LogiBricks.AI Labs"], {
      cwd: targetRepo,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.email", "contact@logibricks.ai"], {
      cwd: targetRepo,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(targetRepo, "tsconfig.json"), "{}\n", "utf8");

    await invokeCli([
      "init",
      "--target",
      targetRepo,
      "--project-id",
      "acme-target",
      "--repo",
      "acme-org/acme-target",
    ]);
    execFileSync("git", ["add", "-A"], { cwd: targetRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: initial cartridge"], {
      cwd: targetRepo,
      stdio: "ignore",
    });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: targetRepo,
      encoding: "utf8",
    }).trim();

    // 1. `foundry enqueue` registers manifest + bare mirror and enqueues P0 task.
    const enq = await invokeCli([
      "enqueue",
      "--register-manifest",
      path.join(targetRepo, ".foundry/manifest.yaml"),
      "--source-repo",
      targetRepo,
      "--id",
      "task-cli-e2e",
      "--title",
      "Verify CLI end-to-end flow",
      "--priority",
      "0",
      "--base-sha",
      baseSha,
      "--allow-temp-worktree-root",
      "--json",
    ]);
    expect(enq.code).toBe(0);

    // 2. `foundry status` reports 1 QUEUED task and valid audit chain.
    const statusBefore = await invokeCli(["status", "--json"]);
    expect(statusBefore.code).toBe(0);
    const statusJson = JSON.parse(statusBefore.out) as {
      countsByState: Record<string, number>;
      auditIntegrity: { valid: boolean };
    };
    expect(statusJson.countsByState.QUEUED).toBe(1);
    expect(statusJson.auditIntegrity.valid).toBe(true);

    // 3. Start `FoundryDaemonRuntime` on ephemeral port 0, park task, and resolve via `foundry decide --server-url`!
    const runtime = new FoundryDaemonRuntime({
      dataDir: path.join(tempRoot, "foundry-data"),
      worktreeRoot: path.join(tempRoot, "worktrees.repo"),
      allowTempRootForTesting: true,
      hmacSecret: CLI_HMAC_SECRET,
      port: 0,
      pollIntervalMs: 60_000,
      clock,
    });

    const started = await runtime.start();
    try {
      const health = await fetch(`${started.webhookBaseUrl}/healthz`);
      expect(health.status).toBe(200);

      const claimed = runtime.stateStore.claimNextQueuedTask({
        ownerWorkerId: "cli-worker",
        ttlMs: 60_000,
      })!;
      const parked = await runtime.decisionGateway.parkTask({
        ticketId: "tkt-cli-live",
        taskId: claimed.task.id,
        fencingToken: claimed.lease.fencing_token,
        reason: "SPEC_CONFLICT",
        tldr: "Ambiguous CLI flag behavior. Confirm canonical option.",
        baseHeadSha: baseSha,
        options: [
          {
            id: "confirm-spec",
            label: "Confirm Spec",
            description: "Proceed to TRIAGING.",
            effect: "RESUME",
            resume_state: "TRIAGING",
            granted_redline_globs: [],
          },
        ],
      });
      expect(parked.task.state).toBe("AWAITING_HUMAN");

      const decideRes = await invokeCli([
        "decide",
        "tkt-cli-live",
        "--option",
        "confirm-spec",
        "--sha",
        baseSha,
        "--server-url",
        started.webhookBaseUrl,
        "--note",
        "Approved via foundry decide CLI",
        "--json",
      ]);
      expect(decideRes.code).toBe(0);
      expect(runtime.stateStore.getTask("task-cli-e2e")?.state).toBe("TRIAGING");
    } finally {
      await runtime.stop();
    }

    // 4. `foundry retro` advances LESSONS.md and promotes 3-day Spark to Alloy!
    const incidentsFile = path.join(tempRoot, "incidents.json");
    fs.writeFileSync(
      incidentsFile,
      JSON.stringify([
        {
          ruleTitle: "Always close daemon timers before SQLite handles.",
          why: "Dangling timers fire against closed SQLite connections.",
          actionableRule: "Clear interval and await in-flight tick before `stateStore.close()`.",
          evidenceRef: "t-1",
          observedDateUtc: "2026-06-13",
        },
        {
          ruleTitle: "Always close daemon timers before SQLite handles.",
          why: "Dangling timers fire against closed SQLite connections.",
          actionableRule: "Clear interval and await in-flight tick before `stateStore.close()`.",
          evidenceRef: "t-2",
          observedDateUtc: "2026-06-14",
        },
        {
          ruleTitle: "Always close daemon timers before SQLite handles.",
          why: "Dangling timers fire against closed SQLite connections.",
          actionableRule: "Clear interval and await in-flight tick before `stateStore.close()`.",
          evidenceRef: "t-3",
          observedDateUtc: "2026-06-15",
        },
      ]),
      "utf8",
    );

    const retroRes = await invokeCli([
      "retro",
      "--lessons",
      path.join(targetRepo, "LESSONS.md"),
      "--standards",
      path.join(targetRepo, "docs/code-standards.md"),
      "--incidents-file",
      incidentsFile,
      "--cursor",
      "nightly-cli-check",
      "--json",
    ]);
    expect(retroRes.code).toBe(0);
    const retroJson = JSON.parse(retroRes.out) as { alloyPromotions: unknown[] };
    expect(retroJson.alloyPromotions).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(targetRepo, "docs/code-standards.md"), "utf8"),
    ).toContain("Always close daemon timers before SQLite handles.");
  });

  it("normalizes wildcard FOUNDRY_HOST=0.0.0.0 for `foundry decide` and auto-resumes webhook-approved redline tasks across daemon restarts", async () => {
    expect(normalizeLoopbackConnectHost("0.0.0.0")).toBe("127.0.0.1");
    expect(normalizeLoopbackConnectHost("::")).toBe("127.0.0.1");
    expect(normalizeLoopbackConnectHost("127.0.0.1")).toBe("127.0.0.1");

    const repoDir = path.join(tempRoot, "container-restart-repo");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "scripts"), { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "LogiBricks.AI Labs"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.email", "contact@logibricks.ai"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    fs.writeFileSync(
      path.join(repoDir, "src/banner.mjs"),
      'export function banner() { return "DRAFT"; }\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "scripts/guard.mjs"),
      'process.stdout.write("ok\\n");\n',
      "utf8",
    );
    await invokeCli([
      "init",
      "--target",
      repoDir,
      "--project-id",
      "acme-container-demo",
      "--repo",
      "acme-org/acme-container-demo",
    ]);

    const baseManifest = loadCartridgeManifestFile(path.join(repoDir, ".foundry/manifest.yaml"));
    const customManifest = {
      ...baseManifest,
      sandbox: {
        ...baseManifest.sandbox,
        install_cmd: `${process.execPath} scripts/guard.mjs`,
      },
      boundaries: {
        ...baseManifest.boundaries,
        test_globs: ["**/*.test.mjs", "tests/**"],
        harm_redline_globs: [".github/workflows/**"],
      },
      verification: {
        ...baseManifest.verification,
        guards_cmd: `${process.execPath} scripts/guard.mjs`,
        targeted_test_cmd: `${process.execPath} --test {{test_files}}`,
        typecheck_cmd: `${process.execPath} scripts/guard.mjs`,
        unit_test_cmd: `${process.execPath} --test`,
      },
    };
    fs.writeFileSync(
      path.join(repoDir, ".foundry/manifest.yaml"),
      `${JSON.stringify(customManifest, null, 2)}\n`,
      "utf8",
    );
    execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: seed container restart cartridge"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    const makeDrivers = () => [
      new ScriptedFakeAgentDriver({
        driverId: "claude-code",
        modelFamily: "anthropic",
        handler: (req) => {
          const wt = req.worktreePath;
          fs.mkdirSync(path.join(wt, "tests"), { recursive: true });
          fs.mkdirSync(path.join(wt, ".github/workflows"), { recursive: true });
          fs.writeFileSync(
            path.join(wt, "src/banner.mjs"),
            'export function banner() { return "VERIFIED"; }\n',
            "utf8",
          );
          fs.writeFileSync(
            path.join(wt, "tests/banner.test.mjs"),
            [
              'import test from "node:test";',
              'import assert from "node:assert/strict";',
              'import { banner } from "../src/banner.mjs";',
              'test("banner", () => { assert.equal(banner(), "VERIFIED"); });',
              "",
            ].join("\n"),
            "utf8",
          );
          fs.writeFileSync(
            path.join(wt, ".github/workflows/ci.yml"),
            "name: ci\n",
            "utf8",
          );
          execFileSync("git", ["add", "-A"], { cwd: wt, stdio: "ignore" });
          const status = execFileSync("git", ["status", "--porcelain"], {
            cwd: wt,
            encoding: "utf8",
          }).trim();
          if (status.length > 0) {
            const msg = [
              "fix(banner): verify redline workflow resume across daemon restart",
              "",
              "Ensure daemon reattaches Crucible worktree and claims resumed ANVIL_GATING task.",
              "",
              "Before-fix reproduction (base HEAD):",
              "- banner.test.mjs: FAIL — returned DRAFT",
              "",
              "Verified (isolated testenv):",
              "- guard: ok",
              "- Revert-to-Red check: reverted src/banner.mjs to merge-base and observed runtime AssertionError",
              "",
              "Not run: external cloud deploy.",
            ].join("\n");
            execFileSync("git", ["commit", "-m", msg], { cwd: wt, stdio: "ignore" });
          }
          return { ok: true, outputText: "done" };
        },
      }),
      new ScriptedFakeAgentDriver({
        driverId: "codex",
        modelFamily: "openai",
        handler: () => ({
          ok: true,
          outputText: JSON.stringify({ approved: true, summary: "Approved after restart." }),
        }),
      }),
    ];

    await invokeCli([
      "enqueue",
      "--register-manifest",
      path.join(repoDir, ".foundry/manifest.yaml"),
      "--source-repo",
      repoDir,
      "--id",
      "task-restart-redline",
      "--title",
      "Update CI workflow and banner",
      "--priority",
      "0",
      "--allow-temp-worktree-root",
    ]);

    // Daemon Instance #1: runs single tick -> Gate G1 parks task in AWAITING_HUMAN, then stops (container restart).
    const runtime1 = new FoundryDaemonRuntime({
      dataDir: path.join(tempRoot, "foundry-data"),
      worktreeRoot: path.join(tempRoot, "worktrees.repo"),
      allowTempRootForTesting: true,
      hmacSecret: CLI_HMAC_SECRET,
      host: "127.0.0.1",
      port: 0,
      pollIntervalMs: 60_000,
      clock,
      customDrivers: makeDrivers(),
    });
    const tick1 = await runtime1.runSingleTick();
    expect(tick1.pipelineReport.status).toBe("PARKED_AWAITING_HUMAN");
    const ticketId = tick1.pipelineReport.ticketId!;
    const ticket = runtime1.stateStore.getDecisionTicket(ticketId)!;
    await runtime1.stop();

    // Daemon Instance #2: fresh process with empty in-memory `activeCrucibles`, listening on ephemeral port!
    const runtime2 = new FoundryDaemonRuntime({
      dataDir: path.join(tempRoot, "foundry-data"),
      worktreeRoot: path.join(tempRoot, "worktrees.repo"),
      allowTempRootForTesting: true,
      hmacSecret: CLI_HMAC_SECRET,
      host: "127.0.0.1",
      port: 0,
      pollIntervalMs: 60_000,
      clock,
      customDrivers: makeDrivers(),
    });
    const started2 = await runtime2.start();
    try {
      const parsedPort = new URL(started2.webhookBaseUrl).port;
      // Resolve WITHOUT `--server-url` while `FOUNDRY_HOST=0.0.0.0` (container wildcard listen host)!
      const decideOut = await invokeCli(
        [
          "decide",
          ticketId,
          "--option",
          "unlock-redline",
          "--sha",
          ticket.base_head_sha,
          "--json",
        ],
        {
          FOUNDRY_HOST: "0.0.0.0",
          FOUNDRY_PORT: parsedPort,
        },
      );
      expect(decideOut.code).toBe(0);

      // Run a normal daemon poll tick (`runSingleTick()` with NO hardcoded taskId!) -> must claim resumed ANVIL_GATING task & reattach worktree!
      const tick2 = await runtime2.runSingleTick();
      expect(tick2.pipelineReport.status).toBe("SOAKING");
      expect(runtime2.stateStore.getTask("task-restart-redline")?.state).toBe("SOAKING");
    } finally {
      await runtime2.stop();
    }
  });
});
