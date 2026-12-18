import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FrozenClock, loadCartridgeManifestFile } from "@foundry/contracts";
import { HostSlotGovernor } from "@foundry/crucible-sandbox";
import {
  DecisionGatewayService,
  DecisionWebhookServer,
  GitHubWebhookCommentAdapter,
  LocalApiCliAdapter,
  WeComCardAdapter,
} from "@foundry/decision-gateway";
import { FoundryStateStore } from "@foundry/state-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXAMPLE_MANIFEST_PATH = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");

const CHAOS_HMAC_SECRET = "chaos-hmac-secret-32-bytes-minimum-key-999";
const CHAOS_GH_SECRET = "chaos-github-webhook-secret-key-888";
const CHAOS_WECOM_AES_KEY = crypto
  .createHash("sha256")
  .update("chaos-wecom-aes-key-seed")
  .digest("base64")
  .replace(/=+$/, "");

describe("Tier-1 Chaos: Non-Blocking Slot Unblock, Concurrent Webhook Replay Race, Stale-SHA & Expiry", () => {
  let tempDir = "";
  let clock: FrozenClock;
  let store: FoundryStateStore;
  let server: DecisionWebhookServer | null = null;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-chaos-webhooks-"));
    clock = new FrozenClock("2026-06-15T12:00:00.000Z");
    store = new FoundryStateStore({
      dbPath: path.join(tempDir, "chaos-webhooks.sqlite"),
      clock,
    });
    store.upsertProject({
      manifest: loadCartridgeManifestFile(EXAMPLE_MANIFEST_PATH),
    });
  });

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
    store.close();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("unblocks HeavySlot waiters immediately upon AWAITING_HUMAN park, intercepts stale SHAs, and deduplicates concurrent replay bursts", async () => {
    const governor = new HostSlotGovernor({ lightSlots: 1, heavySlots: 1 });
    const ghAdapter = new GitHubWebhookCommentAdapter({
      webhookSecret: CHAOS_GH_SECRET,
      authorizedMaintainers: ["principal-reviewer"],
    });
    const wecomAdapter = new WeComCardAdapter({
      corpId: "ww_acme_chaos",
      callbackToken: "chaos_wecom_token",
      encodingAesKey: CHAOS_WECOM_AES_KEY,
    });
    const localAdapter = new LocalApiCliAdapter({
      hmacSecret: CHAOS_HMAC_SECRET,
      clock,
    });

    const gateway = new DecisionGatewayService({
      stateStore: store,
      hmacSecret: CHAOS_HMAC_SECRET,
      clock,
      adapters: [localAdapter, ghAdapter, wecomAdapter],
    });

    server = new DecisionWebhookServer({ gateway, host: "127.0.0.1", port: 0 });
    const baseUrl = await server.start();

    // 1. Task A holds the host's SOLE Heavy Slot and SQLite slot lease.
    const shaA = "11223344".repeat(5);
    const staleSha = "99887766".repeat(5);

    store.enqueueTask({
      id: "task-parked-a",
      projectId: "acme-core-platform",
      title: "Touches migration redline",
      priority: 1,
      baseSha: shaA,
    });
    const claimA = store.claimNextQueuedTask({ ownerWorkerId: "worker-a", ttlMs: 60_000 })!;
    store.transitionTaskState({
      taskId: "task-parked-a",
      fencingToken: claimA.lease.fencing_token,
      toState: "IMPLEMENTING",
      patch: { candidateSha: shaA },
    });
    store.transitionTaskState({
      taskId: "task-parked-a",
      fencingToken: claimA.lease.fencing_token,
      toState: "ANVIL_GATING",
    });

    const heavyPermitA = await governor.acquireHeavy("task-parked-a", { priority: 1 });
    store.acquireLease({
      resourceKey: heavyPermitA.resourceKey,
      ownerWorkerId: "worker-a",
      ttlMs: 60_000,
    });

    // Queue P0 Task B waiting for the Heavy Slot while Task A is about to park!
    let taskBAcquiredHeavyWhileAParked = false;
    const taskBHeavyWaiter = governor.acquireHeavy("task-urgent-b", { priority: 0 }).then((permit) => {
      taskBAcquiredHeavyWhileAParked = store.getTask("task-parked-a")?.state === "AWAITING_HUMAN";
      permit.release();
    });

    expect(governor.snapshot().heavy.queued).toBe(1);

    await gateway.parkTask({
      ticketId: "tkt-chaos-a",
      taskId: "task-parked-a",
      fencingToken: claimA.lease.fencing_token,
      reason: "HARM_REDLINE",
      tldr: "Migration adds DROP COLUMN on sessions table. Confirm destructive migration.",
      baseHeadSha: shaA,
      ttlHours: 24,
      releaseResourceKeys: [heavyPermitA.resourceKey],
      onSlotsReleased: () => {
        heavyPermitA.release();
      },
      options: [
        {
          id: "approve-migration",
          label: "Approve Migration",
          description: "Unlock db/migrations/** for this commit.",
          effect: "APPROVE_REDLINE",
          resume_state: "ANVIL_GATING",
          granted_redline_globs: ["db/migrations/**"],
        },
      ],
    });

    // Task B immediately acquired and completed its Heavy Slot work while Task A stays parked!
    await taskBHeavyWaiter;
    expect(taskBAcquiredHeavyWhileAParked).toBe(true);
    expect(store.getLease("slot:heavy:0")).toBeNull();

    // 2. Attack 1: Validly signed GitHub maintainer command referencing a STALE commit SHA -> HTTP 409!
    const stalePayload = Buffer.from(
      JSON.stringify({
        action: "created",
        sender: { login: "principal-reviewer" },
        comment: {
          author_association: "OWNER",
          body: `/foundry decide tkt-chaos-a approve-migration --sha ${staleSha}`,
        },
      }),
      "utf8",
    );
    const staleRes = await fetch(`${baseUrl}/api/v1/webhooks/github-comment`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "gh-chaos-stale-1",
        "x-hub-signature-256": ghAdapter.computeGitHubSignature(stalePayload),
      },
      body: stalePayload,
    });
    expect(staleRes.status).toBe(409);
    const staleJson = (await staleRes.json()) as { code: string };
    expect(staleJson.code).toBe("STALE_HEAD_SHA");
    expect(store.getTask("task-parked-a")?.state).toBe("AWAITING_HUMAN");

    // 3. Attack 2: Fire 5 identical signed webhook deliveries concurrently (`Promise.all` replay burst)!
    const validPayload = Buffer.from(
      JSON.stringify({
        action: "created",
        sender: { login: "principal-reviewer" },
        comment: {
          author_association: "OWNER",
          body: `/foundry decide tkt-chaos-a approve-migration --sha ${shaA}`,
        },
      }),
      "utf8",
    );
    const validSig = ghAdapter.computeGitHubSignature(validPayload);

    const burstResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${baseUrl}/api/v1/webhooks/github-comment`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issue_comment",
            "x-github-delivery": "gh-chaos-replay-burst-1",
            "x-hub-signature-256": validSig,
          },
          body: validPayload,
        }),
      ),
    );

    const statuses = burstResponses.map((r) => r.status).sort((a, b) => a - b);
    // Strictly ONE 200 OK and FOUR 409 REPLAY_DETECTED!
    expect(statuses).toEqual([200, 409, 409, 409, 409]);
    expect(store.getTask("task-parked-a")?.state).toBe("ANVIL_GATING");

    // Secondary replay with a brand-new delivery ID against the already-RESOLVED ticket also fails closed (409 TICKET_NOT_OPEN)!
    const lateReplay = await fetch(`${baseUrl}/api/v1/webhooks/github-comment`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "gh-chaos-new-delivery-id-on-resolved",
        "x-hub-signature-256": validSig,
      },
      body: validPayload,
    });
    expect(lateReplay.status).toBe(409);

    // 4. Attack 3: Exact millisecond TTL expiry boundary across WeCom encrypted callback -> HTTP 410 TICKET_EXPIRED!
    const shaC = "55667788".repeat(5);
    store.enqueueTask({
      id: "task-expiring-c",
      projectId: "acme-core-platform",
      title: "Expiring ticket boundary check",
      baseSha: shaC,
    });
    const claimC = store.claimNextQueuedTask({ ownerWorkerId: "worker-c", ttlMs: 60_000 })!;
    await gateway.parkTask({
      ticketId: "tkt-chaos-expire",
      taskId: "task-expiring-c",
      fencingToken: claimC.lease.fencing_token,
      reason: "SPEC_CONFLICT",
      tldr: "Ambiguous retry policy on billing webhook. Confirm retry backoff.",
      baseHeadSha: shaC,
      ttlHours: 1,
      notifyChannels: ["wecom-card"],
      options: [
        {
          id: "exponential",
          label: "Exponential Backoff",
          description: "Use exponential retry.",
          effect: "RESUME",
          resume_state: "TRIAGING",
          granted_redline_globs: [],
        },
      ],
    });

    // Advance FrozenClock to the EXACT millisecond of `expires_at` (1 hour = 3,600,000 ms).
    clock.advanceMs(3_600_000);

    const encryptedXml = wecomAdapter.encryptMessage(
      `<xml><FromUserName><![CDATA[lead_architect]]></FromUserName><MsgId>msg-exp-1</MsgId><EventKey><![CDATA[foundry:v1:tkt-chaos-expire:exponential:${shaC}]]></EventKey></xml>`,
    );
    const ts = String(Math.floor(clock.nowMs() / 1000));
    const sig = wecomAdapter.computeMsgSignature(ts, "nonceExp", encryptedXml);

    const expiredResp = await fetch(
      `${baseUrl}/api/v1/webhooks/wecom-card?msg_signature=${encodeURIComponent(sig)}&timestamp=${ts}&nonce=nonceExp`,
      {
        method: "POST",
        headers: { "content-type": "text/xml; charset=utf-8" },
        body: `<xml><Encrypt><![CDATA[${encryptedXml}]]></Encrypt></xml>`,
      },
    );

    expect(expiredResp.status).toBe(410);
    expect(store.getDecisionTicket("tkt-chaos-expire")?.status).toBe("EXPIRED");
    expect(store.getTask("task-expiring-c")?.state).toBe("AWAITING_HUMAN");
    expect(store.verifyAuditChainIntegrity().valid).toBe(true);
  });
});
