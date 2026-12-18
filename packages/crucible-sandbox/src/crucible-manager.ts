import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { type CartridgeManifest, FailClosedError } from "@foundry/contracts";
import {
  type EphemeralSandboxEnv,
  SandboxEnvironmentBuilder,
} from "./env-isolation.js";
import {
  type ResolvedCruciblePaths,
  WorktreePathPolicy,
  type WorktreePathPolicyOptions,
} from "./path-policy.js";
import {
  type MountedSiblingLink,
  SiblingLinkResolver,
} from "./sibling-links.js";

function runGitSync(args: readonly string[], cwd?: string): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      },
    }).trim();
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err && Buffer.isBuffer(err.stderr)
        ? err.stderr.toString("utf8").trim()
        : err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string"
          ? err.stderr.trim()
          : String(err);
    throw new FailClosedError(
      "SUBSYSTEM_INVARIANT_VIOLATION",
      `git ${args.join(" ")} failed${cwd ? ` in "${cwd}"` : ""}: ${stderr}`,
      { cause: err },
    );
  }
}

export class BareMirrorPool {
  public readonly mirrorDir: string;

  public constructor(mirrorDir: string) {
    this.mirrorDir = path.resolve(mirrorDir);
    fs.mkdirSync(this.mirrorDir, { recursive: true });
  }

  public getMirrorPath(projectId: string): string {
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(projectId)) {
      throw new FailClosedError("SCHEMA_INVALID", `Invalid projectId "${projectId}"`);
    }
    return path.join(this.mirrorDir, `${projectId}.git`);
  }

  public ensureBareMirror(projectId: string, sourceUrlOrPath: string): string {
    const mirrorPath = this.getMirrorPath(projectId);
    if (!fs.existsSync(mirrorPath)) {
      runGitSync(["clone", "--bare", sourceUrlOrPath, mirrorPath]);
      // Ensure `origin` fetch refspec mirrors branches deterministically in bare clones.
      runGitSync(
        ["config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"],
        mirrorPath,
      );
    } else {
      runGitSync(["fetch", "--prune", "origin"], mirrorPath);
    }
    return mirrorPath;
  }

  public resolveRef(projectId: string, ref = "HEAD"): string {
    const mirrorPath = this.getMirrorPath(projectId);
    if (!fs.existsSync(mirrorPath)) {
      throw new FailClosedError(
        "UNKNOWN_READ_FAILURE",
        `Bare mirror for "${projectId}" does not exist at "${mirrorPath}"`,
      );
    }
    return runGitSync(["rev-parse", "--verify", `${ref}^{commit}`], mirrorPath);
  }

  /**
   * Provisions or refreshes a clean detached reference checkout of `<projectId>@<ref>`
   * under `<mirrorDir>/reference-checkouts/<projectId>` for `SiblingLinkResolver` single-repo fallback.
   */
  public ensureReferenceCheckout(projectId: string, ref = "main"): string {
    const mirrorPath = this.getMirrorPath(projectId);
    const sha = this.resolveRef(projectId, ref);
    const refCheckoutsDir = path.join(this.mirrorDir, "reference-checkouts");
    fs.mkdirSync(refCheckoutsDir, { recursive: true });
    const checkoutPath = path.join(refCheckoutsDir, projectId);

    if (!fs.existsSync(checkoutPath)) {
      runGitSync(["worktree", "add", "--detach", checkoutPath, sha], mirrorPath);
    } else {
      runGitSync(["checkout", "--detach", "--force", sha], checkoutPath);
      runGitSync(["clean", "-fd"], checkoutPath);
    }
    return checkoutPath;
  }
}

export interface CrucibleSandboxManagerOptions extends WorktreePathPolicyOptions {
  dataDir: string;
  mirrorDir?: string;
}

export interface ProvisionCrucibleInput {
  taskId: string;
  taskSlug: string;
  manifest: CartridgeManifest;
  baseRef?: string;
  pairedUpstreamWorktrees?: Readonly<Record<string, string>>;
  mainMirrorCheckouts?: Readonly<Record<string, string>>;
  extraEnv?: Readonly<Record<string, string>>;
}

export interface CrucibleHandle {
  taskId: string;
  projectId: string;
  taskSlug: string;
  baseSha: string;
  mirrorPath: string;
  paths: ResolvedCruciblePaths;
  mountedSiblingLinks: MountedSiblingLink[];
  sandboxEnv: EphemeralSandboxEnv;
}

export type ReapCruciblePolicy =
  | {
      mode: "verified-merged";
      targetRef: string;
    }
  | {
      mode: "force-aborted";
    };

export interface CrucibleWorktreeInspection {
  exists: boolean;
  headSha: string | null;
  clean: boolean;
  statusPorcelain: string;
}

export class CrucibleSandboxManager {
  public readonly pathPolicy: WorktreePathPolicy;
  public readonly mirrorPool: BareMirrorPool;
  public readonly siblingResolver: SiblingLinkResolver;
  private readonly envRootDir: string;

