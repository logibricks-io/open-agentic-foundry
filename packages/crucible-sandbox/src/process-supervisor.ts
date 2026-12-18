import { spawn } from "node:child_process";
import { FailClosedError } from "@foundry/contracts";

export interface ReapProcessGroupOptions {
  graceMs?: number;
  pollIntervalMs?: number;
  maxSigkillWaitMs?: number;
  immediateSigkill?: boolean;
}

export interface ReapProcessGroupResult {
  pgid: number;
  alreadyExited: boolean;
  escalatedToSigkill: boolean;
}

export interface RunInProcessGroupOptions {
  command: string;
  args?: readonly string[];
  cwd: string;
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  graceMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  onSpawn?: (info: { pid: number; pgid: number }) => void;
}

export interface ProcessGroupRunResult {
  pid: number;
  pgid: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

/**
 * Atomically terminates an entire POSIX process group (`-pgid`), escalating
 * from `SIGTERM` to `SIGKILL` and polling until `ESRCH` confirms zero surviving descendants.
 */
export async function reapProcessGroupById(
  pgid: number,
  options: ReapProcessGroupOptions = {},
): Promise<ReapProcessGroupResult> {
  if (!Number.isInteger(pgid) || pgid <= 1) {
    throw new FailClosedError(
      "SUBSYSTEM_INVARIANT_VIOLATION",
      `Refusing to signal invalid or system PGID ${String(pgid)}`,
    );
  }

  const graceMs = options.graceMs ?? 200;
  const pollIntervalMs = options.pollIntervalMs ?? 15;
  const maxSigkillWaitMs = options.maxSigkillWaitMs ?? 2_000;

  if (!isProcessGroupAlive(pgid)) {
    return { pgid, alreadyExited: true, escalatedToSigkill: false };
  }

  let escalated = false;

  if (!options.immediateSigkill && graceMs > 0) {
    try {
      process.kill(-pgid, "SIGTERM");
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ESRCH") {
        return { pgid, alreadyExited: false, escalatedToSigkill: false };
      }
      throw err;
    }

    const termDeadline = Date.now() + graceMs;
    while (Date.now() < termDeadline) {
      if (!isProcessGroupAlive(pgid)) {
        return { pgid, alreadyExited: false, escalatedToSigkill: false };
      }
      await sleepMs(pollIntervalMs);
    }
  }

  if (isProcessGroupAlive(pgid)) {
    escalated = true;
    try {
      process.kill(-pgid, "SIGKILL");
    } catch (err) {
      if (!(err && typeof err === "object" && "code" in err && err.code === "ESRCH")) {
        throw err;
      }
    }

    const killDeadline = Date.now() + maxSigkillWaitMs;
    while (Date.now() < killDeadline && isProcessGroupAlive(pgid)) {
      await sleepMs(pollIntervalMs);
    }
  }

  return { pgid, alreadyExited: false, escalatedToSigkill: escalated };
}

export class ProcessGroupSupervisor {
  private readonly activePgids = new Set<number>();

  public getActiveProcessGroups(): number[] {
    return [...this.activePgids].sort((a, b) => a - b);
  }

  public async run(options: RunInProcessGroupOptions): Promise<ProcessGroupRunResult> {
    const startMs = Date.now();
    const maxOutputBytes = options.maxOutputBytes ?? 4 * 1024 * 1024;
    const graceMs = options.graceMs ?? 200;

    if (options.signal?.aborted) {
      return {
        pid: -1,
        pgid: -1,
        exitCode: null,
        signal: "SIGKILL",
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: true,
        durationMs: 0,
      };
    }

    return new Promise<ProcessGroupRunResult>((resolve, reject) => {
      const child = spawn(options.command, options.args ?? [], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let spawnSettled = false;
      let timedOut = false;
      let aborted = false;
      let reapPromise: Promise<ReapProcessGroupResult> | null = null;
      let timeoutHandle: NodeJS.Timeout | undefined;

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutLen < maxOutputBytes) {
          const slice = chunk.subarray(0, maxOutputBytes - stdoutLen);
          stdoutChunks.push(slice);
          stdoutLen += slice.length;
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrLen < maxOutputBytes) {
          const slice = chunk.subarray(0, maxOutputBytes - stderrLen);
          stderrChunks.push(slice);
          stderrLen += slice.length;
        }
      });

      const pid = child.pid;
      if (pid === undefined || pid <= 1) {
        child.once("error", (err) => {
          if (!spawnSettled) {
            spawnSettled = true;
            reject(err);
          }
        });
        return;
      }

      const pgid = pid;
      this.activePgids.add(pgid);
      options.onSpawn?.({ pid, pgid });

      const triggerReap = (reason: "timeout" | "abort"): void => {
        if (reason === "timeout") {
          timedOut = true;
        } else {
          aborted = true;
        }
        if (!reapPromise) {
          reapPromise = reapProcessGroupById(pgid, { graceMs });
        }
      };

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          triggerReap("timeout");
        }, options.timeoutMs);
      }

      const onAbort = (): void => {
        triggerReap("abort");
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      child.once("error", (err) => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        options.signal?.removeEventListener("abort", onAbort);
        this.activePgids.delete(pgid);
        if (!spawnSettled) {
          spawnSettled = true;
          reject(err);
        }
      });

      child.once("close", (exitCode, exitSignal) => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        options.signal?.removeEventListener("abort", onAbort);

        // Ensure no background grandchild survived in the dedicated process group even on normal parent exit!
        const finalize = async (): Promise<void> => {
          try {
            if (reapPromise) {
              await reapPromise;
            } else if (isProcessGroupAlive(pgid)) {
              await reapProcessGroupById(pgid, { graceMs: 50, immediateSigkill: true });
            }
          } finally {
            this.activePgids.delete(pgid);
          }

          if (!spawnSettled) {
            spawnSettled = true;
            resolve({
              pid,
              pgid,
              exitCode,
              signal: exitSignal,
              stdout: Buffer.concat(stdoutChunks).toString("utf8"),
              stderr: Buffer.concat(stderrChunks).toString("utf8"),
              timedOut,
              aborted,
              durationMs: Date.now() - startMs,
            });
          }
        };

        void finalize();
      });
    });
  }

  public async reapAll(graceMs = 100): Promise<ReapProcessGroupResult[]> {
    const pgids = this.getActiveProcessGroups();
    const results: ReapProcessGroupResult[] = [];
    for (const pgid of pgids) {
      results.push(await reapProcessGroupById(pgid, { graceMs }));
      this.activePgids.delete(pgid);
    }
    return results;
  }
}
