import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { type Clock, SystemClock } from "@foundry/contracts";
import type { CrucibleSandboxManager } from "./crucible-manager.js";

export interface ProjectBranchDescriptor {
  projectId: string;
  repoName: string;
  defaultBranch: string;
}

export interface HourlySweepInput {
  activeTaskSlugs: ReadonlySet<string>;
  projects: readonly ProjectBranchDescriptor[];
  previewArtifactsDir?: string;
  minPreviewRetentionMs?: number;
  pruneStaleBackingService?: (taskSlug: string) => Promise<void> | void;
}

export interface HourlySweepReport {
  removedMergedWorktrees: string[];
  preservedUnmergedWorktrees: string[];
  prunedBackingServiceTasks: string[];
  diskUsagePct: number;
  watermarkTriggered: boolean;
  evictedPreviewDirs: string[];
}

export interface HourlyResourceSweeperOptions {
  crucibleManager: CrucibleSandboxManager;
  dataDir: string;
  diskWatermarkPct?: number;
  clock?: Clock;
  diskUsagePctProvider?: (targetPath: string) => number;
}

function defaultDiskUsagePct(targetPath: string): number {
  try {
    const stats = fs.statfsSync(targetPath);
    if (stats.blocks <= 0) return 0;
    const usedBlocks = stats.blocks - stats.bavail;
    return Math.max(0, Math.min(100, (usedBlocks / stats.blocks) * 100));
  } catch {
    return 0;
  }
}

/**
 * 24/7 Host Hourly Resource Sweeper:
 * 1. Removes leftover worktrees ONLY after verifying `activeTaskSlugs` exclusion,
 *    clean `git status --porcelain`, and `git merge-base --is-ancestor` into `defaultBranch`;
 * 2. Prunes ephemeral backing services for completed tasks;
 * 3. Evicts aged UI preview recording directories oldest-first when disk usage >= `FOUNDRY_DISK_GC_WATERMARK_PCT` (75%).
 */
export class HourlyResourceSweeper {
  private readonly crucibleManager: CrucibleSandboxManager;
  private readonly dataDir: string;
  private readonly diskWatermarkPct: number;
  private readonly clock: Clock;
  private readonly diskUsagePctProvider: (targetPath: string) => number;

  public constructor(options: HourlyResourceSweeperOptions) {
    this.crucibleManager = options.crucibleManager;
    this.dataDir = path.resolve(options.dataDir);
    this.diskWatermarkPct =
      options.diskWatermarkPct ??
      (process.env.FOUNDRY_DISK_GC_WATERMARK_PCT
        ? Number(process.env.FOUNDRY_DISK_GC_WATERMARK_PCT)
        : 75);
    this.clock = options.clock ?? new SystemClock();
    this.diskUsagePctProvider = options.diskUsagePctProvider ?? defaultDiskUsagePct;
  }

