import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { type Clock, SystemClock } from "@foundry/contracts";

/**
 * Normalizes compiler/test failure output so volatile timestamps, temp directories,
 * PIDs, durations, and hex pointers do not disguise identical recurring errors.
 */
export function computeErrorSignatureHash(rawError: string): string {
  const trimmed = rawError.trim();
  if (trimmed.length === 0) {
    return "";
  }

  const normalized = trimmed
    .replace(/\r\n/g, "\n")
    // Strip ISO timestamps & durations (`123ms`, `1.42s`)
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<TS>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, "<DUR>")
    // Strip ephemeral testenv / tmp paths
    .replace(/\/(?:var\/folders|tmp|private\/tmp)\/[^\s:'")]+/g, "<TMP>")
    // Strip memory addresses & PIDs
    .replace(/\b0x[0-9a-f]{6,16}\b/gi, "<ADDR>")
    .replace(/\bpid[=:\s]+\d+\b/gi, "pid=<PID>")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 25)
    .join("\n");

  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

/**
 * Computes a deterministic SHA-256 fingerprint of the Crucible worktree's current state
 * (`HEAD` SHA + `git status --porcelain` + unstaged/staged diff digest) to measure structural progress.
 */
export function computeWorkspaceProgressDigest(worktreePath: string): string {
  if (!fs.existsSync(worktreePath)) {
    return "missing";
  }

  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const diff = execFileSync("git", ["diff", "HEAD"], {
      cwd: worktreePath,
      encoding: "buffer",
      stdio: ["ignore", "pipe", "ignore"],
    });

    return crypto
      .createHash("sha256")
      .update(head, "utf8")
      .update("\0", "utf8")
      .update(status, "utf8")
      .update("\0", "utf8")
      .update(diff)
      .digest("hex");
  } catch {
    // Non-git directory fallback: hash top-level filenames and sizes.
    const entries = fs
      .readdirSync(worktreePath, { withFileTypes: true })
      .map((e) => {
        if (!e.isFile()) return `${e.name}:dir`;
        const st = fs.statSync(`${worktreePath}/${e.name}`);
        return `${e.name}:${String(st.size)}:${String(st.mtimeMs)}`;
      })
      .sort()
      .join("|");
    return crypto.createHash("sha256").update(entries, "utf8").digest("hex");
  }
}

export interface WatchdogOptions {
  maxIdenticalErrorTurns?: number;
  defaultMaxHeartbeatSilenceMs?: number;
  clock?: Clock;
}

export interface WatchdogTurnObservation {
  beforeWorkspaceDigest: string;
  afterWorkspaceDigest: string;
  errorOutput?: string;
}

export interface WatchdogTurnEvaluation {
  madeWorkspaceProgress: boolean;
  errorSignatureHash: string | null;
  consecutiveIdenticalErrors: number;
  spinLoopTripped: boolean;
}

/**
 * 3D Stall & Spin-Loop Watchdog:
 * 1. Stream Heartbeat timeout enforcement (supervised per turn process stream)
 * 2. Workspace Progress delta (`beforeWorkspaceDigest !== afterWorkspaceDigest`)
 * 3. Error Signature Hash (`3` consecutive identical error hashes with zero workspace progress trips spin-loop)
 */
export class ThreeDimensionalWatchdog {
  public readonly maxIdenticalErrorTurns: number;
  public readonly defaultMaxHeartbeatSilenceMs: number;
  public readonly clock: Clock;

  private lastErrorHash: string | null = null;
  private identicalErrorStreak = 0;

  public constructor(options: WatchdogOptions = {}) {
    this.maxIdenticalErrorTurns = options.maxIdenticalErrorTurns ?? 3;
    this.defaultMaxHeartbeatSilenceMs = options.defaultMaxHeartbeatSilenceMs ?? 120_000;
    this.clock = options.clock ?? new SystemClock();
  }

  public reset(): void {
    this.lastErrorHash = null;
    this.identicalErrorStreak = 0;
  }

  public evaluateTurn(obs: WatchdogTurnObservation): WatchdogTurnEvaluation {
    const madeWorkspaceProgress = obs.beforeWorkspaceDigest !== obs.afterWorkspaceDigest;
    const rawErr = (obs.errorOutput ?? "").trim();

    if (rawErr.length === 0) {
      if (madeWorkspaceProgress) {
        this.reset();
      }
      return {
        madeWorkspaceProgress,
        errorSignatureHash: null,
        consecutiveIdenticalErrors: this.identicalErrorStreak,
        spinLoopTripped: false,
      };
    }

    const hash = computeErrorSignatureHash(rawErr);
    if (!madeWorkspaceProgress && hash === this.lastErrorHash) {
      this.identicalErrorStreak += 1;
    } else if (!madeWorkspaceProgress) {
      this.lastErrorHash = hash;
      this.identicalErrorStreak = 1;
    } else {
      // Structural progress occurred, but error appeared: start fresh streak of 1 for this signature.
      this.lastErrorHash = hash;
      this.identicalErrorStreak = 1;
    }

    const spinLoopTripped =
      !madeWorkspaceProgress && this.identicalErrorStreak >= this.maxIdenticalErrorTurns;

    return {
      madeWorkspaceProgress,
      errorSignatureHash: hash,
      consecutiveIdenticalErrors: this.identicalErrorStreak,
      spinLoopTripped,
    };
  }
}
