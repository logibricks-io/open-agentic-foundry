import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CartridgeManifest,
  loadCartridgeManifestFile,
} from "@foundry/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CrucibleSandboxManager,
  expandTargetedTestArgv,
  HostSlotGovernor,
  isPidAlive,
  ProcessGroupSupervisor,
  SandboxEnvironmentBuilder,
  WorktreePathPolicy,
} from "../src/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const EXAMPLE_MANIFEST_PATH = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");

function initSyntheticGitRepo(dir: string, files: Record<string, string>): string {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "LogiBricks.AI Labs"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "contact@logibricks.ai"], {
    cwd: dir,
    stdio: "ignore",
  });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "chore: seed synthetic repo"], { cwd: dir, stdio: "ignore" });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

describe("@foundry/crucible-sandbox — Path Policy, Mirrors, Worktrees & SiblingLinkResolver", () => {
  let tempRoot = "";

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-crucible-test-"));
  });

  afterEach(() => {
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("enforces WorktreePathPolicy redlines against /tmp in prod, .codex/worktrees, and path traversal", () => {
    expect(() => new WorktreePathPolicy({ worktreeRoot: "/tmp/illegal-prod-worktrees" })).toThrowError(
      expect.objectContaining({ code: "FORBIDDEN_WORKTREE_PATH" }),
    );

    expect(
      () =>
        new WorktreePathPolicy({
          worktreeRoot: "~/.codex/worktrees/never-touch",
          allowTempRootForTesting: true,
        }),
    ).toThrowError(expect.objectContaining({ code: "FORBIDDEN_WORKTREE_PATH" }));

    const policy = new WorktreePathPolicy({
      worktreeRoot: path.join(tempRoot, "worktrees.repo"),
      allowTempRootForTesting: true,
    });

    expect(() =>
      policy.resolveTaskWorktreePaths({
        repoSlugOrName: "acme-org/core-platform",
        taskSlug: "../escape",
      }),
    ).toThrowError(expect.objectContaining({ code: "FORBIDDEN_WORKTREE_PATH" }));

    const resolved = policy.resolveTaskWorktreePaths({
      repoSlugOrName: "acme-org/core-platform",
      taskSlug: "task-101",
    });
    expect(resolved.worktreePath).toBe(
      path.join(tempRoot, "worktrees.repo", "core-platform", "task-101"),
    );
  });

  it("provisions bare mirrors, concurrent sibling-linked worktrees, and enforces verified-merged reaping", () => {
    const upstreamOrigin = path.join(tempRoot, "origins", "core-platform");
    const downstreamOrigin = path.join(tempRoot, "origins", "ext-packs");

    initSyntheticGitRepo(upstreamOrigin, {
      "packages/contracts/index.ts": 'export const CONTRACT_VERSION = "1.0.0";\n',
    });
    initSyntheticGitRepo(downstreamOrigin, {
      "package.json": '{"name":"@acme/ext-packs","dependencies":{"@acme/contracts":"link:../core-platform/packages/contracts"}}\n',
      "src/plugin.ts": "export const ready = true;\n",
    });

    const manager = new CrucibleSandboxManager({
      worktreeRoot: path.join(tempRoot, "worktrees.repo"),
      dataDir: path.join(tempRoot, "foundry-data"),
      allowTempRootForTesting: true,
    });

    manager.mirrorPool.ensureBareMirror("acme-core-platform", upstreamOrigin);
    manager.mirrorPool.ensureBareMirror("acme-ext-packs", downstreamOrigin);

    const baseManifest = loadCartridgeManifestFile(EXAMPLE_MANIFEST_PATH);
    const downstreamManifest: CartridgeManifest = {
      ...baseManifest,
      project: {
        ...baseManifest.project,
        id: "acme-ext-packs",
        repo: "acme-org/ext-packs",
        sibling_links: [
          {
            alias: "../core-platform",
            upstream_project_id: "acme-core-platform",
            mode: "paired-capsule-or-main-mirror",
          },
        ],
        downstream_dependents: [],
      },
    };

    // Provision an active upstream Crucible for Paired Capsule Task A, while Task B uses main mirror!
    const upstreamCapsule = manager.provisionCrucible({
      taskId: "task-up-a",
      taskSlug: "capsule-a",
      manifest: baseManifest,
    });
    fs.writeFileSync(
      path.join(upstreamCapsule.paths.worktreePath, "packages/contracts/index.ts"),
      'export const CONTRACT_VERSION = "2.0.0-capsule";\n',
      "utf8",
    );

    const downstreamCapsuleA = manager.provisionCrucible({
      taskId: "task-down-a",
      taskSlug: "capsule-a",
      manifest: downstreamManifest,
      pairedUpstreamWorktrees: {
        "acme-core-platform": upstreamCapsule.paths.worktreePath,
      },
    });

    const downstreamSingleB = manager.provisionCrucible({
      taskId: "task-down-b",
      taskSlug: "single-b",
      manifest: downstreamManifest,
    });

    // Task A reads v2.0.0-capsule through ../core-platform, while Task B simultaneously reads v1.0.0!
    const resolvedContractA = fs.readFileSync(
      path.resolve(downstreamCapsuleA.paths.worktreePath, "../core-platform/packages/contracts/index.ts"),
      "utf8",
    );
    const resolvedContractB = fs.readFileSync(
      path.resolve(downstreamSingleB.paths.worktreePath, "../core-platform/packages/contracts/index.ts"),
      "utf8",
    );

    expect(resolvedContractA).toContain("2.0.0-capsule");
    expect(resolvedContractB).toContain("1.0.0");

    // package.json inside downstream worktree remains 100% clean (`git status --porcelain` empty).
    expect(manager.inspectWorktree(downstreamSingleB.paths.worktreePath).clean).toBe(true);

    // Dirty tree blocks `verified-merged` reaping!
    fs.writeFileSync(
      path.join(downstreamSingleB.paths.worktreePath, "untracked.txt"),
      "dirty",
      "utf8",
    );
    expect(() =>
      manager.reapCrucible(downstreamSingleB, { mode: "verified-merged", targetRef: "main" }),
    ).toThrowError(expect.objectContaining({ code: "SUBSYSTEM_INVARIANT_VIOLATION" }));

    // Commit unmerged change on detached HEAD -> still blocks `verified-merged` because HEAD is not ancestor of `main`!
    execFileSync("git", ["add", "untracked.txt"], {
      cwd: downstreamSingleB.paths.worktreePath,
      stdio: "ignore",
    });
    execFileSync("git", ["commit", "-m", "feat: unmerged local commit"], {
      cwd: downstreamSingleB.paths.worktreePath,
      stdio: "ignore",
    });
    expect(() =>
      manager.reapCrucible(downstreamSingleB, { mode: "verified-merged", targetRef: "main" }),
    ).toThrowError(expect.objectContaining({ code: "SUBSYSTEM_INVARIANT_VIOLATION" }));

    // Fast-forward `main` in bare mirror to include the commit -> `verified-merged` reaps cleanly!
    const newHead = manager.inspectWorktree(downstreamSingleB.paths.worktreePath).headSha!;
    execFileSync("git", ["update-ref", "refs/heads/main", newHead], {
      cwd: downstreamSingleB.mirrorPath,
      stdio: "ignore",
    });

    manager.reapCrucible(downstreamSingleB, { mode: "verified-merged", targetRef: "main" });
    expect(fs.existsSync(downstreamSingleB.paths.worktreePath)).toBe(false);
    expect(fs.existsSync(downstreamSingleB.sandboxEnv.rootDir)).toBe(false);

    // Force-abort cleanup of capsule worktrees preserves upstream files until upstream itself is reaped.
    manager.reapCrucible(downstreamCapsuleA, { mode: "force-aborted" });
    expect(
      fs.existsSync(path.join(upstreamCapsule.paths.worktreePath, "packages/contracts/index.ts")),
    ).toBe(true);
    manager.reapCrucible(upstreamCapsule, { mode: "force-aborted" });
  });
});

