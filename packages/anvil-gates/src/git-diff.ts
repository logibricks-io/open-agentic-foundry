import { execFileSync } from "node:child_process";
import { FailClosedError } from "@foundry/contracts";
import { normalizePosixRelativePath } from "./glob.js";

export type DiffChangeStatus = "A" | "M" | "D" | "R" | "C" | "T";

export interface ChangedFileEntry {
  status: DiffChangeStatus;
  path: string;
  previousPath?: string;
}

export function runGitInWorktree(worktreePath: string, args: readonly string[]): string {
  try {
    return execFileSync("git", args, {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      },
    });
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err && Buffer.isBuffer(err.stderr)
        ? err.stderr.toString("utf8").trim()
        : err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string"
          ? err.stderr.trim()
          : String(err);
    throw new FailClosedError(
      "SUBSYSTEM_INVARIANT_VIOLATION",
      `git ${args.join(" ")} failed in worktree "${worktreePath}": ${stderr}`,
      { cause: err },
    );
  }
}

export function resolveMergeBase(
  worktreePath: string,
  baseRefOrSha: string,
  headRefOrSha = "HEAD",
): string {
  return runGitInWorktree(worktreePath, ["merge-base", baseRefOrSha, headRefOrSha]).trim();
}

export function listChangedFilesSinceBase(
  worktreePath: string,
  mergeBaseSha: string,
  headRefOrSha = "HEAD",
): ChangedFileEntry[] {
  const raw = runGitInWorktree(worktreePath, [
    "diff",
    "--name-status",
    "-z",
    `${mergeBaseSha}..${headRefOrSha}`,
  ]);

  const tokens = raw.split("\0").filter((t) => t.length > 0);
  const entries: ChangedFileEntry[] = [];

  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i]!;
    const code = statusToken[0] as DiffChangeStatus;
    if (code === "R" || code === "C") {
      const oldPath = normalizePosixRelativePath(tokens[i + 1] ?? "");
      const newPath = normalizePosixRelativePath(tokens[i + 2] ?? "");
      entries.push({ status: code, path: newPath, previousPath: oldPath });
      i += 3;
    } else {
      const filePath = normalizePosixRelativePath(tokens[i + 1] ?? "");
      entries.push({ status: code, path: filePath });
      i += 2;
    }
  }

  return entries;
}
