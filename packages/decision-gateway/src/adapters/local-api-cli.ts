import crypto from "node:crypto";
import {
  type Clock,
  type DecisionResolution,
  type DecisionTicket,
  FailClosedError,
  SystemClock,
  type Task,
} from "@foundry/contracts";
import { DecisionHmacSigner } from "../crypto.js";
import type {
  DecisionChannelAdapter,
  InboundWebhookRequest,
  OutboundNotificationResult,
  ParsedWebhookOutcome,
} from "../ports.js";

export interface LocalApiCliAdapterOptions {
  hmacSecret: string;
  clock?: Clock;
  onTicketEmitted?: (ticket: DecisionTicket, cliHint: string) => void | Promise<void>;
}

export class LocalApiCliAdapter implements DecisionChannelAdapter {
  public readonly channel = "local-api" as const;
  private readonly signer: DecisionHmacSigner;
  private readonly clock: Clock;
  private readonly onTicketEmitted?: (ticket: DecisionTicket, cliHint: string) => void | Promise<void>;

  public constructor(options: LocalApiCliAdapterOptions) {
    this.signer = new DecisionHmacSigner(options.hmacSecret);
    this.clock = options.clock ?? new SystemClock();
    this.onTicketEmitted = options.onTicketEmitted;
  }

  public formatCliResolutionHint(ticket: DecisionTicket): string {
    const firstOpt = ticket.options[0]?.id ?? "<option-id>";
    return `foundry decide ${ticket.id} --option ${firstOpt} --sha ${ticket.base_head_sha}`;
  }

  public async notifyTicket(ticket: DecisionTicket): Promise<OutboundNotificationResult> {
    const hint = this.formatCliResolutionHint(ticket);
    await this.onTicketEmitted?.(ticket, hint);
    return {
      channel: this.channel,
      delivered: true,
      externalRef: `cli:${ticket.id}`,
    };
  }

  public async verifyAndParseWebhook(req: InboundWebhookRequest): Promise<ParsedWebhookOutcome> {
    if (req.method !== "POST") {
      throw new FailClosedError("SCHEMA_INVALID", "LocalApiCliAdapter requires HTTP POST");
    }

    let body: unknown;
    try {
      body = JSON.parse(req.rawBody.toString("utf8"));
    } catch (err) {
      throw new FailClosedError("PARSE_FAILURE", "Malformed JSON body in local-api webhook", {
        cause: err,
      });
    }

    if (typeof body !== "object" || body === null) {
      throw new FailClosedError("SCHEMA_INVALID", "Expected JSON object payload");
    }

    const record = body as Record<string, unknown>;
    const ticketId = typeof record.ticket_id === "string" ? record.ticket_id : "";
    const selectedOptionId =
      typeof record.selected_option_id === "string" ? record.selected_option_id : "";
    const actorId = typeof record.actor_id === "string" ? record.actor_id : "";
    const reviewedHeadSha =
      typeof record.reviewed_head_sha === "string" ? record.reviewed_head_sha : "";
    const guidanceNote =
      typeof record.guidance_note === "string" ? record.guidance_note : undefined;

    const deliveryId = req.headers["x-foundry-delivery-id"] ?? "";
    const timestampRaw = req.headers["x-foundry-timestamp"] ?? "";
    const signatureHeader = req.headers["x-foundry-signature"];
    const timestampSec = Number(timestampRaw);

    if (!ticketId || !selectedOptionId || !actorId || !reviewedHeadSha || !deliveryId) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        "Missing required fields (ticket_id, selected_option_id, actor_id, reviewed_head_sha, or x-foundry-delivery-id)",
      );
    }

    this.signer.verifyDirectResolveRequest({
      ticketId,
      selectedOptionId,
      actorId,
      reviewedHeadSha,
      deliveryId,
      timestampSec,
      signatureHeader,
      clock: this.clock,
    });

    return {
      kind: "decision",
      ticketId,
      selectedOptionId,
      actorId,
      deliveryId,
      reviewedHeadSha,
      ...(guidanceNote !== undefined ? { guidanceNote } : {}),
    };
  }
}

export interface LocalDecisionCliClientOptions {
  baseUrl: string;
  hmacSecret: string;
  clock?: Clock;
  fetchImpl?: typeof fetch;
}

export class LocalDecisionCliClient {
  private readonly baseUrl: string;
  private readonly signer: DecisionHmacSigner;
  private readonly clock: Clock;
  private readonly fetchImpl: typeof fetch;

  public constructor(options: LocalDecisionCliClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.signer = new DecisionHmacSigner(options.hmacSecret);
    this.clock = options.clock ?? new SystemClock();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  public async resolveTicket(input: {
    ticketId: string;
    selectedOptionId: string;
    actorId: string;
    reviewedHeadSha: string;
    guidanceNote?: string;
    deliveryId?: string;
  }): Promise<{
    resolution: DecisionResolution;
    ticket: DecisionTicket;
    task: Task;
  }> {
    const deliveryId = input.deliveryId ?? `cli-${crypto.randomUUID()}`;
    const timestampSec = Math.floor(this.clock.nowMs() / 1000);
    const sig = this.signer.signDirectResolveRequest({
      ticketId: input.ticketId,
      selectedOptionId: input.selectedOptionId,
      actorId: input.actorId,
      reviewedHeadSha: input.reviewedHeadSha,
      deliveryId,
      timestampSec,
    });

    const payload = JSON.stringify({
      selected_option_id: input.selectedOptionId,
      actor_id: input.actorId,
      reviewed_head_sha: input.reviewedHeadSha,
      ...(input.guidanceNote !== undefined ? { guidance_note: input.guidanceNote } : {}),
    });

    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/decisions/${encodeURIComponent(input.ticketId)}/resolve`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-foundry-delivery-id": deliveryId,
          "x-foundry-timestamp": String(timestampSec),
          "x-foundry-signature": `sha256=${sig}`,
        },
        body: payload,
      },
    );

    const text = await res.text();
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch (err) {
      throw new FailClosedError(
        "PARSE_FAILURE",
        `Unexpected non-JSON response (HTTP ${String(res.status)}) from decision server`,
        { cause: err },
      );
    }

    if (!res.ok) {
      const code =
        typeof parsed.code === "string"
          ? (parsed.code as FailClosedError["code"])
          : "SUBSYSTEM_INVARIANT_VIOLATION";
      const message =
        typeof parsed.error === "string" ? parsed.error : `HTTP ${String(res.status)}`;
      throw new FailClosedError(code, message);
    }

    return parsed as unknown as {
      resolution: DecisionResolution;
      ticket: DecisionTicket;
      task: Task;
    };
  }
}
