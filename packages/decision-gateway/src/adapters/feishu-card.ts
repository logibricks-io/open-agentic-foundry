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

export interface FeishuCardAdapterOptions {
  encryptKey: string;
  verificationToken?: string;
  clock?: Clock;
  maxSkewSec?: number;
  sendCardFn?: (cardPayload: Record<string, unknown>) => Promise<{ code: number; msg: string }>;
}

/**
 * Feishu / Lark Interactive Card Callback Adapter (`feishu-card`).
 * Verifies `X-Lark-Signature` (`SHA-256(timestamp + nonce + encryptKey + rawBody)`)
 * and `X-Lark-Request-Timestamp` replay window before parsing card action callbacks.
 */
export class FeishuCardAdapter implements DecisionChannelAdapter {
  public readonly channel = "feishu-card" as const;
  private readonly encryptKey: string;
  private readonly verificationToken?: string;
  private readonly clock: Clock;
  private readonly maxSkewSec: number;
  private readonly sendCardFn?: FeishuCardAdapterOptions["sendCardFn"];

  public constructor(options: FeishuCardAdapterOptions) {
    const key = options.encryptKey.trim();
    if (Buffer.byteLength(key, "utf8") < 12) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "FEISHU_ENCRYPT_KEY must be at least 12 bytes",
      );
    }
    this.encryptKey = key;
    this.verificationToken = options.verificationToken?.trim() || undefined;
    this.clock = options.clock ?? new SystemClock();
    this.maxSkewSec = options.maxSkewSec ?? 300;
    this.sendCardFn = options.sendCardFn;
  }

  public computeLarkSignature(timestamp: string, nonce: string, rawBody: Buffer): string {
    return crypto
      .createHash("sha256")
      .update(timestamp, "utf8")
      .update(nonce, "utf8")
      .update(this.encryptKey, "utf8")
      .update(rawBody)
      .digest("hex");
  }

  public buildInteractiveCardPayload(ticket: DecisionTicket): Record<string, unknown> {
    return {
      msg_type: "interactive",
      card: {
        header: {
          title: {
            tag: "plain_text",
            content: `Foundry Decision: ${ticket.id} (${ticket.reason})`,
          },
          template: "orange",
        },
        elements: [
          {
            tag: "markdown",
            content: `${ticket.tldr}\n**Task**: \`${ticket.task_id}\` · **SHA**: \`${ticket.base_head_sha.slice(0, 12)}\``,
          },
          {
            tag: "action",
            actions: ticket.options.map((opt) => ({
              tag: "button",
              text: { tag: "plain_text", content: opt.label },
              type: opt.effect === "ABORT_TASK" ? "danger" : "primary",
              value: {
                foundry_action: `foundry:v1:${ticket.id}:${opt.id}:${ticket.base_head_sha}`,
              },
            })),
          },
        ],
      },
    };
  }

  public async notifyTicket(ticket: DecisionTicket): Promise<OutboundNotificationResult> {
    if (!this.sendCardFn) {
      return {
        channel: this.channel,
        delivered: false,
        errorMessage: "Feishu outbound sendCardFn not configured",
      };
    }
    const resp = await this.sendCardFn(this.buildInteractiveCardPayload(ticket));
    if (resp.code !== 0) {
      return {
        channel: this.channel,
        delivered: false,
        errorMessage: `Feishu API error ${String(resp.code)}: ${resp.msg}`,
      };
    }
    return {
      channel: this.channel,
      delivered: true,
      externalRef: `feishu:${ticket.id}`,
    };
  }

  public async verifyAndParseWebhook(req: InboundWebhookRequest): Promise<ParsedWebhookOutcome> {
    if (req.method !== "POST") {
      throw new FailClosedError("SCHEMA_INVALID", "Feishu card adapter requires HTTP POST");
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(req.rawBody.toString("utf8")) as Record<string, unknown>;
    } catch (err) {
      throw new FailClosedError("PARSE_FAILURE", "Malformed JSON in Feishu webhook body", {
        cause: err,
      });
    }

    // Feishu URL verification handshake (`url_verification`) verifies `token` when configured.
    if (payload.type === "url_verification" && typeof payload.challenge === "string") {
      if (this.verificationToken && payload.token !== this.verificationToken) {
        throw new FailClosedError(
          "SIGNATURE_INVALID",
          "Feishu url_verification token mismatch",
        );
      }
      return {
        kind: "challenge",
        statusCode: 200,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({ challenge: payload.challenge }),
      };
    }

    const timestamp = req.headers["x-lark-request-timestamp"]?.trim() ?? "";
    const nonce = req.headers["x-lark-request-nonce"]?.trim() ?? "";
    const signature = req.headers["x-lark-signature"]?.trim() ?? "";

    if (!timestamp || !nonce || !signature) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "Missing X-Lark-Request-Timestamp, X-Lark-Request-Nonce, or X-Lark-Signature header",
      );
    }

    const tsNum = Number(timestamp);
    if (!Number.isInteger(tsNum) || tsNum <= 0) {
      throw new FailClosedError("SIGNATURE_INVALID", "Invalid X-Lark-Request-Timestamp");
    }

    const nowSec = Math.floor(this.clock.nowMs() / 1000);
    if (Math.abs(nowSec - tsNum) > this.maxSkewSec) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        `Feishu request timestamp ${String(tsNum)} is outside ±${String(this.maxSkewSec)}s replay window`,
      );
    }

    const expectedSig = this.computeLarkSignature(timestamp, nonce, req.rawBody);
    if (!timingSafeHexEqual(expectedSig, signature)) {
      throw new FailClosedError("SIGNATURE_INVALID", "Feishu X-Lark-Signature mismatch");
    }

    const headerObj = (payload.header ?? {}) as Record<string, unknown>;
    const eventObj = (payload.event ?? payload) as Record<string, unknown>;
    const actionObj = (eventObj.action ?? {}) as Record<string, unknown>;
    const rawVal = actionObj.value;

    let actionKey = "";
    if (typeof rawVal === "string") {
      actionKey = rawVal;
    } else if (typeof rawVal === "object" && rawVal !== null && "foundry_action" in rawVal) {
      const fa = (rawVal as { foundry_action?: unknown }).foundry_action;
      if (typeof fa === "string") {
        actionKey = fa;
      }
    }

    if (!actionKey.startsWith("foundry:v1:")) {
      return { kind: "ignored", reason: "non-foundry Feishu card callback" };
    }

    const parts = actionKey.split(":");
    const ticketId = parts[2] ?? "";
    const selectedOptionId = parts[3] ?? "";
    const reviewedHeadSha = parts[4] ?? "";

    const operatorObj = (eventObj.operator ?? {}) as Record<string, unknown>;
    const openId =
      typeof operatorObj.open_id === "string" && operatorObj.open_id.length > 0
        ? operatorObj.open_id
        : typeof eventObj.open_id === "string"
          ? eventObj.open_id
          : "";

    if (!ticketId || !selectedOptionId || !reviewedHeadSha || !openId) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        "Incomplete Feishu foundry_action payload or missing operator open_id",
      );
    }

    const eventId =
      typeof headerObj.event_id === "string" && headerObj.event_id.length > 0
        ? headerObj.event_id
        : `${timestamp}:${nonce}:${ticketId}`;

    return {
      kind: "decision",
      ticketId,
      selectedOptionId,
      actorId: `feishu:${openId}`,
      deliveryId: `feishu:${eventId}`,
      reviewedHeadSha,
    };
  }
}
