import { spawn } from "node:child_process";
import {
  type AgentDriverId,
  DEFAULT_DRIVER_MODEL_FAMILY,
  type ModelFamily,
} from "@foundry/contracts";
import { isProcessGroupAlive, reapProcessGroupById } from "@foundry/crucible-sandbox";
import {
  type AgentDriver,
  type AgentStreamEvent,
  type AgentTurnRequest,
  type AgentTurnResult,
  classifyDriverFailure,
} from "./ports.js";

export interface HeadlessCliDriverSpec {
  driverId: AgentDriverId;
  binary: string;
  modelFamily?: ModelFamily;
  buildArgs: (prompt: string, request: AgentTurnRequest) => string[];
  parseJsonStreamLine?: (parsed: Record<string, unknown>) => AgentStreamEvent | null;
}

function defaultParseJsonLine(parsed: Record<string, unknown>): AgentStreamEvent {
  const now = Date.now();
  const typeField = typeof parsed.type === "string" ? parsed.type : "";
  const roleField = typeof parsed.role === "string" ? parsed.role : "";

  if (
    typeField === "thinking" ||
    typeField === "system" ||
    typeField === "user" ||
    roleField === "meta"
  ) {
    return { timestampMs: now, kind: "status", content: JSON.stringify(parsed) };
  }

  // Codex CLI (`codex exec --json`) JSONL format: `{"type":"item.completed","item":{"type":"agent_message","text":"..."}}`
  if (
    typeField === "item.completed" &&
    typeof parsed.item === "object" &&
    parsed.item !== null
  ) {
    const item = parsed.item as { type?: unknown; text?: unknown };
    if (item.type === "agent_message" && typeof item.text === "string") {
      return { timestampMs: now, kind: "text", content: item.text };
    }
    return { timestampMs: now, kind: "status", content: JSON.stringify(parsed) };
  }

  if (typeof parsed.result === "string") {
    return { timestampMs: now, kind: "text", content: parsed.result };
  }
  if (typeof parsed.text === "string") {
    return { timestampMs: now, kind: "text", content: parsed.text };
  }
  if (typeof parsed.content === "string") {
    return {
      timestampMs: now,
      kind: typeField.includes("tool") ? "tool_result" : "text",
      content: parsed.content,
    };
  }
  if (
    typeof parsed.message === "object" &&
    parsed.message !== null &&
    "content" in parsed.message &&
    typeof (parsed.message as { content?: unknown }).content === "string"
  ) {
    return {
      timestampMs: now,
      kind: "text",
      content: (parsed.message as { content: string }).content,
    };
  }
  if (typeField.includes("tool")) {
    return { timestampMs: now, kind: "tool_use", content: JSON.stringify(parsed) };
  }
  return { timestampMs: now, kind: "status", content: JSON.stringify(parsed) };
}

/**
 * Process-group-isolated headless CLI driver with live NDJSON stream parsing
 * and Stream Heartbeat Stall termination (`-PGID` SIGTERM -> SIGKILL).
 */
export class HeadlessCliAgentDriver implements AgentDriver {
  public readonly driverId: AgentDriverId;
  public readonly modelFamily: ModelFamily;
  public readonly binary: string;
  private readonly spec: HeadlessCliDriverSpec;

  public constructor(spec: HeadlessCliDriverSpec) {
    this.driverId = spec.driverId;
    this.binary = spec.binary;
    this.modelFamily = spec.modelFamily ?? DEFAULT_DRIVER_MODEL_FAMILY[spec.driverId];
    this.spec = spec;
  }

  public async executeTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    const startedMs = Date.now();
    const args = this.spec.buildArgs(request.prompt, request);
    const maxDurationMs = request.maxDurationMs ?? 1_800_000;
    const maxHeartbeatSilenceMs = request.maxHeartbeatSilenceMs ?? 120_000;

