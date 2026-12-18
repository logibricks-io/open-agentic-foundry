import { FailClosedError } from "./errors.js";

/**
 * Injected clock contract so state machines, lease TTLs, webhook replay windows,
 * and soak timers never read ambient `Date.now()` directly.
 */
export interface Clock {
  nowMs(): number;
  nowIso(): string;
}

export class SystemClock implements Clock {
  public nowMs(): number {
    return Date.now();
  }

  public nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }
}

/**
 * Deterministic test clock pinned to noon UTC (`12:00:00.000Z`) by default
 * to prevent intermittent midnight rollover flakes unless explicitly advancing across `00:00:00Z`.
 */
export class FrozenClock implements Clock {
  public static readonly DEFAULT_NOON_UTC = "2026-06-15T12:00:00.000Z";

  private currentMs: number;

  public constructor(initialIsoOrMs: string | number = FrozenClock.DEFAULT_NOON_UTC) {
    this.currentMs = FrozenClock.parseTimestamp(initialIsoOrMs);
  }

  private static parseTimestamp(value: string | number): number {
    const ms = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(ms)) {
      throw new FailClosedError(
        "PARSE_FAILURE",
        `Invalid clock timestamp "${String(value)}"`,
      );
    }
    return Math.trunc(ms);
  }

  public nowMs(): number {
    return this.currentMs;
  }

  public nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }

  public advanceMs(deltaMs: number): number {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        `FrozenClock.advanceMs requires a non-negative finite millisecond delta, got ${String(deltaMs)}`,
      );
    }
    this.currentMs += Math.trunc(deltaMs);
    return this.currentMs;
  }

  public setIso(isoString: string): number {
    this.currentMs = FrozenClock.parseTimestamp(isoString);
    return this.currentMs;
  }
}