  public constructor(options: CrucibleSandboxManagerOptions) {
    this.pathPolicy = new WorktreePathPolicy(options);
    const dataDir = path.resolve(options.dataDir);
    const mirrorDir = options.mirrorDir
      ? path.resolve(options.mirrorDir)
      : path.join(dataDir, "mirrors");
    this.envRootDir = path.join(dataDir, "ephemeral-homes");
    fs.mkdirSync(this.envRootDir, { recursive: true });

    this.mirrorPool = new BareMirrorPool(mirrorDir);
    this.siblingResolver = new SiblingLinkResolver(this.pathPolicy);
  }

  public provisionCrucible(input: ProvisionCrucibleInput): CrucibleHandle {
    const projectId = input.manifest.project.id;
    const mirrorPath = this.mirrorPool.getMirrorPath(projectId);
    const baseRef = input.baseRef ?? input.manifest.project.default_branch;
    const baseSha = this.mirrorPool.resolveRef(projectId, baseRef);

    const hasSiblingLinks = input.manifest.project.sibling_links.length > 0;
    const paths = this.pathPolicy.resolveTaskWorktreePaths({
      repoSlugOrName: input.manifest.project.repo,
      taskSlug: input.taskSlug,
      isolateInTaskContainer: hasSiblingLinks,
    });

    if (fs.existsSync(paths.worktreePath)) {
      throw new FailClosedError(
        "FORBIDDEN_WORKTREE_PATH",
        `Worktree path "${paths.worktreePath}" already exists; refusing to share dirty checkout`,
      );
    }

    fs.mkdirSync(path.dirname(paths.worktreePath), { recursive: true });
    runGitSync(["worktree", "add", "--detach", paths.worktreePath, baseSha], mirrorPath);

    let mountedSiblingLinks: MountedSiblingLink[] = [];
    let sandboxEnv: EphemeralSandboxEnv | undefined;

    try {
      if (hasSiblingLinks) {
        const autoMainCheckouts: Record<string, string> = {
          ...(input.mainMirrorCheckouts ?? {}),
        };
        for (const link of input.manifest.project.sibling_links) {
          if (
            !autoMainCheckouts[link.upstream_project_id] &&
            !input.pairedUpstreamWorktrees?.[link.upstream_project_id] &&
            fs.existsSync(this.mirrorPool.getMirrorPath(link.upstream_project_id))
          ) {
            autoMainCheckouts[link.upstream_project_id] =
              this.mirrorPool.ensureReferenceCheckout(link.upstream_project_id, "HEAD");
          }
        }

        mountedSiblingLinks = this.siblingResolver.mountLinks({
          worktreePath: paths.worktreePath,
          siblingLinks: input.manifest.project.sibling_links,
          pairedUpstreamWorktrees: input.pairedUpstreamWorktrees,
          mainMirrorCheckouts: autoMainCheckouts,
        });
      }

      sandboxEnv = SandboxEnvironmentBuilder.provision({
        baseDir: this.envRootDir,
        taskSlug: `${projectId}-${input.taskSlug}`,
        isolateHome: input.manifest.sandbox.isolate_home,
        stripHostCredentials: input.manifest.sandbox.strip_host_git_credentials,
        extraEnv: input.extraEnv,
      });

      return {
        taskId: input.taskId,
        projectId,
        taskSlug: input.taskSlug,
        baseSha,
        mirrorPath,
        paths,
        mountedSiblingLinks,
        sandboxEnv,
      };
    } catch (err) {
      this.siblingResolver.unmountLinks(mountedSiblingLinks.map((l) => l.linkPath));
      sandboxEnv?.destroy();
      try {
        runGitSync(["worktree", "remove", "--force", paths.worktreePath], mirrorPath);
        runGitSync(["worktree", "prune"], mirrorPath);
      } catch {
        // Best-effort rollback on failed provision.
      }
      throw err;
    }
  }