    return new Promise<AgentTurnResult>((resolve) => {
      const child = spawn(this.binary, args, {
        cwd: request.worktreePath,
        env: request.sandboxEnv ?? process.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let settled = false;
      let lastHeartbeatMs = Date.now();
      let timedOutOnHeartbeat = false;
      let timedOutOnDuration = false;
      let reapPromise: Promise<unknown> | null = null;

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      const extractedTextParts: string[] = [];
      let lineBuffer = "";

      const handleLine = (rawLine: string): void => {
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) return;

        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
          try {
            const parsed = JSON.parse(trimmed) as Record<string, unknown>;
            const ev =
              this.spec.parseJsonStreamLine?.(parsed) ?? defaultParseJsonLine(parsed);
            if (ev.kind === "text") {
              extractedTextParts.push(ev.content);
            }
            request.onStreamEvent?.(ev);
            return;
          } catch {
            // Fall through as raw text line.
          }
        }

        extractedTextParts.push(trimmed);
        request.onStreamEvent?.({
          timestampMs: Date.now(),
          kind: "raw",
          content: trimmed,
        });
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        lastHeartbeatMs = Date.now();
        stdoutChunks.push(chunk);
        lineBuffer += chunk.toString("utf8");
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? "";
        for (const line of lines) {
          handleLine(line);
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        lastHeartbeatMs = Date.now();
        stderrChunks.push(chunk);
      });

      const pid = child.pid;
      const pgid = pid && pid > 1 ? pid : null;

      const triggerReap = (heartbeatStall: boolean): void => {
        if (heartbeatStall) {
          timedOutOnHeartbeat = true;
        } else {
          timedOutOnDuration = true;
        }
        if (pgid !== null && !reapPromise) {
          reapPromise = reapProcessGroupById(pgid, { graceMs: 100 });
        }
      };

      const watchdogInterval = setInterval(() => {
        const now = Date.now();
        if (now - lastHeartbeatMs > maxHeartbeatSilenceMs) {
          triggerReap(true);
        } else if (now - startedMs > maxDurationMs) {
          triggerReap(false);
        }
      }, Math.min(50, Math.max(15, Math.floor(maxHeartbeatSilenceMs / 4))));

      const onAbort = (): void => {
        triggerReap(false);
      };
      request.signal?.addEventListener("abort", onAbort, { once: true });

      child.once("error", (err) => {
        clearInterval(watchdogInterval);
        request.signal?.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        const spawnCode =
          err && typeof err === "object" && "code" in err && typeof err.code === "string"
            ? err.code
            : undefined;
        const errMsg = err.message;
        const category = classifyDriverFailure({
          exitCode: null,
          spawnErrorCode: spawnCode,
          combinedOutput: errMsg,
        });
        resolve({
          driverId: this.driverId,
          modelFamily: this.modelFamily,
          ok: false,
          exitCode: null,
          outputText: "",
          rawStdout: "",
          rawStderr: errMsg,
          failureCategory: category,
          errorOutput: errMsg,
          durationMs: Date.now() - startedMs,
        });
      });

      child.once("close", (exitCode) => {
        clearInterval(watchdogInterval);
        request.signal?.removeEventListener("abort", onAbort);
        if (lineBuffer.trim().length > 0) {
          handleLine(lineBuffer);
          lineBuffer = "";
        }

        const finish = async (): Promise<void> => {
          if (reapPromise) {
            await reapPromise;
          } else if (pgid !== null && isProcessGroupAlive(pgid)) {
            await reapProcessGroupById(pgid, { graceMs: 40, immediateSigkill: true });
          }

          if (settled) return;
          settled = true;

          const rawStdout = Buffer.concat(stdoutChunks).toString("utf8");
          const rawStderr = Buffer.concat(stderrChunks).toString("utf8");
          const combined = `${rawStdout}\n${rawStderr}`.trim();
          const category = classifyDriverFailure({
            exitCode: timedOutOnDuration ? null : exitCode,
            timedOutOnHeartbeat,
            combinedOutput: combined,
          });
          const ok = category === "NONE" && exitCode === 0 && !timedOutOnDuration;

          resolve({
            driverId: this.driverId,
            modelFamily: this.modelFamily,
            ok,
            exitCode,
            outputText: extractedTextParts.join("\n").trim() || rawStdout.trim(),
            rawStdout,
            rawStderr,
            failureCategory: category,
            ...(!ok ? { errorOutput: rawStderr.trim() || combined } : {}),
            durationMs: Date.now() - startedMs,
          });
        };

        void finish();
      });
    });
  }
}

