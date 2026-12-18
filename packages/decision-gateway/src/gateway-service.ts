import crypto from "node:crypto";
import {
  type Clock,
  type DecisionChannel,
  DecisionChannelSchema,
  type DecisionEvidenceLink,
  type DecisionOption,
  type DecisionReason,
  type DecisionResolution,
  type DecisionTicket,
  DecisionTicketSchema,
  FailClosedError,
  type ResourceKey,
  SystemClock,
  type Task,
} from "@foundry/contracts";
import type { FoundryStateStore } from "@foundry/state-store";
import { DecisionHmacSigner, sha256Hex } from "./crypto.js";
import type {
  DecisionChannelAdapter,
  InboundWebhookChallengeResponse,
  InboundWebhookIgnoredResponse,
  InboundWebhookRequest,
  OutboundNotificationResult,
} from "./ports.js";

export interface DecisionGatewayServiceOptions {
  stateStore: FoundryStateStore;
  hmacSecret: string;
  clock?: Clock;
  defaultTtlHours?: number;
  adapters?: readonly DecisionChannelAdapter[];
}

export interface ParkTaskGatewayInput {
  ticketId?: string;
  taskId: string;
  fencingToken: number;
  reason: DecisionReason;
  tldr: string;
  baseHeadSha: string;
  options: DecisionOption[];
  evidenceLinks?: DecisionEvidenceLink[];
  notifyChannels?: DecisionChannel[];
  ttlHours?: number;
  releaseResourceKeys?: ResourceKey[];
  onSlotsReleased?: () => void;
  actorId?: string;
}

export interface ParkTaskGatewayResult {
  task: Task;
  ticket: DecisionTicket;
  notifications: OutboundNotificationResult[];
}

export interface DirectSignedResolveInput {
  ticketId: string;
  selectedOptionId: string;
  actorId: string;
  reviewedHeadSha: string;
  deliveryId: string;
  timestampSec: number;
  signatureHeader: string | undefined;
  guidanceNote?: string;
  rawBody: Buffer;
}

export type ChannelWebhookDispatchResult =
  | InboundWebhookChallengeResponse
  | InboundWebhookIgnoredResponse
  | {
      kind: "resolved";
      resolution: DecisionResolution;
      ticket: DecisionTicket;
      task: Task;
    };

export class DecisionGatewayService {
  public readonly stateStore: FoundryStateStore;
  public readonly signer: DecisionHmacSigner;
  public readonly clock: Clock;
  private readonly defaultTtlHours: number;
  private readonly adapters = new Map<DecisionChannel, DecisionChannelAdapter>();

  public constructor(options: DecisionGatewayServiceOptions) {
    this.stateStore = options.stateStore;
    this.signer = new DecisionHmacSigner(options.hmacSecret);
    this.clock = options.clock ?? new SystemClock();
    this.defaultTtlHours = options.defaultTtlHours ?? 72;

    for (const adapter of options.adapters ?? []) {
      this.registerAdapter(adapter);
    }
  }

  public registerAdapter(adapter: DecisionChannelAdapter): void {
    this.adapters.set(adapter.channel, adapter);
  }

  public getAdapter(channel: DecisionChannel): DecisionChannelAdapter | undefined {
    return this.adapters.get(channel);
  }

