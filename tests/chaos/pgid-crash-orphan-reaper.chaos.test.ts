import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FrozenClock, loadCartridgeManifestFile } from "@foundry/contracts";
import {
  CrucibleSandboxManager,
  isPidAlive,
  isProcessGroupAlive,
  reapProcessGroupById,
} from "@foundry/crucible-sandbox";
import { FoundryStateStore } from "@foundry/state-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXAMPLE_MANIFEST_PATH = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe("Tier-1 Chaos: Worker SIGKILL Crash, Orphaned Grandchild PGID Reaping & Daemon Boot Recovery", () => {
  let tempRoot = "";
  const safetyTrackedPids = new Set<number>();

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-chaos-pgid-"));
  });

  afterEach(() => {
    for (const pid of safetyTrackedPids) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already dead.
        }
      }
    }
    safetyTrackedPids.clear();

    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("reaps orphaned child & grandchild `sleep 9999` processes after leader SIGKILL and recovers SQLite WAL state cleanly", async () => {
    // 1. Seed a synthetic cartridge git origin and bare mirror.
    const originDir = path.join(tempRoot, "origin-repo");
    fs.mkdirSync(originDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: originDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "LogiBricks.AI Labs"], {
      cwd: originDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.email", "contact@logibricks.ai"], {
      cwd: originDir,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(originDir, "index.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: originDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: initial"], { cwd: originDir, stdio: "ignore" });

    const dataDir = path.join(tempRoot, "foundry-state");
    const dbPath = path.join(dataDir, "foundry.sqlite");
    const worktreeRoot = path.join(tempRoot, "worktrees.repo");

    const crucibleManager = new CrucibleSandboxManager({
      worktreeRoot,
      dataDir,
      allowTempRootForTesting: true,
    });
    const manifest = loadCartridgeManifestFile(EXAMPLE_MANIFEST_PATH);
    crucibleManager.mirrorPool.ensureBareMirror(manifest.project.id, originDir);

    // 2. Daemon Incarnation #1 claims task and provisions Crucible worktree.
    const clock1 = new FrozenClock("2026-06-15T12:00:00.000Z");
    const store1 = new FoundryStateStore({ dbPath, clock: clock1 });
    store1.upsertProject({
      manifest,
      bareMirrorPath: crucibleManager.mirrorPool.getMirrorPath(manifest.project.id),
    });

    const handle = crucibleManager.provisionCrucible({
      taskId: "chaos-sigkill-1",
      taskSlug: "chaos-sigkill-1",
      manifest,
    });

    store1.enqueueTask({
      id: "chaos-sigkill-1",
      projectId: manifest.project.id,
      title: "Survive mid-flight worker SIGKILL",
      priority: 0,
      worktreePath: handle.paths.worktreePath,
      baseSha: handle.baseSha,
    });

    // 3. Spawn a detached 3-level process group (leader -> child -> grandchild `sleep 9999` ignoring SIGTERM).
    const treeFile = path.join(tempRoot, "pids.json");
    const leaderScript = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      "const childScript = [",
      '  \'const { spawn } = require("node:child_process");\',',
      '  \'const fs = require("node:fs");\',',
      '  \'process.on("SIGTERM", () => {});\',',
      "  'const gc = spawn(\"sleep\", [\"9999\"], { stdio: \"ignore\" });',",
      `  'fs.writeFileSync(${JSON.stringify(treeFile)}, JSON.stringify({ leaderPid: Number(process.argv[1]), childPid: process.pid, grandchildPid: gc.pid }));',`,
      "  'setInterval(() => {}, 1000);'",
      '].join(" ");',
      "const child = spawn(process.execPath, ['-e', childScript, String(process.pid)], { stdio: 'ignore' });",
      'process.on("SIGTERM", () => {});',
      "setInterval(() => {}, 1000);",
    ].join(" ");

    const leader = spawn(process.execPath, ["-e", leaderScript], {
      cwd: handle.paths.worktreePath,
      env: handle.sandboxEnv.env,
      detached: true,
      stdio: "ignore",
    });
    leader.unref();

    const leaderPid = leader.pid!;
    const pgid = leaderPid;
    safetyTrackedPids.add(leaderPid);

    // Wait until pids.json is written atomically by the child process.
    const waitDeadline = Date.now() + 5_000;
    while (!fs.existsSync(treeFile) && Date.now() < waitDeadline) {
      await sleepMs(15);
    }
    expect(fs.existsSync(treeFile)).toBe(true);

    const pidTree = JSON.parse(fs.readFileSync(treeFile, "utf8")) as {
      leaderPid: number;
      childPid: number;
      grandchildPid: number;
    };
    safetyTrackedPids.add(pidTree.childPid);
    safetyTrackedPids.add(pidTree.grandchildPid);

    const claim = store1.claimNextQueuedTask({
      ownerWorkerId: "worker-doomed",
      ttlMs: 30_000,
      metadata: { pid: leaderPid, pgid },
    })!;

    store1.transitionTaskState({
      taskId: "chaos-sigkill-1",
      fencingToken: claim.lease.fencing_token,
      toState: "IMPLEMENTING",
      patch: { worktreePath: handle.paths.worktreePath },
    });

    // 4. Inject raw SIGKILL ONLY to the leader process (simulating sudden OOM / crash leaving orphans!).
    process.kill(leaderPid, "SIGKILL");
    const leaderDeathDeadline = Date.now() + 2_000;
    while (isPidAlive(leaderPid) && Date.now() < leaderDeathDeadline) {
      await sleepMs(15);
    }
    expect(isPidAlive(leaderPid)).toBe(false);

    // Verify child and grandchild (`sleep 9999`) are genuinely orphaned and STILL ALIVE in `pgid`!
    expect(isPidAlive(pidTree.childPid)).toBe(true);
    expect(isPidAlive(pidTree.grandchildPid)).toBe(true);
    expect(isProcessGroupAlive(pgid)).toBe(true);

    // Close Daemon Incarnation #1 abruptly.
    store1.close();

    // 5. Daemon Incarnation #2 boots after lease TTL expires and runs crash recovery!
    const clock2 = new FrozenClock("2026-06-15T12:01:00.000Z");
    const store2 = new FoundryStateStore({ dbPath, clock: clock2 });
    try {
      const recoveryReports = await store2.recoverExpiredLeases({
        reapProcessGroup: async (orphanPgid) => {
          await reapProcessGroupById(orphanPgid, { graceMs: 60 });
        },
        inspectWorktree: (wtPath) => crucibleManager.inspectWorktree(wtPath),
      });

      expect(recoveryReports).toHaveLength(1);
      expect(recoveryReports[0]?.reapedPgid).toBe(pgid);
      expect(recoveryReports[0]?.committedTaskState).toBe("IMPLEMENTING");
      expect(recoveryReports[0]?.worktreeInspection).toEqual({
        exists: true,
        headSha: handle.baseSha,
        clean: true,
        statusPorcelain: "",
      });

      // Zero orphaned descendants survive anywhere on the host!
      expect(isPidAlive(pidTree.childPid)).toBe(false);
      expect(isPidAlive(pidTree.grandchildPid)).toBe(false);
      expect(isProcessGroupAlive(pgid)).toBe(false);

      // Zombie write with old fencing_token=1 is fenced out deterministically.
      expect(() =>
        store2.transitionTaskState({
          taskId: "chaos-sigkill-1",
          fencingToken: claim.lease.fencing_token,
          toState: "ANVIL_GATING",
        }),
      ).toThrowError(expect.objectContaining({ code: "STALE_FENCING_TOKEN" }));

      // New worker acquires monotonic fencing_token=3 and completes cleanly.
      const rescueLease = store2.acquireLease({
        resourceKey: "task:chaos-sigkill-1",
        ownerWorkerId: "worker-recovery",
        ttlMs: 60_000,
      });
      expect(rescueLease.fencing_token).toBe(3);

      const gated = store2.transitionTaskState({
        taskId: "chaos-sigkill-1",
        fencingToken: rescueLease.fencing_token,
        toState: "ANVIL_GATING",
      });
      expect(gated.state).toBe("ANVIL_GATING");
      expect(store2.verifyAuditChainIntegrity().valid).toBe(true);
    } finally {
      store2.close();
      crucibleManager.reapCrucible(handle, { mode: "force-aborted" });
    }
  });
});