describe("@foundry/crucible-sandbox — Ephemeral Env, PGID Reaper & HostSlotGovernor", () => {
  let tempRoot = "";

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-crucible-proc-"));
  });

  afterEach(() => {
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("strips host secrets, blocks stand-in binaries with exit 126, and expands targeted_test_cmd safely", async () => {
    const sandboxEnv = SandboxEnvironmentBuilder.provision({
      baseDir: tempRoot,
      taskSlug: "env-check",
      baseEnv: {
        PATH: process.env.PATH,
        GITHUB_TOKEN: "sensitive-token",
        FOUNDRY_DECISION_HMAC_SECRET: "sensitive-hmac",
        CUSTOM_VENDOR_API_KEY: "sensitive-vendor",
        SAFE_LOCALE: "C.UTF-8",
      },
    });

    expect(sandboxEnv.env.GITHUB_TOKEN).toBeUndefined();
    expect(sandboxEnv.env.FOUNDRY_DECISION_HMAC_SECRET).toBeUndefined();
    expect(sandboxEnv.env.CUSTOM_VENDOR_API_KEY).toBeUndefined();
    expect(sandboxEnv.env.SAFE_LOCALE).toBe("C.UTF-8");
    expect(sandboxEnv.env.HOME).toBe(sandboxEnv.homeDir);

    const supervisor = new ProcessGroupSupervisor();
    const shimRun = await supervisor.run({
      command: "gcloud",
      args: ["auth", "list"],
      cwd: tempRoot,
      env: sandboxEnv.env,
    });
    expect(shimRun.exitCode).toBe(126);
    expect(shimRun.stderr).toContain("blocked untrusted access to gcloud");

    const argv = expandTargetedTestArgv("pnpm vitest run {{test_files}}", [
      "packages/auth/test/login.test.ts",
      "packages/auth/test/token.test.ts",
    ]);
    expect(argv).toEqual({
      command: "pnpm",
      args: [
        "vitest",
        "run",
        "packages/auth/test/login.test.ts",
        "packages/auth/test/token.test.ts",
      ],
    });

    sandboxEnv.destroy();
  });

  it("terminates entire -PGID process tree (including detached grandchildren ignoring SIGTERM) on timeout", async () => {
    const pidFile = path.join(tempRoot, "grandchild.pid");
    const supervisor = new ProcessGroupSupervisor();

    // Parent spawns a grandchild that traps SIGTERM (`process.on('SIGTERM', () => {})`) and sleeps for 60s.
    const parentScript = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      "const gc = spawn(process.execPath, ['-e', 'process.on(\"SIGTERM\", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), "utf8");`,
      'process.on("SIGTERM", () => {});',
      "setInterval(() => {}, 1000);",
    ].join(" ");

    const result = await supervisor.run({
      command: process.execPath,
      args: ["-e", parentScript],
      cwd: tempRoot,
      timeoutMs: 250,
      graceMs: 80,
    });

    expect(result.timedOut).toBe(true);
    expect(fs.existsSync(pidFile)).toBe(true);

    const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    try {
      expect(grandchildPid).toBeGreaterThan(1);
      expect(isPidAlive(result.pid)).toBe(false);
      expect(isPidAlive(grandchildPid)).toBe(false);
      expect(supervisor.getActiveProcessGroups()).toEqual([]);
    } finally {
      if (isPidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // Already reaped.
        }
      }
    }
  });

  it("enforces Light/Heavy semaphore capacities and P0..P3 priority dispatch order", async () => {
    const governor = new HostSlotGovernor({ lightSlots: 2, heavySlots: 1 });
    const heavy0 = await governor.acquireHeavy("task-running", { priority: 2 });
    expect(heavy0.resourceKey).toBe("slot:heavy:0");
    expect(governor.snapshot().heavy.inUse).toBe(1);

    const dispatchOrder: string[] = [];

    const p3Promise = governor.acquireHeavy("task-p3", { priority: 3 }).then((permit) => {
      dispatchOrder.push(permit.ownerTaskId);
      permit.release();
    });
    const p0Promise = governor.acquireHeavy("task-p0", { priority: 0 }).then((permit) => {
      dispatchOrder.push(permit.ownerTaskId);
      permit.release();
    });
    const p1Promise = governor.acquireHeavy("task-p1", { priority: 1 }).then((permit) => {
      dispatchOrder.push(permit.ownerTaskId);
      permit.release();
    });

    expect(governor.snapshot().heavy.queued).toBe(3);

    // Release active heavy slot (and call release twice to verify idempotency).
    heavy0.release();
    heavy0.release();

    await Promise.all([p3Promise, p0Promise, p1Promise]);
    expect(dispatchOrder).toEqual(["task-p0", "task-p1", "task-p3"]);
    expect(governor.snapshot().heavy.inUse).toBe(0);
  });
});
