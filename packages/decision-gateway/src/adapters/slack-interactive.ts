import crypto from "node:crypto";
import {
  type Clock,
  type DecisionTicket,
  FailClosedError,
  SystemClock,
} from "@foundry/contracts";
import { timingSafeHexEqual } from "../crypto.js";
import type {
  DecisionChannelAdapter,
  InboundWebhookRequest,
  OutboundNotificationResult,
  ParsedWebhookOutcome,
} from "../ports.js";

export interface SlackInteractiveAdapterOptions {
  signingSecret: string;
  clock?: Clock;
  maxSkewSec?: number;
  postWebhookFn?: (payload: Record<string, unknown>) => Promise<{ ok: boolean; ts?: string }>;
}

/**
 * Slack Interactive Block Kit Webhook Adapter (`slack-webhook`).
 * Verifies `X-Slack-Signature` (`v0=<hmac_sha256("v0:" + ts + ":" + rawBody)>`)
 * and `X-Slack-Request-Timestamp` replay window before parsing form-encoded or JSON payloads.
 */
export class SlackInteractiveAdapter implements DecisionChannelAdapter {
  public readonly channel = "slack-webhook" as const;
  private readonly signingSecretBytes: Buffer;
  private readonly clock: Clock;
  private readonly maxSkewSec: number;
  private readonly postWebhookFn?: SlackInteractiveAdapterOptions["postWebhookFn"];

