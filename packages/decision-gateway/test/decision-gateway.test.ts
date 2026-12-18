import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FrozenClock, loadCartridgeManifestFile } from "@foundry/contracts";
import { FoundryStateStore } from "@foundry/state-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DecisionGatewayService,
  DecisionHmacSigner,
  DecisionWebhookServer,
  FeishuCardAdapter,
  GitHubWebhookCommentAdapter,
  LocalApiCliAdapter,
  LocalDecisionCliClient,
  SlackInteractiveAdapter,
  WeComCardAdapter,
} from "../src/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const EXAMPLE_MANIFEST_PATH = path.join(REPO_ROOT, "examples", "cartridge-manifest.example.yaml");

const SYNTHETIC_HMAC_SECRET = "foundry-unit-test-hmac-secret-32bytes-012345";
const SYNTHETIC_GH_SECRET = "foundry-unit-test-gh-webhook-secret-99";
const SYNTHETIC_WECOM_AES_KEY = crypto
  .createHash("sha256")
  .update("foundry-synthetic-wecom-aes-seed")
  .digest("base64")
  .replace(/=+$/, "");

describe("@foundry/decision-gateway — Parking, HTTPS/HTTP Webhooks, CLI, GitHub & WeCom Adapters", () => {
  let tempDir = "";
  let clock: FrozenClock;
  let store: FoundryStateStore;
  let server: DecisionWebhookServer | null = null;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-decision-gw-"));
    clock = new FrozenClock("2026-06-15T12:00:00.000Z");
    store = new FoundryStateStore({
      dbPath: path.join(tempDir, "state.sqlite"),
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

  function seedImplementingTask(taskId: string, sha: string): { fencingToken: number } {
    store.enqueueTask({
      id: taskId,
      projectId: "acme-core-platform",
      title: `Task ${taskId}`,
      baseSha: sha,
    });
    const claimed = store.claimNextQueuedTask({
      ownerWorkerId: "worker-1",
      ttlMs: 60_000,
    })!;
    store.transitionTaskState({
      taskId,
      fencingToken: claimed.lease.fencing_token,
      toState: "IMPLEMENTING",
      patch: { candidateSha: sha },
    });
    return { fencingToken: claimed.lease.fencing_token };
  }

  it("rejects short or placeholder FOUNDRY_DECISION_HMAC_SECRET values", () => {
    expect(() => new DecisionHmacSigner("short")).toThrowError(
      expect.objectContaining({ code: "SIGNATURE_INVALID" }),
    );
    expect(() => new DecisionHmacSigner("replace-with-32-byte-random-hex")).toThrowError(
      expect.objectContaining({ code: "SIGNATURE_INVALID" }),
    );
  });

  it("returns the task audit with its active ticket and task-scoped events", async () => {
    const taskId = "task-audit-parked";
    const sha = "a1b2c3d4".repeat(5);
    const { fencingToken } = seedImplementingTask(taskId, sha);
    const gateway = new DecisionGatewayService({
      stateStore: store,
      hmacSecret: SYNTHETIC_HMAC_SECRET,
      clock,
    });
    const { task, ticket } = await gateway.parkTask({
      ticketId: "tkt-audit-1",
      taskId,
      fencingToken,
      reason: "SPEC_CONFLICT",
      tldr: "Choose how to resolve the specification conflict.",
      baseHeadSha: sha,
      options: [
        {
          id: "resume",
          label: "Resume Implementation",
          description: "Proceed with the current specification.",
          effect: "RESUME",
          resume_state: "IMPLEMENTING",
          granted_redline_globs: [],
        },
      ],
    });
    const queuedTask = store.enqueueTask({
      id: "task-audit:queued",
      projectId: "acme-core-platform",
      title: "Queued audit task",
    });

    server = new DecisionWebhookServer({ gateway });
    const baseUrl = await server.start();
    const response = await fetch(`${baseUrl}/api/v1/tasks/${taskId}/audit`);

    expect(response.status).toBe(200);
    const auditEvents = store.listAuditEvents(taskId);
    expect(auditEvents.map(({ eventType }) => eventType)).toEqual([
      "TASK_ENQUEUED",
      "TASK_CLAIMED",
      "TASK_STATE_TRANSITIONED",
      "TASK_PARKED_AWAITING_HUMAN",
    ]);
    expect(await response.json()).toEqual({ task, activeTicket: ticket, auditEvents });

    const queuedResponse = await fetch(
      `${baseUrl}/api/v1/tasks/${encodeURIComponent(queuedTask.id)}/audit`,
    );
    expect(queuedResponse.status).toBe(200);
    expect(await queuedResponse.json()).toEqual({
      task: queuedTask,
      activeTicket: null,
      auditEvents: store.listAuditEvents(queuedTask.id),
    });
  });

  it("returns 404 with a task-specific error when the audited task is missing", async () => {
    const gateway = new DecisionGatewayService({
      stateStore: store,
      hmacSecret: SYNTHETIC_HMAC_SECRET,
      clock,
    });
    server = new DecisionWebhookServer({ gateway });
    const baseUrl = await server.start();

    const response = await fetch(`${baseUrl}/api/v1/tasks/task-audit-missing/audit`);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Task not found" });
  });

  it("parks task non-blockingly (invoking onSlotsReleased) and resolves via LocalDecisionCliClient", async () => {
    const sha = "a1b2c3d4".repeat(5);
    const { fencingToken } = seedImplementingTask("task-cli-1", sha);

    let slotReleasedSync = false;
    const emittedHints: string[] = [];

    const localAdapter = new LocalApiCliAdapter({
      hmacSecret: SYNTHETIC_HMAC_SECRET,
      clock,
      onTicketEmitted: (_ticket, hint) => {
        // Must run AFTER onSlotsReleased!
        expect(slotReleasedSync).toBe(true);
        emittedHints.push(hint);
      },
    });

    const gateway = new DecisionGatewayService({
      stateStore: store,
      hmacSecret: SYNTHETIC_HMAC_SECRET,
      clock,
      adapters: [localAdapter],
    });

    server = new DecisionWebhookServer({ gateway, host: "127.0.0.1", port: 0, maxBodyBytes: 4096 });
    const baseUrl = await server.start();

    const parked = await gateway.parkTask({
      ticketId: "tkt-cli-1",
      taskId: "task-cli-1",
      fencingToken,
      reason: "SPEC_CONFLICT",
      tldr: "Issue requests session TTL 30d while subsystem spec mandates max 7d. Choose canonical TTL.",
      baseHeadSha: sha,
      notifyChannels: ["local-api"],
      onSlotsReleased: () => {
        slotReleasedSync = true;
      },
      options: [
        {
          id: "keep-7d",
          label: "Keep 7d Spec",
          description: "Enforce 7-day maximum TTL per subsystem spec.",
          effect: "RESUME",
          resume_state: "IMPLEMENTING",
          granted_redline_globs: [],
        },
        {
          id: "abort",
          label: "Abort",
          description: "Close task.",
          effect: "ABORT_TASK",
          granted_redline_globs: [],
        },
      ],
    });

    expect(parked.task.state).toBe("AWAITING_HUMAN");
    expect(emittedHints[0]).toContain("foundry decide tkt-cli-1 --option keep-7d");

    // Oversized body (> 4096 bytes) is rejected with HTTP 413.
    const bigRes = await fetch(`${baseUrl}/api/v1/decisions/tkt-cli-1/resolve`, {
      method: "POST",
      body: "x".repeat(5000),
    });
    expect(bigRes.status).toBe(413);

    const cliClient = new LocalDecisionCliClient({
      baseUrl,
      hmacSecret: SYNTHETIC_HMAC_SECRET,
      clock,
    });

    // Skewed clock (+10 minutes) on client is rejected with 401 SIGNATURE_INVALID.
    const skewedClock = new FrozenClock("2026-06-15T12:10:00.000Z");
    const skewedClient = new LocalDecisionCliClient({
      baseUrl,
      hmacSecret: SYNTHETIC_HMAC_SECRET,
      clock: skewedClock,
    });
    await expect(
      skewedClient.resolveTicket({
        ticketId: "tkt-cli-1",
        selectedOptionId: "keep-7d",
        actorId: "operator@example.com",
        reviewedHeadSha: sha,
      }),
    ).rejects.toMatchObject({ code: "SIGNATURE_INVALID" });

    // Valid signed CLI call resolves ticket and transitions task back to IMPLEMENTING.
    const resolved = await cliClient.resolveTicket({
      ticketId: "tkt-cli-1",
      selectedOptionId: "keep-7d",
      actorId: "operator@example.com",
      reviewedHeadSha: sha,
      guidanceNote: "Confirmed 7d cap with security lead.",
    });

    expect(resolved.task.state).toBe("IMPLEMENTING");
    expect(resolved.resolution.hmac_verified).toBe(true);
    expect(resolved.resolution.guidance_note).toBe("Confirmed 7d cap with security lead.");
  });

  it("verifies GitHub X-Hub-Signature-256, blocks unauthorized commenters, and resolves maintainer slash commands", async () => {
    const sha = "b2c3d4e5".repeat(5);
    const { fencingToken } = seedImplementingTask("task-gh-1", sha);

    const publishedComments: string[] = [];
    const ghAdapter = new GitHubWebhookCommentAdapter({
      webhookSecret: SYNTHETIC_GH_SECRET,
      authorizedMaintainers: ["lead-maintainer"],
      postCommentFn: async ({ markdown }) => {
        publishedComments.push(markdown);
        return { commentUrl: "https://github.com/acme-org/core-platform/issues/42#issuecomment-1" };
      },
    });

    const gateway = new DecisionGatewayService({
      stateStore: store,
      hmacSecret: SYNTHETIC_HMAC_SECRET,
      clock,
      adapters: [ghAdapter],
    });

    server = new DecisionWebhookServer({ gateway, host: "127.0.0.1", port: 0 });
    const baseUrl = await server.start();

    await gateway.parkTask({
      ticketId: "tkt-gh-42",
      taskId: "task-gh-1",
      fencingToken,
      reason: "HARM_REDLINE",
      tldr: "Candidate commit modifies .github/workflows/ci.yml. Maintainer unlock required.",
      baseHeadSha: sha,
      notifyChannels: ["github-comment"],
      options: [
        {
          id: "approve-ci",
          label: "Approve CI Edit",
          description: "Allow workflow update.",
          effect: "APPROVE_REDLINE",
          resume_state: "ANVIL_GATING",
          granted_redline_globs: [".github/workflows/**"],
        },
      ],
    });

    expect(publishedComments[0]).toContain(`/foundry decide tkt-gh-42 approve-ci --sha ${sha}`);

    // 1. Tampered signature -> 401
    const rawTampered = Buffer.from(JSON.stringify({ action: "created" }), "utf8");
    const badSigRes = await fetch(`${baseUrl}/api/v1/webhooks/github-comment`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "gh-deliv-bad",
        "x-hub-signature-256": "sha256=" + "0".repeat(64),
      },
      body: rawTampered,
    });
    expect(badSigRes.status).toBe(401);

    // 2. Unauthorized external commenter (`author_association: "NONE"`) -> 403
    const unauthPayload = Buffer.from(
      JSON.stringify({
        action: "created",
        sender: { login: "random-outsider" },
        comment: {
          author_association: "NONE",
          body: `/foundry decide tkt-gh-42 approve-ci --sha ${sha}`,
        },
      }),
      "utf8",
    );
    const unauthRes = await fetch(`${baseUrl}/api/v1/webhooks/github-comment`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "gh-deliv-unauth",
        "x-hub-signature-256": ghAdapter.computeGitHubSignature(unauthPayload),
      },
      body: unauthPayload,
    });
    expect(unauthRes.status).toBe(403);
    expect(store.getTask("task-gh-1")?.state).toBe("AWAITING_HUMAN");

    // 3. Authorized maintainer resolves via `/foundry decide` -> 200
    const authPayload = Buffer.from(
      JSON.stringify({
        action: "created",
        sender: { login: "lead-maintainer" },
        comment: {
          author_association: "NONE",
          body: `LGTM!\n/foundry decide tkt-gh-42 approve-ci --sha ${sha} Verified workflow permissions`,
        },
      }),
      "utf8",
    );
    const okRes = await fetch(`${baseUrl}/api/v1/webhooks/github-comment`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "gh-deliv-ok",
        "x-hub-signature-256": ghAdapter.computeGitHubSignature(authPayload),
      },
      body: authPayload,
    });
    expect(okRes.status).toBe(200);
    expect(store.getTask("task-gh-1")?.state).toBe("ANVIL_GATING");
    expect(store.getGrantedRedlineGlobs("task-gh-1")).toEqual([".github/workflows/**"]);
  });

  it("supports direct inbound HTTPS TLS + WeComCardAdapter URL challenge and AES-256-CBC card callbacks", async () => {
    const keyPath = path.join(tempDir, "tls-key.tmp");
    const certPath = path.join(tempDir, "tls-cert.tmp");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
      ],
      { stdio: "ignore" },
    );

    const tlsKey = fs.readFileSync(keyPath);
    const tlsCert = fs.readFileSync(certPath);

    const wecom = new WeComCardAdapter({
      corpId: "ww_acme_synthetic_corp",
      callbackToken: "wecom_synthetic_token_123",
      encodingAesKey: SYNTHETIC_WECOM_AES_KEY,
    });

    const gateway = new DecisionGatewayService({
      stateStore: store,
      hmacSecret: SYNTHETIC_HMAC_SECRET,
      clock,
      adapters: [wecom],
    });

    server = new DecisionWebhookServer({
      gateway,
      host: "127.0.0.1",
      port: 0,
      tls: { key: tlsKey, cert: tlsCert },
    });
    const httpsBaseUrl = await server.start();
    expect(httpsBaseUrl.startsWith("https://127.0.0.1:")).toBe(true);

    // Helper for loopback HTTPS request using our ephemeral self-signed CA cert.
    const httpsRequest = (
      method: "GET" | "POST",
      urlPath: string,
      body?: string,
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const target = new URL(urlPath, httpsBaseUrl);
        const req = https.request(
          target,
          {
            method,
            ca: tlsCert,
            rejectUnauthorized: false,
            headers: body
              ? {
                  "content-type": "text/xml; charset=utf-8",
                  "content-length": Buffer.byteLength(body, "utf8"),
                }
              : undefined,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        req.on("error", reject);
        if (body) req.write(body);
        req.end();
      });

    // 1. WeCom GET URL verification (`echostr` decryption)
    const encryptedEcho = wecom.encryptMessage("wecom-challenge-echo-42");
    const ts = "1750000000";
    const nonce = "nonce99";
    const echoSig = wecom.computeMsgSignature(ts, nonce, encryptedEcho);

    const challengeResp = await httpsRequest(
      "GET",
      `/api/v1/webhooks/wecom-card?msg_signature=${encodeURIComponent(echoSig)}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(encryptedEcho)}`,
    );
    expect(challengeResp.status).toBe(200);
    expect(challengeResp.body).toBe("wecom-challenge-echo-42");

    // 2. Park a task and resolve via encrypted WeCom template_card button callback over HTTPS!
    const sha = "c3d4e5f6".repeat(5);
    const { fencingToken } = seedImplementingTask("task-wecom-1", sha);
    const parked = await gateway.parkTask({
      ticketId: "tkt-wecom-1",
      taskId: "task-wecom-1",
      fencingToken,
      reason: "UX_CHANGE",
      tldr: "Checkout CTA button moved into sticky footer. Confirm UX change.",
      baseHeadSha: sha,
      notifyChannels: ["wecom-card"],
      options: [
        {
          id: "approve-ux",
          label: "Approve UX",
          description: "Proceed to adversarial review.",
          effect: "RESUME",
          resume_state: "REVIEWING",
          granted_redline_globs: [],
        },
      ],
    });

    const card = wecom.buildTemplateCardPayload(parked.ticket);
    expect(card.msgtype).toBe("template_card");

    // Mismatched CorpID encryption attempt -> 403 UNAUTHORIZED_ACTOR!
    const rogueWeCom = new WeComCardAdapter({
      corpId: "ww_rogue_other_corp",
      callbackToken: "wecom_synthetic_token_123",
      encodingAesKey: SYNTHETIC_WECOM_AES_KEY,
    });
    const rogueEncrypted = rogueWeCom.encryptMessage(
      `<xml><FromUserName><![CDATA[staff_01]]></FromUserName><MsgId>msg-rogue</MsgId><EventKey><![CDATA[foundry:v1:tkt-wecom-1:approve-ux:${sha}]]></EventKey></xml>`,
    );
    const rogueSig = rogueWeCom.computeMsgSignature(ts, "nonceRogue", rogueEncrypted);
    const rogueResp = await httpsRequest(
      "POST",
      `/api/v1/webhooks/wecom-card?msg_signature=${encodeURIComponent(rogueSig)}&timestamp=${ts}&nonce=nonceRogue`,
      `<xml><Encrypt><![CDATA[${rogueEncrypted}]]></Encrypt></xml>`,
    );
    expect(rogueResp.status).toBe(403);

    // Valid CorpID encrypted callback -> 200 & resumes task to REVIEWING!
    const innerXml = `<xml><FromUserName><![CDATA[principal_eng]]></FromUserName><MsgId>msg-1001</MsgId><EventKey><![CDATA[foundry:v1:tkt-wecom-1:approve-ux:${sha}]]></EventKey></xml>`;
    const validEncrypted = wecom.encryptMessage(innerXml);
    const validSig = wecom.computeMsgSignature(ts, "nonceValid", validEncrypted);
    const okResp = await httpsRequest(
      "POST",
      `/api/v1/webhooks/wecom-card?msg_signature=${encodeURIComponent(validSig)}&timestamp=${ts}&nonce=nonceValid`,
      `<xml><Encrypt><![CDATA[${validEncrypted}]]></Encrypt></xml>`,
    );
    expect(okResp.status).toBe(200);
    expect(store.getTask("task-wecom-1")?.state).toBe("REVIEWING");
  });

  it("verifies SlackInteractiveAdapter, FeishuCardAdapter, Swiss-Industrial /dashboard HTML, and Prometheus /metrics", async () => {
    const slackSecret = "slack-signing-secret-synthetic-32bytes";
    const feishuKey = "feishu-encrypt-key-synthetic-32bytes";

    const slackAdapter = new SlackInteractiveAdapter({
      signingSecret: slackSecret,
      clock,
    });
    const feishuAdapter = new FeishuCardAdapter({
      encryptKey: feishuKey,
      verificationToken: "feishu-verify-tok",
      clock,
    });

    const gateway = new DecisionGatewayService({
      stateStore: store,
      hmacSecret: SYNTHETIC_HMAC_SECRET,
      clock,
      adapters: [slackAdapter, feishuAdapter],
    });

    server = new DecisionWebhookServer({
      gateway,
      host: "127.0.0.1",
      port: 0,
      slotTelemetryProvider: () => ({
        light: { capacity: 4, inUse: 2, queued: 1 },
        heavy: { capacity: 1, inUse: 1, queued: 0 },
      }),
    });
    const baseUrl = await server.start();

    // 1. Park two tasks (one resolved via Slack form-encoded block_actions, one via Feishu card callback).
    const shaSlack = "1234abcd".repeat(5);
    const { fencingToken: tokSlack } = seedImplementingTask("task-slack-1", shaSlack);
    await gateway.parkTask({
      ticketId: "tkt-slack-1",
      taskId: "task-slack-1",
      fencingToken: tokSlack,
      reason: "UX_CHANGE",
      tldr: "Confirm Slack Block Kit interactive decision.",
      baseHeadSha: shaSlack,
      notifyChannels: ["slack-webhook"],
      options: [
        {
          id: "ship-it",
          label: "Ship It",
          description: "Proceed to REVIEWING.",
          effect: "RESUME",
          resume_state: "REVIEWING",
          granted_redline_globs: [],
        },
      ],
    });

    // Check Prometheus `/metrics` and `/dashboard` while 1 ticket is OPEN!
    const metricsRes = await fetch(`${baseUrl}/metrics`);
    expect(metricsRes.status).toBe(200);
    const metricsBody = await metricsRes.text();
    expect(metricsBody).toContain('foundry_tasks_by_state{state="AWAITING_HUMAN"} 1');
    expect(metricsBody).toContain('foundry_slots_in_use{tier="light"} 2');
    expect(metricsBody).toContain('foundry_slots_in_use{tier="heavy"} 1');
    expect(metricsBody).toContain("foundry_open_decision_tickets 1");
    expect(metricsBody).toContain("foundry_audit_chain_valid 1");

    const dashRes = await fetch(`${baseUrl}/dashboard`);
    expect(dashRes.status).toBe(200);
    const dashHtml = await dashRes.text();
    expect(dashHtml).toContain("--foundry-obsidian: #0B0C0E");
    expect(dashHtml).toContain("--foundry-ember: #FF5A1F");
    expect(dashHtml).toContain("--foundry-tempered-teal: #14B8A6");
    expect(dashHtml).toContain("tkt-slack-1");

    // Slack form-encoded `block_actions` callback with valid `v0=` HMAC signature -> 200!
    const tsSec = String(Math.floor(clock.nowMs() / 1000));
    const slackFormBody = Buffer.from(
      new URLSearchParams({
        payload: JSON.stringify({
          type: "block_actions",
          trigger_id: "1337.9988.slack",
          user: { id: "U01STAFF", username: "staff_reviewer" },
          actions: [{ value: `foundry:v1:tkt-slack-1:ship-it:${shaSlack}` }],
        }),
      }).toString(),
      "utf8",
    );
    const slackSig = slackAdapter.computeSlackSignature(tsSec, slackFormBody);

    const slackBadRes = await fetch(`${baseUrl}/api/v1/webhooks/slack-webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": tsSec,
        "x-slack-signature": "v0=" + "0".repeat(64),
      },
      body: slackFormBody,
    });
    expect(slackBadRes.status).toBe(401);

    const slackOkRes = await fetch(`${baseUrl}/api/v1/webhooks/slack-webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": tsSec,
        "x-slack-signature": slackSig,
      },
      body: slackFormBody,
    });
    expect(slackOkRes.status).toBe(200);
    expect(store.getTask("task-slack-1")?.state).toBe("REVIEWING");

    // 2. Feishu URL challenge + signed interactive card action callback -> 200!
    const challengeRes = await fetch(`${baseUrl}/api/v1/webhooks/feishu-card`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "url_verification",
        token: "feishu-verify-tok",
        challenge: "feishu-echo-ok",
      }),
    });
    expect(challengeRes.status).toBe(200);
    expect(await challengeRes.json()).toEqual({ challenge: "feishu-echo-ok" });

    const shaFeishu = "abcd5678".repeat(5);
    const { fencingToken: tokFeishu } = seedImplementingTask("task-feishu-1", shaFeishu);
    await gateway.parkTask({
      ticketId: "tkt-feishu-1",
      taskId: "task-feishu-1",
      fencingToken: tokFeishu,
      reason: "SPEC_CONFLICT",
      tldr: "Confirm Feishu interactive card approval.",
      baseHeadSha: shaFeishu,
      notifyChannels: ["feishu-card"],
      options: [
        {
          id: "proceed",
          label: "Proceed",
          description: "Resume implementation.",
          effect: "RESUME",
          resume_state: "IMPLEMENTING",
          granted_redline_globs: [],
        },
      ],
    });

    const feishuRaw = Buffer.from(
      JSON.stringify({
        header: { event_id: "ev-feishu-001" },
        event: {
          operator: { open_id: "ou_principal_architect" },
          action: {
            value: {
              foundry_action: `foundry:v1:tkt-feishu-1:proceed:${shaFeishu}`,
            },
          },
        },
      }),
      "utf8",
    );
    const larkNonce = "lark-nonce-77";
    const larkSig = feishuAdapter.computeLarkSignature(tsSec, larkNonce, feishuRaw);

    const feishuOkRes = await fetch(`${baseUrl}/api/v1/webhooks/feishu-card`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lark-request-timestamp": tsSec,
        "x-lark-request-nonce": larkNonce,
        "x-lark-signature": larkSig,
      },
      body: feishuRaw,
    });
    expect(feishuOkRes.status).toBe(200);
    expect(store.getTask("task-feishu-1")?.state).toBe("IMPLEMENTING");

    // 3. Dashboard interactive signed option token (`GET /api/v1/dashboard/state` + `POST /api/v1/dashboard/decide`)!
    const shaDash = "feedface".repeat(5);
    const { fencingToken: tokDash } = seedImplementingTask("task-dash-ui-1", shaDash);
    await gateway.parkTask({
      ticketId: "tkt-dash-ui-1",
      taskId: "task-dash-ui-1",
      fencingToken: tokDash,
      reason: "HARM_REDLINE",
      tldr: "Confirm interactive browser dashboard redline unlock.",
      baseHeadSha: shaDash,
      options: [
        {
          id: "unlock-redline",
          label: "Unlock Touched Redline",
          description: "Grant one-time redline permission.",
          effect: "APPROVE_REDLINE",
          resume_state: "ANVIL_GATING",
          granted_redline_globs: [".github/workflows/**"],
        },
      ],
    });

    // Public `/api/v1/status` must NEVER expose `actionToken`.
    const publicStatus = (await (await fetch(`${baseUrl}/api/v1/status`)).json()) as {
      openTickets: Array<{ id: string; options: Array<{ actionToken?: string }> }>;
    };
    const pubTkt = publicStatus.openTickets.find((t) => t.id === "tkt-dash-ui-1")!;
    expect(pubTkt.options[0]?.actionToken).toBeUndefined();

    // Console `/api/v1/dashboard/state` provides time-bounded pre-signed per-option `actionToken`.
    const dashState = (await (await fetch(`${baseUrl}/api/v1/dashboard/state`)).json()) as {
      openTickets: Array<{
        id: string;
        baseHeadSha: string;
        options: Array<{ id: string; actionToken?: string; timestampSec?: number }>;
      }>;
    };
    const dashTkt = dashState.openTickets.find((t) => t.id === "tkt-dash-ui-1")!;
    const optView = dashTkt.options[0]!;
    expect(typeof optView.actionToken).toBe("string");

    // Forged `action_token` must fail closed with HTTP 401!
    const badDashDecide = await fetch(`${baseUrl}/api/v1/dashboard/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket_id: dashTkt.id,
        selected_option_id: optView.id,
        reviewed_head_sha: dashTkt.baseHeadSha,
        timestamp_sec: optView.timestampSec,
        action_token: "f".repeat(64),
      }),
    });
    expect(badDashDecide.status).toBe(401);

    // Valid pre-signed `action_token` resolves the ticket and unlocks redline globs!
    const okDashDecide = await fetch(`${baseUrl}/api/v1/dashboard/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket_id: dashTkt.id,
        selected_option_id: optView.id,
        reviewed_head_sha: dashTkt.baseHeadSha,
        timestamp_sec: optView.timestampSec,
        action_token: optView.actionToken,
        guidance_note: "Approved via interactive console",
      }),
    });
    expect(okDashDecide.status).toBe(200);
    expect(store.getTask("task-dash-ui-1")?.state).toBe("ANVIL_GATING");
    expect(store.getGrantedRedlineGlobs("task-dash-ui-1")).toEqual([".github/workflows/**"]);
  });
});
