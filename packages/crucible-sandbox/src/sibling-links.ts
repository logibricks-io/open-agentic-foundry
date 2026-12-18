import fs from "node:fs";
import path from "node:path";
import { FailClosedError, type SiblingLink } from "@foundry/contracts";
import type { WorktreePathPolicy } from "./path-policy.js";

export interface MountSiblingLinksInput {
  worktreePath: string;
  siblingLinks: readonly SiblingLink[];
  pairedUpstreamWorktrees?: Readonly<Record<string, string>>;
  mainMirrorCheckouts?: Readonly<Record<string, string>>;
}

export interface MountedSiblingLink {
  alias: string;
  upstreamProjectId: string;
  linkPath: string;
  targetPath: string;
  source: "paired-capsule" | "main-mirror";
}

export class SiblingLinkResolver {
  private readonly pathPolicy: WorktreePathPolicy;

  public constructor(pathPolicy: WorktreePathPolicy) {
    this.pathPolicy = pathPolicy;
  }

  public mountLinks(input: MountSiblingLinksInput): MountedSiblingLink[] {
    const mounted: MountedSiblingLink[] = [];
    const worktreeResolved = this.pathPolicy.assertInsideWorktreeRoot(
      input.worktreePath,
      "downstream worktreePath",
    );

    try {
      for (const link of input.siblingLinks) {
        const linkPath = this.pathPolicy.assertInsideWorktreeRoot(
          path.resolve(worktreeResolved, link.alias),
          `sibling link alias "${link.alias}"`,
        );

        if (linkPath === worktreeResolved || linkPath.startsWith(worktreeResolved + path.sep)) {
          throw new FailClosedError(
            "FORBIDDEN_WORKTREE_PATH",
            `Sibling link "${link.alias}" cannot mount inside the target git worktree "${worktreeResolved}"`,
          );
        }

        const pairedCandidate = input.pairedUpstreamWorktrees?.[link.upstream_project_id];
        const mirrorCandidate = input.mainMirrorCheckouts?.[link.upstream_project_id];

        let targetRaw: string | undefined;
        let source: "paired-capsule" | "main-mirror";

        if (link.mode === "paired-capsule-only") {
          targetRaw = pairedCandidate;
          source = "paired-capsule";
        } else if (link.mode === "main-mirror-only") {
          targetRaw = mirrorCandidate;
          source = "main-mirror";
        } else if (pairedCandidate) {
          targetRaw = pairedCandidate;
          source = "paired-capsule";
        } else {
          targetRaw = mirrorCandidate;
          source = "main-mirror";
        }

        if (!targetRaw) {
          throw new FailClosedError(
            "SUBSYSTEM_INVARIANT_VIOLATION",
            `Missing upstream checkout for sibling_link "${link.upstream_project_id}" (mode=${link.mode})`,
            { details: { upstreamProjectId: link.upstream_project_id, mode: link.mode } },
          );
        }

        const targetPath = path.resolve(targetRaw);
        if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
          throw new FailClosedError(
            "UNKNOWN_READ_FAILURE",
            `Upstream sibling target "${targetPath}" for "${link.upstream_project_id}" does not exist or is not a directory`,
          );
        }

        fs.mkdirSync(path.dirname(linkPath), { recursive: true });

        let existingStat: fs.Stats | null = null;
        try {
          existingStat = fs.lstatSync(linkPath);
        } catch (err) {
          if (!(err && typeof err === "object" && "code" in err && err.code === "ENOENT")) {
            throw err;
          }
        }

        if (existingStat) {
          if (!existingStat.isSymbolicLink()) {
            throw new FailClosedError(
              "FORBIDDEN_WORKTREE_PATH",
              `Refusing to overwrite non-symlink path at "${linkPath}"`,
            );
          }
          const currentTarget = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
          if (currentTarget !== targetPath) {
            throw new FailClosedError(
              "FORBIDDEN_WORKTREE_PATH",
              `Conflicting active sibling symlink at "${linkPath}" (points to "${currentTarget}", requested "${targetPath}")`,
            );
          }
        } else {
          fs.symlinkSync(targetPath, linkPath, "dir");
        }

        mounted.push({
          alias: link.alias,
          upstreamProjectId: link.upstream_project_id,
          linkPath,
          targetPath,
          source,
        });
      }
      return mounted;
    } catch (err) {
      // Roll back partially mounted symlinks on failure.
      this.unmountLinks(mounted.map((m) => m.linkPath));
      throw err;
    }
  }

  public unmountLinks(linkPaths: readonly string[]): void {
    for (const linkPath of linkPaths) {
      const safePath = this.pathPolicy.assertInsideWorktreeRoot(linkPath, "unmount linkPath");
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(safePath);
      } catch (err) {
        if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
          continue;
        }
        throw err;
      }

      if (!stat.isSymbolicLink()) {
        throw new FailClosedError(
          "FORBIDDEN_WORKTREE_PATH",
          `Refusing to unlink non-symlink "${safePath}" during sibling cleanup`,
        );
      }

      fs.unlinkSync(safePath);
    }
  }
}
