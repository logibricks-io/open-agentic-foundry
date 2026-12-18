import os from "node:os";
import path from "node:path";
import { FailClosedError } from "@foundry/contracts";

const SAFE_SLUG_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface WorktreePathPolicyOptions {
  worktreeRoot?: string;
  allowTempRootForTesting?: boolean;
}

export interface ResolvedCruciblePaths {
  worktreeRoot: string;
  repoName: string;
  taskSlug: string;
  taskContainerPath: string;
  worktreePath: string;
}

export function expandLeadingHomeTilde(rawPath: string): string {
  if (rawPath === "~") {
    return os.homedir();
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

export function extractRepoNameFromSlug(repoSlug: string): string {
  const parts = repoSlug.split("/").filter((p) => p.length > 0);
  const name = parts[parts.length - 1] ?? "";
  if (!SAFE_SLUG_REGEX.test(name)) {
    throw new FailClosedError(
      "FORBIDDEN_WORKTREE_PATH",
      `Invalid repository name segment "${name}" from slug "${repoSlug}"`,
    );
  }
  return name;
}

function isSubpathOrEqual(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export class WorktreePathPolicy {
  public readonly worktreeRoot: string;
  private readonly allowTempRootForTesting: boolean;

  public constructor(options: WorktreePathPolicyOptions = {}) {
    const configured =
      options.worktreeRoot ??
      process.env.FOUNDRY_WORKTREE_ROOT ??
      path.join(os.homedir(), "Documents", "GitHub", "worktrees.repo");

    if (configured.trim().length === 0) {
      throw new FailClosedError(
        "FORBIDDEN_WORKTREE_PATH",
        "FOUNDRY_WORKTREE_ROOT cannot be empty",
      );
    }

    this.allowTempRootForTesting = options.allowTempRootForTesting ?? false;
    this.worktreeRoot = path.resolve(expandLeadingHomeTilde(configured.trim()));
    this.validateRootSafety(this.worktreeRoot);
  }

  private validateRootSafety(resolvedRoot: string): void {
    const normalized = resolvedRoot.split(path.sep).join("/");
    if (normalized.includes("/.codex/worktrees")) {
      throw new FailClosedError(
        "FORBIDDEN_WORKTREE_PATH",
        `Worktree root "${resolvedRoot}" touches protected .codex/worktrees hierarchy`,
      );
    }

    if (!this.allowTempRootForTesting) {
      const systemTmp = path.resolve(os.tmpdir());
      if (
        normalized === "/tmp" ||
        normalized.startsWith("/tmp/") ||
        normalized === "/private/tmp" ||
        normalized.startsWith("/private/tmp/") ||
        isSubpathOrEqual(systemTmp, resolvedRoot)
      ) {
        throw new FailClosedError(
          "FORBIDDEN_WORKTREE_PATH",
          `Production worktree root "${resolvedRoot}" cannot reside inside /tmp or os.tmpdir()`,
        );
      }
    }
  }

  public resolveTaskWorktreePaths(input: {
    repoSlugOrName: string;
    taskSlug: string;
    isolateInTaskContainer?: boolean;
  }): ResolvedCruciblePaths {
    const repoName = input.repoSlugOrName.includes("/")
      ? extractRepoNameFromSlug(input.repoSlugOrName)
      : input.repoSlugOrName;

    if (!SAFE_SLUG_REGEX.test(repoName) || repoName === "." || repoName === "..") {
      throw new FailClosedError(
        "FORBIDDEN_WORKTREE_PATH",
        `Unsafe repository folder name "${repoName}"`,
      );
    }

    if (!SAFE_SLUG_REGEX.test(input.taskSlug) || input.taskSlug === "." || input.taskSlug === "..") {
      throw new FailClosedError(
        "FORBIDDEN_WORKTREE_PATH",
        `Unsafe task worktree slug "${input.taskSlug}"`,
      );
    }

    const taskContainerPath = path.resolve(this.worktreeRoot, repoName, input.taskSlug);
    const worktreePath = input.isolateInTaskContainer
      ? path.resolve(taskContainerPath, repoName)
      : taskContainerPath;

    if (
      !isSubpathOrEqual(this.worktreeRoot, taskContainerPath) ||
      !isSubpathOrEqual(this.worktreeRoot, worktreePath) ||
      taskContainerPath === this.worktreeRoot
    ) {
      throw new FailClosedError(
        "FORBIDDEN_WORKTREE_PATH",
        `Resolved worktree path "${worktreePath}" escapes FOUNDRY_WORKTREE_ROOT "${this.worktreeRoot}"`,
      );
    }

    return {
      worktreeRoot: this.worktreeRoot,
      repoName,
      taskSlug: input.taskSlug,
      taskContainerPath,
      worktreePath,
    };
  }

  public assertInsideWorktreeRoot(targetPath: string, label = "path"): string {
    const resolved = path.resolve(targetPath);
    if (resolved.split(path.sep).join("/").includes("/.codex/worktrees")) {
      throw new FailClosedError(
        "FORBIDDEN_WORKTREE_PATH",
        `${label} "${resolved}" touches protected .codex/worktrees hierarchy`,
      );
    }
    if (!isSubpathOrEqual(this.worktreeRoot, resolved) || resolved === this.worktreeRoot) {
      throw new FailClosedError(
        "FORBIDDEN_WORKTREE_PATH",
        `${label} "${resolved}" escapes FOUNDRY_WORKTREE_ROOT "${this.worktreeRoot}"`,
      );
    }
    return resolved;
  }
}