  public async parkTask(input: ParkTaskGatewayInput): Promise<ParkTaskGatewayResult> {
    const existingTask = this.stateStore.getTask(input.taskId);
    if (!existingTask) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        `Cannot park unknown task "${input.taskId}"`,
      );
    }

    const ticketId = input.ticketId ?? `tkt-${crypto.randomUUID()}`;
    const ttlHours = input.ttlHours ?? this.defaultTtlHours;
    const createdAtMs = this.clock.nowMs();
    const createdAt = new Date(createdAtMs).toISOString();
    const expiresAt = new Date(createdAtMs + ttlHours * 3_600_000).toISOString();
    const notifyChannels: DecisionChannel[] =
      input.notifyChannels && input.notifyChannels.length > 0
        ? input.notifyChannels
        : ["local-api"];

    const hmacSignature = this.signer.signTicket({
      id: ticketId,
      taskId: existingTask.id,
      projectId: existingTask.project_id,
      reason: input.reason,
      baseHeadSha: input.baseHeadSha,
      createdAt,
      expiresAt,
    });

    const ticket = DecisionTicketSchema.parse({
      id: ticketId,
      task_id: existingTask.id,
      project_id: existingTask.project_id,
      reason: input.reason,
      status: "OPEN",
      tldr: input.tldr,
      base_head_sha: input.baseHeadSha,
      parked_from_state: existingTask.state,
      evidence_links: input.evidenceLinks ?? [],
      options: input.options,
      notify_channels: notifyChannels,
      hmac_signature: hmacSignature,
      created_at: createdAt,
      expires_at: expiresAt,
      resolved_at: null,
    });

    const parked = this.stateStore.parkTaskForDecision({
      taskId: input.taskId,
      fencingToken: input.fencingToken,
      ticket,
      releaseResourceKeys: input.releaseResourceKeys,
      actorId: input.actorId,
    });

    // Release in-process Light/Heavy compute slot handles immediately before outbound notifications!
    input.onSlotsReleased?.();

    const notifications: OutboundNotificationResult[] = [];
    for (const channel of ticket.notify_channels) {
      const adapter = this.adapters.get(channel);
      if (!adapter || !adapter.notifyTicket) {
        notifications.push({
          channel,
          delivered: false,
          errorMessage: `No outbound notifier registered for channel "${channel}"`,
        });
        continue;
      }
      try {
        notifications.push(await adapter.notifyTicket(parked.ticket));
      } catch (err) {
        notifications.push({
          channel,
          delivered: false,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      task: parked.task,
      ticket: parked.ticket,
      notifications,
    };
  }

  public resolveDirectSigned(input: DirectSignedResolveInput): {
    resolution: DecisionResolution;
    ticket: DecisionTicket;
    task: Task;
  } {
    this.signer.verifyDirectResolveRequest({
      ticketId: input.ticketId,
      selectedOptionId: input.selectedOptionId,
      actorId: input.actorId,
      reviewedHeadSha: input.reviewedHeadSha,
      deliveryId: input.deliveryId,
      timestampSec: input.timestampSec,
      signatureHeader: input.signatureHeader,
      clock: this.clock,
    });

    const storedTicket = this.stateStore.getDecisionTicket(input.ticketId);
    if (!storedTicket) {
      throw new FailClosedError(
        "TICKET_NOT_OPEN",
        `DecisionTicket "${input.ticketId}" does not exist`,
      );
    }
    this.signer.verifyTicket(storedTicket);

    return this.stateStore.resolveDecisionTicket({
      resolutionId: `res-${crypto.randomUUID()}`,
      ticketId: input.ticketId,
      selectedOptionId: input.selectedOptionId,
      actorId: input.actorId,
      channel: "local-api",
      deliveryId: input.deliveryId,
      reviewedHeadSha: input.reviewedHeadSha,
      guidanceNote: input.guidanceNote,
      rawPayloadSha256: sha256Hex(input.rawBody),
    });
  }

  public resolveFromDashboardUi(input: {
    ticketId: string;
    selectedOptionId: string;
    reviewedHeadSha: string;
    timestampSec: number;
    actionToken: string | undefined;
    actorId?: string;
    guidanceNote?: string;
    rawBody: Buffer;
  }): {
    resolution: DecisionResolution;
    ticket: DecisionTicket;
    task: Task;
  } {
    this.signer.verifyDashboardOptionToken({
      ticketId: input.ticketId,
      selectedOptionId: input.selectedOptionId,
      reviewedHeadSha: input.reviewedHeadSha,
      timestampSec: input.timestampSec,
      token: input.actionToken,
      clock: this.clock,
    });

    const storedTicket = this.stateStore.getDecisionTicket(input.ticketId);
    if (!storedTicket) {
      throw new FailClosedError(
        "TICKET_NOT_OPEN",
        `DecisionTicket "${input.ticketId}" does not exist`,
      );
    }
    this.signer.verifyTicket(storedTicket);

    return this.stateStore.resolveDecisionTicket({
      resolutionId: `res-${crypto.randomUUID()}`,
      ticketId: input.ticketId,
      selectedOptionId: input.selectedOptionId,
      actorId: input.actorId?.trim() || "dashboard-operator@example.com",
      channel: "local-api",
      deliveryId: `dashboard-ui:${input.ticketId}:${input.selectedOptionId}:${String(input.timestampSec)}`,
      reviewedHeadSha: input.reviewedHeadSha,
      guidanceNote: input.guidanceNote,
      rawPayloadSha256: sha256Hex(input.rawBody),
    });
  }

  public async handleChannelWebhook(
    channelRaw: string,
    req: InboundWebhookRequest,
  ): Promise<ChannelWebhookDispatchResult> {
    const channelParsed = DecisionChannelSchema.safeParse(channelRaw);
    if (!channelParsed.success) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        `Unsupported webhook channel "${channelRaw}"`,
      );
    }

    const adapter = this.adapters.get(channelParsed.data);
    if (!adapter) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        `Webhook channel "${channelParsed.data}" is not enabled on this host`,
      );
    }

    const outcome = await adapter.verifyAndParseWebhook(req);
    if (outcome.kind === "challenge" || outcome.kind === "ignored") {
      return outcome;
    }

    const storedTicket = this.stateStore.getDecisionTicket(outcome.ticketId);
    if (!storedTicket) {
      throw new FailClosedError(
        "TICKET_NOT_OPEN",
        `DecisionTicket "${outcome.ticketId}" does not exist`,
      );
    }
    this.signer.verifyTicket(storedTicket);

    const resolved = this.stateStore.resolveDecisionTicket({
      resolutionId: `res-${crypto.randomUUID()}`,
      ticketId: outcome.ticketId,
      selectedOptionId: outcome.selectedOptionId,
      actorId: outcome.actorId,
      channel: adapter.channel,
      deliveryId: outcome.deliveryId,
      reviewedHeadSha: outcome.reviewedHeadSha,
      guidanceNote: outcome.guidanceNote,
      rawPayloadSha256: sha256Hex(req.rawBody),
    });

    return {
      kind: "resolved",
      ...resolved,
    };
  }
}