// -----------------------------------------------------------------------------
// Concrete Heterogeneous Host CLI Drivers (24/7 Mac mini Target Matrix)
// -----------------------------------------------------------------------------

export function createClaudeCodeDriver(binary = "claude"): HeadlessCliAgentDriver {
  return new HeadlessCliAgentDriver({
    driverId: "claude-code",
    binary,
    modelFamily: "anthropic",
    buildArgs: (prompt) => ["-p", prompt, "--output-format", "stream-json", "--verbose"],
  });
}

export function createCodexDriver(binary = "codex"): HeadlessCliAgentDriver {
  return new HeadlessCliAgentDriver({
    driverId: "codex",
    binary,
    modelFamily: "openai",
    buildArgs: (prompt, request) =>
      request.role === "reviewer"
        ? ["exec", "--json", "--ephemeral", "-s", "read-only", prompt]
        : [
            "exec",
            "--json",
            "--ephemeral",
            "--dangerously-bypass-approvals-and-sandbox",
            prompt,
          ],
  });
}

export function createAntigravityDriver(binary = "agy"): HeadlessCliAgentDriver {
  return new HeadlessCliAgentDriver({
    driverId: "antigravity",
    binary,
    modelFamily: "google",
    buildArgs: (prompt) => ["run", "--output-format", "json", "--prompt", prompt],
  });
}

export function createCursorDriver(
  binary = "cursor-agent",
  modelFamily: ModelFamily = "ide-hybrid",
): HeadlessCliAgentDriver {
  return new HeadlessCliAgentDriver({
    driverId: "cursor",
    binary,
    modelFamily,
    buildArgs: (prompt) => ["-p", prompt, "--output-format", "stream-json"],
  });
}

export function createZCodeDriver(
  binary = "zcode",
  modelFamily: ModelFamily = "ide-hybrid",
): HeadlessCliAgentDriver {
  return new HeadlessCliAgentDriver({
    driverId: "zcode",
    binary,
    modelFamily,
    buildArgs: (prompt) => ["run", "--json", "-p", prompt],
  });
}

export function createKimiDriver(binary = "kimi"): HeadlessCliAgentDriver {
  return new HeadlessCliAgentDriver({
    driverId: "kimi",
    binary,
    modelFamily: "moonshot",
    buildArgs: (prompt) => ["--output-format", "stream-json", "-p", prompt],
  });
}

export function createGrokDriver(binary = "grok"): HeadlessCliAgentDriver {
  return new HeadlessCliAgentDriver({
    driverId: "grok",
    binary,
    modelFamily: "xai",
    buildArgs: (prompt, request) => [
      "--always-approve",
      "--no-memory",
      "--no-subagents",
      "--disable-web-search",
      ...(request.role === "reviewer" ? ["--max-turns", "8"] : []),
      "--output-format",
      "stream-json",
      "-p",
      prompt,
    ],
    parseJsonStreamLine: (parsed) => {
      const now = Date.now();
      if (parsed.type === "result" && typeof parsed.result === "string") {
        return { timestampMs: now, kind: "text", content: parsed.result };
      }
      return { timestampMs: now, kind: "status", content: JSON.stringify(parsed) };
    },
  });
}

export function createCopilotDriver(binary = "copilot"): HeadlessCliAgentDriver {
  return new HeadlessCliAgentDriver({
    driverId: "copilot",
    binary,
    modelFamily: "openai",
    buildArgs: (prompt) => ["-p", prompt, "--format", "json"],
  });
}

export function createDefaultHostCliDrivers(): Map<AgentDriverId, AgentDriver> {
  const drivers: AgentDriver[] = [
    createClaudeCodeDriver(),
    createCodexDriver(),
    createAntigravityDriver(),
    createCursorDriver(),
    createZCodeDriver(),
    createKimiDriver(),
    createGrokDriver(),
    createCopilotDriver(),
  ];
  return new Map(drivers.map((d) => [d.driverId, d]));
}
