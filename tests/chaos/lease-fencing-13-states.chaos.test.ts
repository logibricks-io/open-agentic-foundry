import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type DecisionTicket,
  FrozenClock,
  loadCartridgeManifestFile,
  TASK_STATES,
  type TaskState,
} from "@foundry/contracts";
import { FoundryStateStore } from "@foundry/state-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXAMPLE_MANIFEST_PATH = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");

describe("Tier-1 Chaos: Lease Fencing & Split-Brain Zombie Rejection Across All 13 Task States", () => {
  let tempDir = "";
  let clock: FrozenClock;
  let store: FoundryStateStore;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-chaos-leases-"));
    clock = new FrozenClock("2026-06-15T23:55:00.000Z");
    store = new FoundryStateStore({
      dbPath: path.join(tempDir, "chaos-leases.sqlite"),
      clock,
    });
    store.upsertProject({
      manifest: loadCartridgeManifestFile(EXAMPLE_MANIFEST_PATH),
    });
  });

  afterEach(() => {
    store.close();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("visits all 13 canonical states while fencing out split-brain zombie workers at every hop across UTC midnight", async () => {
    const visitedStates = new Set<TaskState>();
    const staleTokens: number[] = [];
    const sha = "f0e1d2c3".repeat(5);

    // Sibling live task whose lease must NEVER be preempted by crash recovery cycles.
    store.enqueueTask({
      id: "task-bystander",
      projectId: "acme-core-platform",
      title: "Long-running healthy bystander task",
      baseSha: sha,
    });
    const bystanderClaim = store.claimNextQueuedTask({
      ownerWorkerId: "worker-bystander",
      ttlMs: 3_600_000,
    })!;

    // Exercise FAILED -> QUEUED re-enqueue edge first so all 13 states are traversed.
    store.enqueueTask({
      id: "task-13-states",
      projectId: "acme-core-platform",
      title: "Full 13-state chaos traversal",
      priority: 0,
      baseSha: sha,
    });
    visitedStates.add(store.getTask("task-13-states")!.state); // QUEUED

    const firstClaim = store.claimNextQueuedTask({
      ownerWorkerId: "worker-gen-1",
      ttlMs: 30_000,
    })!;
    visitedStates.add(firstClaim.task.state); // TRIAGING

    // Fail once and operator re-enqueues FAILED -> QUEUED -> TRIAGING.
    const failedOnce = store.transitionTaskState({
      taskId: "task-13-states",
      fencingToken: firstClaim.lease.fencing_token,
      toState: "FAILED",
    });
    visitedStates.add(failedOnce.state); // FAILED

    const requeued = store.transitionTaskState({
      taskId: "task-13-states",
      fencingToken: firstClaim.lease.fencing_token,
      toState: "QUEUED",
    });
    expect(requeued.state).toBe("QUEUED");
    store.releaseLease({
      resourceKey: "task:task-13-states",
      fencingToken: firstClaim.lease.fencing_token,
    });
    staleTokens.push(firstClaim.lease.fencing_token);

    let activeLease = store.claimNextQueuedTask({
      ownerWorkerId: "worker-gen-2",
      ttlMs: 60_000,
    })!.lease;

    const assertAllStaleTokensRejected = (attemptedTarget: TaskState): void => {
      for (const zombieToken of staleTokens) {
        expect(() =>
          store.transitionTaskState({
            taskId: "task-13-states",
            fencingToken: zombieToken,
            toState: attemptedTarget,
          }),
        ).toThrowError(expect.objectContaining({ code: "STALE_FENCING_TOKEN" }));

        expect(() =>
          store.heartbeatLease({
            resourceKey: "task:task-13-states",
            fencingToken: zombieToken,
            ttlMs: 60_000,
          }),
        ).toThrowError(expect.objectContaining({ code: "STALE_FENCING_TOKEN" }));
      }
    };

    const simulateWorkerCrashAndTakeover = async (genLabel: string): Promise<void> => {
      staleTokens.push(activeLease.fencing_token);
      clock.advanceMs(65_000); // Crosses 2026-06-16T00:00:00.000Z UTC midnight deterministically!
      store.heartbeatLease({
        resourceKey: "task:task-bystander",
        fencingToken: bystanderClaim.lease.fencing_token,
        ttlMs: 3_600_000,
      });

      const reclaimed = await store.recoverExpiredLeases();
      expect(reclaimed.map((r) => r.resourceKey)).toEqual(["task:task-13-states"]);

      // Bystander live lease remains completely untouched.
      expect(store.getLease("task:task-bystander")?.fencing_token).toBe(
        bystanderClaim.lease.fencing_token,
      );

      const nextLease = store.acquireLease({
        resourceKey: "task:task-13-states",
        ownerWorkerId: genLabel,
        ttlMs: 60_000,
      });
      expect(nextLease.fencing_token).toBeGreaterThan(activeLease.fencing_token);
      activeLease = nextLease;
    };

    // Walk: TRIAGING -> IMPLEMENTING -> ANVIL_GATING -> VISUAL_QA -> REVIEWING -> AWAITING_HUMAN -> READY_TO_MERGE -> MERGED -> RELEASING -> SOAKING -> COMPLETED
    const preParkHopSequence: TaskState[] = [
      "IMPLEMENTING",
      "ANVIL_GATING",
      "VISUAL_QA",
      "REVIEWING",
    ];

    let generation = 3;
    for (const targetState of preParkHopSequence) {
      await simulateWorkerCrashAndTakeover(`worker-gen-${String(generation++)}`);
      assertAllStaleTokensRejected("FAILED");

      const updated = store.transitionTaskState({
        taskId: "task-13-states",
        fencingToken: activeLease.fencing_token,
        toState: targetState,
        patch: { candidateSha: sha, reviewedSha: targetState === "REVIEWING" ? sha : undefined },
      });
      visitedStates.add(updated.state);
    }

    // Park into AWAITING_HUMAN (releases lease) and resume to READY_TO_MERGE via verified resolution.
    const ticket: DecisionTicket = {
      id: "tkt-chaos-13",
      task_id: "task-13-states",
      project_id: "acme-core-platform",
      reason: "REVIEW_DEADLOCK",
      status: "OPEN",
      tldr: "Three review rounds reached deadlock on allocation threshold. Maintainer tie-break required.",
      base_head_sha: sha,
      parked_from_state: "REVIEWING",
      evidence_links: [],
      options: [
        {
          id: "approve-merge",
          label: "Approve Merge",
          description: "Proceed to merge.",
          effect: "APPROVE_MERGE",
          resume_state: "READY_TO_MERGE",
          granted_redline_globs: [],
        },
      ],
      notify_channels: ["local-api"],
      hmac_signature: "a".repeat(64),
      created_at: clock.nowIso(),
      expires_at: new Date(clock.nowMs() + 3_600_000).toISOString(),
      resolved_at: null,
    };

    staleTokens.push(activeLease.fencing_token);
    const parked = store.parkTaskForDecision({
      taskId: "task-13-states",
      fencingToken: activeLease.fencing_token,
      ticket,
    });
    visitedStates.add(parked.task.state); // AWAITING_HUMAN
    assertAllStaleTokensRejected("FAILED");

    const resolved = store.resolveDecisionTicket({
      resolutionId: "res-chaos-13",
      ticketId: ticket.id,
      selectedOptionId: "approve-merge",
      actorId: "maintainer@example.com",
      channel: "local-api",
      deliveryId: "chaos-deliv-13",
      reviewedHeadSha: sha,
      rawPayloadSha256: "b".repeat(64),
    });
    visitedStates.add(resolved.task.state); // READY_TO_MERGE

    activeLease = store.acquireLease({
      resourceKey: "task:task-13-states",
      ownerWorkerId: `worker-gen-${String(generation++)}`,
      ttlMs: 60_000,
    });

    const postParkSequence: TaskState[] = ["MERGED", "RELEASING", "SOAKING", "COMPLETED"];
    for (const targetState of postParkSequence) {
      await simulateWorkerCrashAndTakeover(`worker-gen-${String(generation++)}`);
      assertAllStaleTokensRejected("FAILED");

      const updated = store.transitionTaskState({
        taskId: "task-13-states",
        fencingToken: activeLease.fencing_token,
        toState: targetState,
        patch: targetState === "MERGED" ? { mergedSha: sha } : undefined,
      });
      visitedStates.add(updated.state);
    }

    // Terminal COMPLETED state rejects even the active lease holder from further transitions.
    expect(() =>
      store.transitionTaskState({
        taskId: "task-13-states",
        fencingToken: activeLease.fencing_token,
        toState: "RELEASING",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_STATE_TRANSITION" }));

    // Every single one of the 13 canonical states was exercised!
    expect([...visitedStates].sort()).toEqual([...TASK_STATES].sort());

    // Cryptographic audit hash chain remains 100% intact after all failovers.
    const auditIntegrity = store.verifyAuditChainIntegrity();
    expect(auditIntegrity.valid).toBe(true);
    expect(auditIntegrity.eventCount).toBeGreaterThan(25);
  });
});
