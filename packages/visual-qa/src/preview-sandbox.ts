import { spawn } from "node:child_process";
import net from "node:net";
import { FailClosedError, type UiPreviewConfigSchema } from "@foundry/contracts";
import {
  isProcessGroupAlive,
  ProcessGroupSupervisor,
  reapProcessGroupById,
} from "@foundry/crucible-sandbox";
import type { z } from "zod";

type UiPreviewConfig = z.infer<typeof UiPreviewConfigSchema>;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function allocateEphemeralLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const { port } = addr;
        srv.close((err) => {
          if (err) reject(err);
          else resolve(port);
        });
      } else {
        srv.close(() => reject(new Error("Unable to allocate ephemeral port")));
      }
    });
  });
}

function tokenizePreviewCommand(rawCmd: string, port: number): { command: string; args: string[] } {
  if (/[;&|`$\r\n]/.test(rawCmd)) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      `Unsafe shell metacharacters in ui_preview command "${rawCmd}"`,
    );
  }
  const expanded = rawCmd.replace(/\{\{port\}\}/g, String(port)).trim();
  const parts = expanded.split(/\s+/).filter((p) => p.length > 0);
  const command = parts[0];
  if (!command) {
    throw new FailClosedError("SCHEMA_INVALID", "ui_preview command cannot be empty");
  }
  return { command, args: parts.slice(1) };
}

export interface RunningPreviewSession {
  readonly baseUrl: string;
  readonly port: number;
  readonly pgid: number;
  stop(): Promise<void>;
}

/**
 * Stage 1 Privilege-Isolated Preview Sandbox:
 * Runs synthetic `seed_cmd`, launches `start_cmd` on an ephemeral `127.0.0.1` port inside
 * a stripped `sandboxEnv` and dedicated `-PGID`, and waits for `healthcheck_path` HTTP 200.
 */
export class IsolatedPreviewServerRunner {
  private readonly supervisor: ProcessGroupSupervisor;

  public constructor(supervisor = new ProcessGroupSupervisor()) {
    this.supervisor = supervisor;
  }

  public async start(input: {
    worktreePath: string;
    previewConfig: UiPreviewConfig;
    sandboxEnv: Readonly<Record<string, string>>;
    startupTimeoutMs?: number;
  }): Promise<RunningPreviewSession> {
    if (!input.previewConfig.enabled || !input.previewConfig.start_cmd) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        "ui_preview.enabled and ui_preview.start_cmd are required to start preview sandbox",
      );
    }

    const port = await allocateEphemeralLoopbackPort();

    if (input.previewConfig.seed_cmd) {
      const seedArgv = tokenizePreviewCommand(input.previewConfig.seed_cmd, port);
      const seedRes = await this.supervisor.run({
        command: seedArgv.command,
        args: seedArgv.args,
        cwd: input.worktreePath,
        env: input.sandboxEnv,
        timeoutMs: 30_000,
      });
      if (seedRes.timedOut || seedRes.exitCode !== 0) {
        throw new FailClosedError(
          "SUBSYSTEM_INVARIANT_VIOLATION",
          `ui_preview.seed_cmd failed (exit=${String(seedRes.exitCode)}): ${seedRes.stderr || seedRes.stdout}`,
        );
      }
    }

    const startArgv = tokenizePreviewCommand(input.previewConfig.start_cmd, port);
    const child = spawn(startArgv.command, startArgv.args, {
      cwd: input.worktreePath,
      env: {
        ...input.sandboxEnv,
        PORT: String(port),
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stderrChunks: Buffer[] = [];
    child.stderr?.on("data", (c: Buffer) => stderrChunks.push(c));

    const pgid = child.pid;
    if (!pgid || pgid <= 1) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        "Failed to spawn preview server process group",
      );
    }

    const baseUrl = `http://127.0.0.1:${String(port)}`;
    const healthUrl = `${baseUrl}${input.previewConfig.healthcheck_path}`;
    const deadline = Date.now() + (input.startupTimeoutMs ?? 10_000);
    let healthy = false;

    try {
      while (Date.now() < deadline) {
        if (!isProcessGroupAlive(pgid)) {
          break;
        }
        try {
          const resp = await fetch(healthUrl);
          if (resp.ok) {
            healthy = true;
            break;
          }
        } catch {
          // Server still binding socket.
        }
        await sleepMs(40);
      }

      if (!healthy) {
        const errText = Buffer.concat(stderrChunks).toString("utf8").trim();
        throw new FailClosedError(
          "SUBSYSTEM_INVARIANT_VIOLATION",
          `Preview server failed healthcheck "${healthUrl}": ${errText || "timeout"}`,
        );
      }
    } catch (err) {
      await reapProcessGroupById(pgid, { graceMs: 80 });
      throw err;
    }

    let stopped = false;
    return {
      baseUrl,
      port,
      pgid,
      stop: async (): Promise<void> => {
        if (stopped) return;
        stopped = true;
        await reapProcessGroupById(pgid, { graceMs: 100 });
      },
    };
  }
}
