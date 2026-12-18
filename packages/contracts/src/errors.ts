export type FailClosedCode =
  | "UNKNOWN_READ_FAILURE"
  | "PARSE_FAILURE"
  | "SCHEMA_INVALID"
  | "SIGNATURE_INVALID"
  | "STALE_FENCING_TOKEN"
  | "LEASE_CONFLICT"
  | "INVALID_STATE_TRANSITION"
  | "STALE_HEAD_SHA"
  | "REPLAY_DETECTED"
  | "TICKET_EXPIRED"
  | "TICKET_NOT_OPEN"
  | "INVALID_DECISION_OPTION"
  | "UNAUTHORIZED_ACTOR"
  | "FORBIDDEN_WORKTREE_PATH"
  | "UNKNOWN_STATE_STORE_FAILURE"
  | "SUBSYSTEM_INVARIANT_VIOLATION";

/**
 * Canonical fail-closed error enforcing the Alloy rule:
 * "Failed read, parse, or signature check means UNKNOWN (fail closed), never EMPTY."
 */
export class FailClosedError extends Error {
  public readonly code: FailClosedCode;
  public readonly details: Readonly<Record<string, unknown>>;

  public constructor(
    code: FailClosedCode,
    message: string,
    options?: {
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(`[${code}] ${message}`, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "FailClosedError";
    this.code = code;
    this.details = Object.freeze({ ...(options?.details ?? {}) });
  }
}
