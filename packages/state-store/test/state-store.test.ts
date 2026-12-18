import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  type DecisionTicket,
  FrozenClock,
  loadCartridgeManifestFile,
} from "@foundry/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FoundryStateStore } from "../src/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const EXAMPLE_MANIFEST_PATH = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");

describe("@foundry/state-store — SQLite WAL, Monotonic Fencing, Crash Recovery & Audit Chain", () => {
  let tempDir = "";
  let dbPath = "";
  let clock: FrozenClock;
  let store: FoundryStateStore;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-state-store-"));
    dbPath = path.join(tempDir, "foundry.sqlite");
    clock = new FrozenClock("2026-06-15T12:00:00.000Z");
    store = new FoundryStateStore({ dbPath, clock });
    store.upsertProject({
      manifest: loadCartridgeManifestFile(EXAMPLE_MANIFEST_PATH),
      bareMirrorPath: "/opt/foundry/mirrors/acme-core-platform.git",
    });
  });

  afterEach(() => {
    store.close();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enables SQLite WAL journal mode and claims queued tasks in strict P0..P3 priority order", () => {
    expect(store.getJournalMode()).toBe("wal");

    store.enqueueTask({
      id: "task-low",
      projectId: "acme-core-platform",
      title: "Refactor helper comments",
      priority: 3,
      baseSha: "1".repeat(40),
    });
    store.enqueueTask({
      id: "task-p0",
      projectId: "acme-core-platform",
      title: "Fix P0 auth session validation crash",
      priority: 0,
      baseSha: "2".repeat(40),
    });

    const firstClaim = store.claimNextQueuedTask({
      ownerWorkerId: "worker-alpha",
      ttlMs: 30_000,
      metadata: { pid: 4100, pgid: 4100 },
    });
    expect(firstClaim?.task.id).toBe("task-p0");
    expect(firstClaim?.task.state).toBe("TRIAGING");
    expect(firstClaim?.task.attempt_count).toBe(1);
    expect(firstClaim?.lease.fencing_token).toBe(1);

    const secondClaim = store.claimNextQueuedTask({
      ownerWorkerId: "worker-beta",
      ttlMs: 30_000,
    });
    expect(secondClaim?.task.id).toBe("task-low");
  });

  it("issues strictly monotonic fencing tokens across releases, expirations, and midnight UTC rollovers", () => {
    clock.setIso("2026-06-15T23:59:50.000Z");

    const lease1 = store.acquireLease({
      resourceKey: "slot:heavy:0",
      ownerWorkerId: "worker-1",
      ttlMs: 20_000,
    });
    expect(lease1.fencing_token).toBe(1);

    // Live lease conflict cannot be preempted even across 1ms before expiry.
    clock.advanceMs(10_000); // Exact 2026-06-16T00:00:00.000Z UTC midnight!
    expect(clock.nowIso()).toBe("2026-06-16T00:00:00.000Z");
    expect(() =>
      store.acquireLease({
        resourceKey: "slot:heavy:0",
        ownerWorkerId: "worker-2",
        ttlMs: 20_000,
      }),
    ).toThrowError(expect.objectContaining({ code: "LEASE_CONFLICT" }));

    // Release lease 1 and re-acquire: token MUST advance to 2 (never reset to 1).
    store.releaseLease({ resourceKey: "slot:heavy:0", fencingToken: lease1.fencing_token });
    const lease2 = store.acquireLease({
      resourceKey: "slot:heavy:0",
      ownerWorkerId: "worker-2",
      ttlMs: 15_000,
    });
    expect(lease2.fencing_token).toBe(2);

    // Let lease 2 expire and acquire by worker-3: token advances to 3.
    clock.advanceMs(15_001);
    const lease3 = store.acquireLease({
      resourceKey: "slot:heavy:0",
      ownerWorkerId: "worker-3",
      ttlMs: 15_000,
    });
    expect(lease3.fencing_token).toBe(3);

    // Stale worker-2 attempting heartbeat or release with fencing_token=2 fails closed.
    expect(() =>
      store.heartbeatLease({
        resourceKey: "slot:heavy:0",
        fencingToken: 2,
        ttlMs: 15_000,
      }),
    ).toThrowError(expect.objectContaining({ code: "STALE_FENCING_TOKEN" }));
  });

  it("fences out zombie workers attempting state transitions after lease expiry and takeover", () => {
    store.enqueueTask({
      id: "task-fenced",
      projectId: "acme-core-platform",
      title: "Fix race condition",
      priority: 1,
      baseSha: "a".repeat(40),
    });

    const claimed = store.claimNextQueuedTask({
      ownerWorkerId: "worker-zombie",
      ttlMs: 60_000,
    })!;
    expect(claimed.lease.fencing_token).toBe(1);

    const implementing = store.transitionTaskState({
      taskId: "task-fenced",
      fencingToken: 1,
      toState: "IMPLEMENTING",
      patch: { candidateSha: "b".repeat(40) },
    });
    expect(implementing.state).toBe("IMPLEMENTING");

    // Worker-zombie stalls past lease TTL; worker-rescuer takes over with fencing_token=2.
    clock.advanceMs(61_000);
    const rescueLease = store.acquireLease({
      resourceKey: "task:task-fenced",
      ownerWorkerId: "worker-rescuer",
      ttlMs: 60_000,
    });
    expect(rescueLease.fencing_token).toBe(2);

    // Worker-zombie wakes up and attempts to transition state with stale fencing_token=1 -> REJECTED!
    expect(() =>
      store.transitionTaskState({
        taskId: "task-fenced",
        fencingToken: 1,
        toState: "FAILED",
      }),
    ).toThrowError(expect.objectContaining({ code: "STALE_FENCING_TOKEN" }));

    expect(store.getTask("task-fenced")?.state).toBe("IMPLEMENTING");

    // Worker-rescuer transitions cleanly using fencing_token=2.
    const gated = store.transitionTaskState({
      taskId: "task-fenced",
      fencingToken: 2,
      toState: "ANVIL_GATING",
    });
    expect(gated.state).toBe("ANVIL_GATING");
  });

  it("recovers expired leases on daemon boot without preempting live leases and reaps recorded PGIDs", async () => {
    store.enqueueTask({
      id: "task-crashed",
      projectId: "acme-core-platform",
      title: "Crashed worker task",
      worktreePath: "/tmp/synthetic-worktree-crashed",
      baseSha: "c".repeat(40),
    });
    store.enqueueTask({
      id: "task-healthy",
      projectId: "acme-core-platform",
      title: "Healthy worker task",
      baseSha: "d".repeat(40),
    });

    const crashedClaim = store.claimNextQueuedTask({
      ownerWorkerId: "worker-dead",
      ttlMs: 10_000,
      metadata: { pid: 9001, pgid: 9001 },
    })!;
    store.transitionTaskState({
      taskId: crashedClaim.task.id,
      fencingToken: crashedClaim.lease.fencing_token,
      toState: "IMPLEMENTING",
    });

    const healthyClaim = store.claimNextQueuedTask({
      ownerWorkerId: "worker-alive",
      ttlMs: 120_000,
      metadata: { pid: 9002, pgid: 9002 },
    })!;

    clock.advanceMs(15_000);

    const reapedPgids: number[] = [];
    const inspectedPaths: string[] = [];

    const reports = await store.recoverExpiredLeases({
      reapProcessGroup: (pgid) => {
        reapedPgids.push(pgid);
      },
      inspectWorktree: (wtPath) => {
        inspectedPaths.push(wtPath);
        return { exists: true, headSha: "c".repeat(40), clean: true };
      },
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]?.resourceKey).toBe("task:task-crashed");
    expect(reports[0]?.expiredFencingToken).toBe(1);
    expect(reports[0]?.nextFencingTokenBarrier).toBe(2);
    expect(reports[0]?.committedTaskState).toBe("IMPLEMENTING");
    expect(reapedPgids).toEqual([9001]);
    expect(inspectedPaths).toEqual(["/tmp/synthetic-worktree-crashed"]);

    // Live lease on task-healthy was untouched!
    expect(store.getLease("task:task-healthy")?.fencing_token).toBe(healthyClaim.lease.fencing_token);

    // Subsequent worker acquiring task-crashed receives fencing_token=3 (above barrier 2).
    const resumedLease = store.acquireLease({
      resourceKey: "task:task-crashed",
      ownerWorkerId: "worker-recovery",
      ttlMs: 60_000,
    });
    expect(resumedLease.fencing_token).toBe(3);
  });

  it("parks tasks non-blockingly into AWAITING_HUMAN (releasing slots) and enforces replay/SHA/TTL on resolution", () => {
    const sha = "e".repeat(40);
    store.enqueueTask({
      id: "task-redline",
      projectId: "acme-core-platform",
      title: "Update workflow permissions",
      baseSha: sha,
    });
    const claim = store.claimNextQueuedTask({ ownerWorkerId: "worker-1", ttlMs: 60_000 })!;
    const lightSlot = store.acquireLease({
      resourceKey: "slot:light:0",
      ownerWorkerId: "worker-1",
      ttlMs: 60_000,
    });
    expect(lightSlot.fencing_token).toBe(1);

    store.transitionTaskState({
      taskId: "task-redline",
      fencingToken: claim.lease.fencing_token,
      toState: "IMPLEMENTING",
      patch: { candidateSha: sha },
    });
    store.transitionTaskState({
      taskId: "task-redline",
      fencingToken: claim.lease.fencing_token,
      toState: "ANVIL_GATING",
    });

    const ticket: DecisionTicket = {
      id: "tkt-redline-1",
      task_id: "task-redline",
      project_id: "acme-core-platform",
      reason: "HARM_REDLINE",
      status: "OPEN",
      tldr: "Diff touches .github/workflows/release.yml. Confirm redline unlock.",
      base_head_sha: sha,
      parked_from_state: "ANVIL_GATING",
      evidence_links: [],
      options: [
        {
          id: "unlock",
          label: "Unlock Redline",
          description: "Allow workflow edit for this SHA.",
          effect: "APPROVE_REDLINE",
          resume_state: "ANVIL_GATING",
          granted_redline_globs: [".github/workflows/**"],
        },
        {
          id: "abort",
          label: "Abort",
          description: "Cancel task.",
          effect: "ABORT_TASK",
          granted_redline_globs: [],
        },
      ],
      notify_channels: ["local-api"],
      hmac_signature: "9".repeat(64),
      created_at: clock.nowIso(),
      expires_at: new Date(clock.nowMs() + 3_600_000).toISOString(),
      resolved_at: null,
    };

    const parked = store.parkTaskForDecision({
      taskId: "task-redline",
      fencingToken: claim.lease.fencing_token,
      ticket,
      releaseResourceKeys: ["slot:light:0"],
    });

    expect(parked.task.state).toBe("AWAITING_HUMAN");
    expect(store.getLease("task:task-redline")).toBeNull();
    expect(store.getLease("slot:light:0")).toBeNull();

    // Stale SHA approval fails closed.
    expect(() =>
      store.resolveDecisionTicket({
        resolutionId: "res-stale",
        ticketId: ticket.id,
        selectedOptionId: "unlock",
        actorId: "maintainer@example.com",
        channel: "local-api",
        deliveryId: "deliv-stale",
        reviewedHeadSha: "0".repeat(40),
        rawPayloadSha256: "8".repeat(64),
      }),
    ).toThrowError(expect.objectContaining({ code: "STALE_HEAD_SHA" }));

    // Valid resolution resumes task to ANVIL_GATING and records granted redline globs.
    const resolved = store.resolveDecisionTicket({
      resolutionId: "res-ok",
      ticketId: ticket.id,
      selectedOptionId: "unlock",
      actorId: "maintainer@example.com",
      channel: "local-api",
      deliveryId: "deliv-1",
      reviewedHeadSha: sha,
      rawPayloadSha256: "7".repeat(64),
    });

    expect(resolved.task.state).toBe("ANVIL_GATING");
    expect(resolved.ticket.status).toBe("RESOLVED");
    expect(store.getGrantedRedlineGlobs("task-redline")).toEqual([".github/workflows/**"]);

    // Replay of the exact delivery_id fails closed with REPLAY_DETECTED.
    expect(() =>
      store.resolveDecisionTicket({
        resolutionId: "res-replay",
        ticketId: ticket.id,
        selectedOptionId: "unlock",
        actorId: "maintainer@example.com",
        channel: "local-api",
        deliveryId: "deliv-1",
        reviewedHeadSha: sha,
        rawPayloadSha256: "7".repeat(64),
      }),
    ).toThrowError(expect.objectContaining({ code: "REPLAY_DETECTED" }));
  });

  it("enforces immutable append-only audit_events triggers, SHA-256 chain integrity, and fail-closed DB corruption backup", () => {
    store.enqueueTask({
      id: "task-audit",
      projectId: "acme-core-platform",
      title: "Verify audit chain",
    });

    const integrity = store.verifyAuditChainIntegrity();
    expect(integrity.valid).toBe(true);
    expect(integrity.eventCount).toBeGreaterThanOrEqual(2);

    // Direct SQLite UPDATE/DELETE against audit_events must be blocked by SQLite triggers!
    const rawDb = new DatabaseSync(dbPath);
    try {
      expect(() =>
        rawDb.exec("UPDATE audit_events SET actor_id = 'tampered' WHERE seq = 1;"),
      ).toThrow(/audit_events ledger is append-only immutable/);
      expect(() => rawDb.exec("DELETE FROM audit_events WHERE seq = 1;")).toThrow(
        /audit_events ledger is append-only immutable/,
      );
    } finally {
      rawDb.close();
    }

    // Corrupted file header fails closed and backs up the corrupted file aside.
    const corruptPath = path.join(tempDir, "corrupt.sqlite");
    fs.writeFileSync(corruptPath, "NOT_A_VALID_SQLITE3_DATABASE_HEADER", "utf8");

    expect(() => new FoundryStateStore({ dbPath: corruptPath, clock })).toThrowError(
      expect.objectContaining({ code: "UNKNOWN_STATE_STORE_FAILURE" }),
    );
    const backups = fs
      .readdirSync(tempDir)
      .filter((name) => name.startsWith("corrupt.sqlite.corrupt.") && name.endsWith(".bak"));
    expect(backups).toHaveLength(1);
  });
});
