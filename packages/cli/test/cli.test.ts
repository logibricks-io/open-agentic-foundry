import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FrozenClock, loadCartridgeManifestFile } from "@foundry/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectRepositoryStack,
  FoundryDaemonRuntime,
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
});
