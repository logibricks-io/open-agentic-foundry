import crypto from "node:crypto";
import {
  type Clock,
  type DecisionReason,
  type DecisionTicket,
  FailClosedError,
} from "@foundry/contracts";

const FORBIDDEN_PLACEHOLDER_SECRETS = new Set([
  "replace-with-32-byte-random-hex",
  "changeme",
  "secret",
  "test",
]);

export function sha256Hex(input: Buffer | string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function timingSafeHexEqual(expectedHex: string, actualHex: string): boolean {
  if (
    expectedHex.length === 0 ||
    expectedHex.length !== actualHex.length ||
    expectedHex.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(expectedHex) ||
    !/^[0-9a-f]+$/i.test(actualHex)
  ) {
    return false;
  }
  const a = Buffer.from(expectedHex.toLowerCase(), "hex");
  const b = Buffer.from(actualHex.toLowerCase(), "hex");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export function stripSha256Prefix(headerValue: string): string {
  const trimmed = headerValue.trim();
  return trimmed.toLowerCase().startsWith("sha256=") ? trimmed.slice("sha256=".length) : trimmed;
}

export interface SignTicketPayload {
  id: string;
  taskId: string;
  projectId: string;
  reason: DecisionReason;
  baseHeadSha: string;
  createdAt: string;
  expiresAt: string;
}

export interface DirectResolveSignatureInput {
  ticketId: string;
  selectedOptionId: string;
  actorId: string;
  reviewedHeadSha: string;
  deliveryId: string;
  timestampSec: number;
}

export class DecisionHmacSigner {
  private readonly secretBytes: Buffer;

  public constructor(hmacSecret: string) {
    const trimmed = hmacSecret.trim();
    if (
      Buffer.byteLength(trimmed, "utf8") < 16 ||
      FORBIDDEN_PLACEHOLDER_SECRETS.has(trimmed.toLowerCase())
    ) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "FOUNDRY_DECISION_HMAC_SECRET must be at least 16 non-placeholder bytes",
      );
    }
    this.secretBytes = Buffer.from(trimmed, "utf8");
  }

  private hmacHex(canonical: string): string {
    return crypto.createHmac("sha256", this.secretBytes).update(canonical, "utf8").digest("hex");
  }

  public signTicket(payload: SignTicketPayload): string {
    const canonical = [
      "foundry-ticket:v1",
      payload.id,
      payload.taskId,
      payload.projectId,
      payload.reason,
      payload.baseHeadSha.toLowerCase(),
      payload.createdAt,
      payload.expiresAt,
    ].join(":");
    return this.hmacHex(canonical);
  }

  public verifyTicket(ticket: DecisionTicket): void {
    const expected = this.signTicket({
      id: ticket.id,
      taskId: ticket.task_id,
      projectId: ticket.project_id,
      reason: ticket.reason,
      baseHeadSha: ticket.base_head_sha,
      createdAt: ticket.created_at,
      expiresAt: ticket.expires_at,
    });

    if (!timingSafeHexEqual(expected, ticket.hmac_signature)) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        `Stored DecisionTicket "${ticket.id}" failed HMAC-SHA256 integrity verification`,
      );
    }
  }

  public signDirectResolveRequest(input: DirectResolveSignatureInput): string {
    const canonical = [
      "foundry-resolve:v1",
      String(Math.trunc(input.timestampSec)),
      input.deliveryId,
      input.ticketId,
      input.selectedOptionId,
      input.actorId,
      input.reviewedHeadSha.toLowerCase(),
    ].join(":");
    return this.hmacHex(canonical);
  }

  public verifyDirectResolveRequest(
    input: DirectResolveSignatureInput & {
      signatureHeader: string | undefined;
      clock: Clock;
      maxSkewSec?: number;
    },
  ): void {
    if (!input.signatureHeader) {
      throw new FailClosedError("SIGNATURE_INVALID", "Missing X-Foundry-Signature header");
    }
    if (!Number.isInteger(input.timestampSec) || input.timestampSec <= 0) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        `Invalid X-Foundry-Timestamp "${String(input.timestampSec)}"`,
      );
    }

    const maxSkewSec = input.maxSkewSec ?? 300;
    const nowSec = Math.floor(input.clock.nowMs() / 1000);
    if (Math.abs(nowSec - input.timestampSec) > maxSkewSec) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        `X-Foundry-Timestamp ${String(input.timestampSec)} is outside ±${String(maxSkewSec)}s replay window (now=${String(nowSec)})`,
      );
    }

    const expected = this.signDirectResolveRequest(input);
    const actual = stripSha256Prefix(input.signatureHeader);
    if (!timingSafeHexEqual(expected, actual)) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        `Invalid HMAC-SHA256 signature for ticket "${input.ticketId}"`,
      );
    }
  }

  public signReadStatusRequest(ticketId: string, timestampSec: number): string {
    return this.hmacHex(`foundry-status:v1:${String(Math.trunc(timestampSec))}:${ticketId}`);
  }

  public signDashboardOptionToken(input: {
    ticketId: string;
    selectedOptionId: string;
    reviewedHeadSha: string;
    timestampSec: number;
  }): string {
    const canonical = [
      "foundry-dashboard-decide:v1",
      String(Math.trunc(input.timestampSec)),
      input.ticketId,
      input.selectedOptionId,
      input.reviewedHeadSha.toLowerCase(),
    ].join(":");
    return this.hmacHex(canonical);
  }

  public verifyDashboardOptionToken(input: {
    ticketId: string;
    selectedOptionId: string;
    reviewedHeadSha: string;
    timestampSec: number;
    token: string | undefined;
    clock: Clock;
    maxSkewSec?: number;
  }): void {
    if (!input.token) {
      throw new FailClosedError("SIGNATURE_INVALID", "Missing dashboard action HMAC token");
    }
    if (!Number.isInteger(input.timestampSec) || input.timestampSec <= 0) {
      throw new FailClosedError("SIGNATURE_INVALID", "Invalid dashboard action timestamp");
    }
    const maxSkewSec = input.maxSkewSec ?? 900;
    const nowSec = Math.floor(input.clock.nowMs() / 1000);
    if (Math.abs(nowSec - input.timestampSec) > maxSkewSec) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "Dashboard action token expired; refresh /dashboard and retry",
      );
    }
    const expected = this.signDashboardOptionToken(input);
    if (!timingSafeHexEqual(expected, stripSha256Prefix(input.token))) {
      throw new FailClosedError("SIGNATURE_INVALID", "Invalid dashboard action HMAC-SHA256");
    }
  }

  public verifyReadStatusRequest(input: {
    ticketId: string;
    timestampSec: number;
    signatureHeader: string | undefined;
    clock: Clock;
    maxSkewSec?: number;
  }): void {
    if (!input.signatureHeader) {
      throw new FailClosedError("SIGNATURE_INVALID", "Missing X-Foundry-Signature header");
    }
    if (!Number.isInteger(input.timestampSec) || input.timestampSec <= 0) {
      throw new FailClosedError("SIGNATURE_INVALID", "Invalid X-Foundry-Timestamp header");
    }
    const maxSkewSec = input.maxSkewSec ?? 300;
    const nowSec = Math.floor(input.clock.nowMs() / 1000);
    if (Math.abs(nowSec - input.timestampSec) > maxSkewSec) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "Status request timestamp outside allowed window",
      );
    }
    const expected = this.signReadStatusRequest(input.ticketId, input.timestampSec);
    if (!timingSafeHexEqual(expected, stripSha256Prefix(input.signatureHeader))) {
      throw new FailClosedError("SIGNATURE_INVALID", "Invalid status request HMAC-SHA256");
    }
  }

  public signWorkbenchSessionToken(timestampSec: number): string {
    return this.hmacHex(`foundry-workbench:v1:${String(Math.trunc(timestampSec))}`);
  }

  public verifyWorkbenchSessionToken(input: {
    timestampSec: number;
    token: string | undefined;
    clock: Clock;
    maxSkewSec?: number;
  }): void {
    if (!input.token) {
      throw new FailClosedError("SIGNATURE_INVALID", "Missing workbench session HMAC token");
    }
    if (!Number.isInteger(input.timestampSec) || input.timestampSec <= 0) {
      throw new FailClosedError("SIGNATURE_INVALID", "Invalid workbench action timestamp");
    }
    const maxSkewSec = input.maxSkewSec ?? 900;
    const nowSec = Math.floor(input.clock.nowMs() / 1000);
    if (Math.abs(nowSec - input.timestampSec) > maxSkewSec) {
      throw new FailClosedError(
        "SIGNATURE_INVALID",
        "Workbench session token expired; refresh /dashboard and retry",
      );
    }
    const expected = this.signWorkbenchSessionToken(input.timestampSec);
    if (!timingSafeHexEqual(expected, stripSha256Prefix(input.token))) {
      throw new FailClosedError("SIGNATURE_INVALID", "Invalid workbench session HMAC-SHA256");
    }
  }
}
