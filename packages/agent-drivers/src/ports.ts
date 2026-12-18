import type { AgentDriverId, ModelFamily } from "@foundry/contracts";

export type PipelineAgentRole =
  | "fast_triage"
  | "implementer"
  | "reviewer"
  | "visual_qa"
  | "retro_auditor";

export type DriverFailureCategory =
  | "NONE"
  | "QUOTA_OR_RATE_LIMIT"
  | "BINARY_UNAVAILABLE"
  | "STREAM_HEARTBEAT_STALL"
  | "SPIN_LOOP_DEADLOCK"
  | "EXECUTION_ERROR";

export interface AgentStreamEvent {
  timestampMs: number;
  kind: "text" | "tool_use" | "tool_result" | "status" | "raw";
  content: string;
}

export interface AgentTurnRequest {
  taskId: string;
  role: PipelineAgentRole;
  turnNumber: number;
  prompt: string;
  worktreePath: string;
  sandboxEnv?: Readonly<Record<string, string>>;
  maxDurationMs?: number;
  maxHeartbeatSilenceMs?: number;
  signal?: AbortSignal;
  onStreamEvent?: (event: AgentStreamEvent) => void;
}

export interface AgentTurnResult {
  driverId: AgentDriverId;
  modelFamily: ModelFamily;
  ok: boolean;
  exitCode: number | null;
  outputText: string;
  rawStdout: string;
  rawStderr: string;
  failureCategory: DriverFailureCategory;
  errorOutput?: string;
  durationMs: number;
}

export interface AgentDriver {
  readonly driverId: AgentDriverId;
  readonly modelFamily: ModelFamily;
  executeTurn(request: AgentTurnRequest): Promise<AgentTurnResult>;
}

const QUOTA_OR_RATE_LIMIT_PATTERNS = [
  /\b429\b.*(?:too many requests|rate[-_ ]?limit|quota)/i,
  /\brate[-_ ]?limit(?:ed|_exceeded)?\b/i,
  /\binsufficient_quota\b/i,
  /\bquota[-_ ]?exceeded\b/i,
  /\busage limit (?:reached|exceeded)\b/i,
  /\bcredit balance is too low\b/i,
  /\bresource_exhausted\b/i,
  /\boverloaded_error\b|\b529\b.*overloaded/i,
] as const;

/**
 * Shared failure classifier applied uniformly across all heterogeneous CLI & HTTP drivers.
 */
export function classifyDriverFailure(input: {
  exitCode: number | null;
  timedOutOnHeartbeat?: boolean;
  spawnErrorCode?: string;
  combinedOutput: string;
}): DriverFailureCategory {
  if (input.spawnErrorCode === "ENOENT") {
    return "BINARY_UNAVAILABLE";
  }
  if (input.timedOutOnHeartbeat) {
    return "STREAM_HEARTBEAT_STALL";
  }
  if (QUOTA_OR_RATE_LIMIT_PATTERNS.some((re) => re.test(input.combinedOutput))) {
    return "QUOTA_OR_RATE_LIMIT";
  }
  if (input.exitCode === 0) {
    return "NONE";
  }
  return "EXECUTION_ERROR";
}
