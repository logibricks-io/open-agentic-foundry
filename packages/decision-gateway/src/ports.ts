import type { DecisionChannel, DecisionTicket } from "@foundry/contracts";

export interface InboundWebhookRequest {
  method: "GET" | "POST";
  path: string;
  query: URLSearchParams;
  headers: Readonly<Record<string, string | undefined>>;
  rawBody: Buffer;
}

export interface InboundWebhookChallengeResponse {
  kind: "challenge";
  statusCode: number;
  contentType: string;
  body: string;
}

export interface InboundWebhookIgnoredResponse {
  kind: "ignored";
  reason: string;
}

export interface InboundWebhookDecisionPayload {
  kind: "decision";
  ticketId: string;
  selectedOptionId: string;
  actorId: string;
  deliveryId: string;
  reviewedHeadSha: string;
  guidanceNote?: string;
}

export type ParsedWebhookOutcome =
  | InboundWebhookChallengeResponse
  | InboundWebhookIgnoredResponse
  | InboundWebhookDecisionPayload;

export interface OutboundNotificationResult {
  channel: DecisionChannel;
  delivered: boolean;
  externalRef?: string;
  errorMessage?: string;
}

export interface DecisionChannelAdapter {
  readonly channel: DecisionChannel;
  notifyTicket?(ticket: DecisionTicket): Promise<OutboundNotificationResult>;
  verifyAndParseWebhook(req: InboundWebhookRequest): Promise<ParsedWebhookOutcome>;
}