  public async sweep(input: HourlySweepInput): Promise<HourlySweepReport> {
    const removedMergedWorktrees: string[] = [];
    const preservedUnmergedWorktrees: string[] = [];
    const prunedBackingServiceTasks: string[] = [];

    const worktreeRoot = this.crucibleManager.pathPolicy.worktreeRoot;

    for (const proj of input.projects) {
      const repoDir = path.join(worktreeRoot, proj.repoName);
      if (!fs.existsSync(repoDir)) continue;

      const mirrorPath = this.crucibleManager.mirrorPool.getMirrorPath(proj.projectId);
      if (!fs.existsSync(mirrorPath)) continue;

      let targetBranchSha: string;
      try {
        targetBranchSha = this.crucibleManager.mirrorPool.resolveRef(
          proj.projectId,
          `refs/heads/${proj.defaultBranch}`,
        );
      } catch {
        continue;
      }

      const entries = fs.readdirSync(repoDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const taskSlug = entry.name;
        if (input.activeTaskSlugs.has(taskSlug)) {
          continue;
        }

        const containerCandidate = path.join(repoDir, taskSlug);
        const nestedCandidate = path.join(containerCandidate, proj.repoName);
        const gitWorktreePath = fs.existsSync(path.join(nestedCandidate, ".git"))
          ? nestedCandidate
          : containerCandidate;

        if (!fs.existsSync(path.join(gitWorktreePath, ".git"))) {
          continue;
        }

        const inspection = this.crucibleManager.inspectWorktree(gitWorktreePath);
        if (!inspection.clean || !inspection.headSha) {
          preservedUnmergedWorktrees.push(gitWorktreePath);
          continue;
        }

        let isMergedAncestor = false;
        try {
          execFileSync(
            "git",
            ["merge-base", "--is-ancestor", inspection.headSha, targetBranchSha],
            { cwd: mirrorPath, stdio: "ignore" },
          );
          isMergedAncestor = true;
        } catch {
          isMergedAncestor = false;
        }

        if (!isMergedAncestor) {
          preservedUnmergedWorktrees.push(gitWorktreePath);
          continue;
        }

        // Unlink any task-scoped sibling symlinks inside containerCandidate before worktree removal.
        if (gitWorktreePath !== containerCandidate && fs.existsSync(containerCandidate)) {
          for (const sub of fs.readdirSync(containerCandidate)) {
            const subAbs = path.join(containerCandidate, sub);
            if (fs.lstatSync(subAbs).isSymbolicLink()) {
              fs.unlinkSync(subAbs);
            }
          }
        }

        execFileSync("git", ["worktree", "remove", gitWorktreePath], {
          cwd: mirrorPath,
          stdio: "ignore",
        });
        execFileSync("git", ["worktree", "prune"], {
          cwd: mirrorPath,
          stdio: "ignore",
        });

        if (gitWorktreePath !== containerCandidate && fs.existsSync(containerCandidate)) {
          if (fs.readdirSync(containerCandidate).length === 0) {
            fs.rmdirSync(containerCandidate);
          }
        }

        const ephemeralEnvDir = path.join(
          this.dataDir,
          "ephemeral-homes",
          `env-${proj.projectId}-${taskSlug}`,
        );
        if (fs.existsSync(ephemeralEnvDir)) {
          fs.rmSync(ephemeralEnvDir, { recursive: true, force: true });
        }

        removedMergedWorktrees.push(gitWorktreePath);

        if (input.pruneStaleBackingService) {
          await input.pruneStaleBackingService(taskSlug);
          prunedBackingServiceTasks.push(taskSlug);
        }
      }
    }

    const diskUsagePct = this.diskUsagePctProvider(this.dataDir);
    const watermarkTriggered = diskUsagePct >= this.diskWatermarkPct;
    const evictedPreviewDirs: string[] = [];

    if (
      watermarkTriggered &&
      input.previewArtifactsDir &&
      fs.existsSync(input.previewArtifactsDir)
    ) {
      const minAgeMs = input.minPreviewRetentionMs ?? 3_600_000;
      const nowMs = this.clock.nowMs();

      const candidates = fs
        .readdirSync(input.previewArtifactsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !input.activeTaskSlugs.has(e.name))
        .map((e) => {
          const fullPath = path.join(input.previewArtifactsDir!, e.name);
          const mtimeMs = fs.statSync(fullPath).mtimeMs;
          return { taskSlug: e.name, fullPath, mtimeMs };
        })
        .filter((c) => nowMs - c.mtimeMs >= minAgeMs)
        .sort((a, b) => a.mtimeMs - b.mtimeMs);

      for (const c of candidates) {
        fs.rmSync(c.fullPath, { recursive: true, force: true });
        evictedPreviewDirs.push(c.fullPath);
        if (this.diskUsagePctProvider(this.dataDir) < this.diskWatermarkPct) {
          break;
        }
      }
    }

    return {
      removedMergedWorktrees,
      preservedUnmergedWorktrees,
      prunedBackingServiceTasks,
      diskUsagePct,
      watermarkTriggered,
      evictedPreviewDirs,
    };
  }
}