  public constructor(options: SlackInteractiveAdapterOptions) {
    const trimmed = options.signingSecret.trim();
    if (Buffer.byteLength(trimmed, "utf8") < 12) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "SLACK_SIGNING_SECRET must be at least 12 bytes",
      );
    }
    this.signingSecretBytes = Buffer.from(trimmed, "utf8");
    this.clock = options.clock ?? new SystemClock();
    this.maxSkewSec = options.maxSkewSec ?? 300;
    this.postWebhookFn = options.postWebhookFn;
  }

  public computeSlackSignature(timestampSec: number | string, rawBody: Buffer): string {
    const baseString = `v0:${String(timestampSec)}:${rawBody.toString("utf8")}`;
    const hex = crypto
      .createHmac("sha256", this.signingSecretBytes)
      .update(baseString, "utf8")
      .digest("hex");
    return `v0=${hex}`;
  }

  public buildBlockKitPayload(ticket: DecisionTicket): Record<string, unknown> {
    return {
      text: `Foundry Decision Required: ${ticket.id} (${ticket.reason})`,
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Foundry Decision Required — \`${ticket.id}\` (\`${ticket.reason}\`)*\n${ticket.tldr}\n• *Task*: \`${ticket.task_id}\`\n• *Commit SHA*: \`${ticket.base_head_sha}\``,
          },
        },
        {
          type: "actions",
          block_id: `foundry_decision_${ticket.id}`,
          elements: ticket.options.map((opt) => ({
            type: "button",
            text: { type: "plain_text", text: opt.label },
            style: opt.effect === "ABORT_TASK" ? "danger" : "primary",
            action_id: `foundry_opt_${opt.id}`,
            value: `foundry:v1:${ticket.id}:${opt.id}:${ticket.base_head_sha}`,
          })),
        },
      ],
    };
  }

  public async notifyTicket(ticket: DecisionTicket): Promise<OutboundNotificationResult> {
    if (!this.postWebhookFn) {
      return {
        channel: this.channel,
        delivered: false,
        errorMessage: "Slack outbound postWebhookFn not configured",
      };
    }
    const resp = await this.postWebhookFn(this.buildBlockKitPayload(ticket));
    return {
      channel: this.channel,
      delivered: resp.ok,
      externalRef: resp.ts ?? `slack:${ticket.id}`,
    };
  }

  public async verifyAndParseWebhook(req: InboundWebhookRequest): Promise<ParsedWebhookOutcome> {
    if (req.method !== "POST") {
      throw new FailClosedError("SCHEMA_INVALID", "Slack webhook adapter requires HTTP POST");
    }

    const sigHeader = req.headers["x-slack-signature"]?.trim() ?? "";
    const tsHeader = req.headers["x-slack-request-timestamp"]?.trim() ?? "";

    if (!sigHeader.startsWith("v0=") || !tsHeader) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "Missing X-Slack-Signature (v0=...) or X-Slack-Request-Timestamp header",
      );
    }

    const tsNum = Number(tsHeader);
    if (!Number.isInteger(tsNum) || tsNum <= 0) {
      throw new FailClosedError("SIGNATURE_INVALID", "Invalid X-Slack-Request-Timestamp");
    }

    const nowSec = Math.floor(this.clock.nowMs() / 1000);
    if (Math.abs(nowSec - tsNum) > this.maxSkewSec) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        `Slack request timestamp ${String(tsNum)} is outside ±${String(this.maxSkewSec)}s replay window`,
      );
    }

    const expectedHex = this.computeSlackSignature(tsHeader, req.rawBody).slice("v0=".length);
    const actualHex = sigHeader.slice("v0=".length);
    if (!timingSafeHexEqual(expectedHex, actualHex)) {
      throw new FailClosedError("SIGNATURE_INVALID", "Slack HMAC-SHA256 signature mismatch");
    }

    const contentType = (req.headers["content-type"] ?? "").toLowerCase();
    const rawStr = req.rawBody.toString("utf8");
    let payloadJsonStr = rawStr;

    if (contentType.includes("application/x-www-form-urlencoded") || rawStr.startsWith("payload=")) {
      const form = new URLSearchParams(rawStr);
      const encoded = form.get("payload");
      if (!encoded) {
        throw new FailClosedError("PARSE_FAILURE", "Missing form-encoded `payload` field in Slack callback");
      }
      payloadJsonStr = encoded;
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(payloadJsonStr) as Record<string, unknown>;
    } catch (err) {
      throw new FailClosedError("PARSE_FAILURE", "Malformed JSON in Slack interactive payload", {
        cause: err,
      });
    }

    if (payload.type === "url_verification" && typeof payload.challenge === "string") {
      return {
        kind: "challenge",
        statusCode: 200,
        contentType: "text/plain; charset=utf-8",
        body: payload.challenge,
      };
    }

    if (payload.type !== "block_actions") {
      return { kind: "ignored", reason: `unsupported Slack payload type "${String(payload.type)}"` };
    }

    const actions = Array.isArray(payload.actions) ? payload.actions : [];
    const firstAction = (actions[0] ?? {}) as Record<string, unknown>;
    const actionValue = typeof firstAction.value === "string" ? firstAction.value : "";

    if (!actionValue.startsWith("foundry:v1:")) {
      return { kind: "ignored", reason: "non-foundry Slack block action" };
    }

    const parts = actionValue.split(":");
    const ticketId = parts[2] ?? "";
    const selectedOptionId = parts[3] ?? "";
    const reviewedHeadSha = parts[4] ?? "";

    const userObj = (payload.user ?? {}) as Record<string, unknown>;
    const userId =
      typeof userObj.username === "string" && userObj.username.length > 0
        ? userObj.username
        : typeof userObj.id === "string"
          ? userObj.id
          : "";

    if (!ticketId || !selectedOptionId || !reviewedHeadSha || !userId) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        "Incomplete Slack interactive action value or missing user identity",
      );
    }

    const triggerId =
      typeof payload.trigger_id === "string" && payload.trigger_id.length > 0
        ? payload.trigger_id
        : `${tsHeader}:${ticketId}:${selectedOptionId}`;

    return {
      kind: "decision",
      ticketId,
      selectedOptionId,
      actorId: `slack:${userId}`,
      deliveryId: `slack:${triggerId}`,
      reviewedHeadSha,
    };
  }
}