  public reattachExistingCrucible(input: ProvisionCrucibleInput): CrucibleHandle {
    const projectId = input.manifest.project.id;
    const mirrorPath = this.mirrorPool.getMirrorPath(projectId);
    const baseRef = input.baseRef ?? input.manifest.project.default_branch;
    const baseSha = this.mirrorPool.resolveRef(projectId, baseRef);

    const hasSiblingLinks = input.manifest.project.sibling_links.length > 0;
    const paths = this.pathPolicy.resolveTaskWorktreePaths({
      repoSlugOrName: input.manifest.project.repo,
      taskSlug: input.taskSlug,
      isolateInTaskContainer: hasSiblingLinks,
    });

    if (!fs.existsSync(path.join(paths.worktreePath, ".git"))) {
      throw new FailClosedError(
        "FORBIDDEN_WORKTREE_PATH",
        `Cannot reattach Crucible: valid git worktree not found at "${paths.worktreePath}"`,
      );
    }

    let mountedSiblingLinks: MountedSiblingLink[] = [];
    if (hasSiblingLinks) {
      for (const link of input.manifest.project.sibling_links) {
        const candidateLinkPath = path.resolve(paths.worktreePath, link.alias);
        if (fs.existsSync(candidateLinkPath) && fs.lstatSync(candidateLinkPath).isSymbolicLink()) {
          fs.unlinkSync(candidateLinkPath);
        }
      }
      const autoMainCheckouts: Record<string, string> = {
        ...(input.mainMirrorCheckouts ?? {}),
      };
      for (const link of input.manifest.project.sibling_links) {
        if (
          !autoMainCheckouts[link.upstream_project_id] &&
          !input.pairedUpstreamWorktrees?.[link.upstream_project_id] &&
          fs.existsSync(this.mirrorPool.getMirrorPath(link.upstream_project_id))
        ) {
          autoMainCheckouts[link.upstream_project_id] =
            this.mirrorPool.ensureReferenceCheckout(link.upstream_project_id, "HEAD");
        }
      }
      mountedSiblingLinks = this.siblingResolver.mountLinks({
        worktreePath: paths.worktreePath,
        siblingLinks: input.manifest.project.sibling_links,
        pairedUpstreamWorktrees: input.pairedUpstreamWorktrees,
        mainMirrorCheckouts: autoMainCheckouts,
      });
    }

    const sandboxEnv = SandboxEnvironmentBuilder.provision({
      baseDir: this.envRootDir,
      taskSlug: `${projectId}-${input.taskSlug}`,
      isolateHome: input.manifest.sandbox.isolate_home,
      stripHostCredentials: input.manifest.sandbox.strip_host_git_credentials,
      extraEnv: input.extraEnv,
    });

    return {
      taskId: input.taskId,
      projectId,
      taskSlug: input.taskSlug,
      baseSha,
      mirrorPath,
      paths,
      mountedSiblingLinks,
      sandboxEnv,
    };
  }

  public inspectWorktree(worktreePath: string): CrucibleWorktreeInspection {
    const safePath = this.pathPolicy.assertInsideWorktreeRoot(worktreePath, "inspect worktreePath");
    if (!fs.existsSync(safePath)) {
      return { exists: false, headSha: null, clean: true, statusPorcelain: "" };
    }
    const headSha = runGitSync(["rev-parse", "HEAD"], safePath);
    const statusPorcelain = runGitSync(["status", "--porcelain"], safePath);
    return {
      exists: true,
      headSha,
      clean: statusPorcelain.length === 0,
      statusPorcelain,
    };
  }

  public reapCrucible(handle: CrucibleHandle, policy: ReapCruciblePolicy): void {
    const safeWorktree = this.pathPolicy.assertInsideWorktreeRoot(
      handle.paths.worktreePath,
      "reap worktreePath",
    );

    if (policy.mode === "verified-merged") {
      if (!fs.existsSync(safeWorktree)) {
        throw new FailClosedError(
          "UNKNOWN_READ_FAILURE",
          `Cannot verify merge ancestry: worktree "${safeWorktree}" does not exist`,
        );
      }

      const inspection = this.inspectWorktree(safeWorktree);
      if (!inspection.clean) {
        throw new FailClosedError(
          "SUBSYSTEM_INVARIANT_VIOLATION",
          `Refusing to reap worktree "${safeWorktree}": uncommitted/untracked changes remain:\n${inspection.statusPorcelain}`,
        );
      }

      const targetSha = this.mirrorPool.resolveRef(handle.projectId, policy.targetRef);
      try {
        execFileSync(
          "git",
          ["merge-base", "--is-ancestor", inspection.headSha!, targetSha],
          { cwd: handle.mirrorPath, stdio: "ignore" },
        );
      } catch {
        throw new FailClosedError(
          "SUBSYSTEM_INVARIANT_VIOLATION",
          `Refusing to reap unmerged worktree "${safeWorktree}": HEAD ${String(inspection.headSha)} is not an ancestor of ${policy.targetRef} (${targetSha})`,
        );
      }
    }

    // Step 1: Unlink sibling symlinks without traversing into upstream targets.
    this.siblingResolver.unmountLinks(handle.mountedSiblingLinks.map((m) => m.linkPath));

    // Step 2: Remove detached git worktree and prune mirror worktree metadata.
    if (fs.existsSync(safeWorktree)) {
      const removeArgs =
        policy.mode === "force-aborted"
          ? ["worktree", "remove", "--force", safeWorktree]
          : ["worktree", "remove", safeWorktree];
      runGitSync(removeArgs, handle.mirrorPath);
    }
    runGitSync(["worktree", "prune"], handle.mirrorPath);

    // Step 3: Remove empty task container folder if sibling-link isolation created one.
    if (
      handle.paths.taskContainerPath !== handle.paths.worktreePath &&
      fs.existsSync(handle.paths.taskContainerPath)
    ) {
      const remaining = fs.readdirSync(handle.paths.taskContainerPath);
      if (remaining.length === 0) {
        fs.rmdirSync(handle.paths.taskContainerPath);
      }
    }

    // Step 4: Destroy ephemeral HOME & stand-in shims.
    handle.sandboxEnv.destroy();
  }
}
