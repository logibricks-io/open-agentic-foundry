import { matchesAnyGlob } from "@foundry/anvil-gates";
import { type CartridgeManifest, FailClosedError } from "@foundry/contracts";

export interface TriggeredDownstreamTarget {
  downstreamProjectId: string;
  downstreamRepo: string;
  matchedFiles: string[];
  postReleaseLockfileGlobs: string[];
}

/**
 * Models multi-repository upstream/downstream dependency edges (`RepoGraph`)
 * for cross-repo Paired Task Capsules and post-release lockfile synchronization.
 */
export class RepoGraphCoordinator {
  private readonly manifests = new Map<string, CartridgeManifest>();

  public constructor(manifests?: Iterable<CartridgeManifest>) {
    for (const m of manifests ?? []) {
      this.registerManifest(m);
    }
  }

  public registerManifest(manifest: CartridgeManifest): void {
    this.manifests.set(manifest.project.id, manifest);
    // Fail closed immediately if registering this manifest introduces a cycle.
    this.topologicalOrder();
  }

  public getManifest(projectId: string): CartridgeManifest | undefined {
    return this.manifests.get(projectId);
  }

  /**
   * Returns project IDs in upstream-before-downstream topological order.
   * Throws `FailClosedError("SUBSYSTEM_INVARIANT_VIOLATION")` on any dependency cycle.
   */
  public topologicalOrder(): string[] {
    const upstreamByProject = new Map<string, Set<string>>();
    for (const id of this.manifests.keys()) {
      upstreamByProject.set(id, new Set());
    }

    for (const manifest of this.manifests.values()) {
      const pid = manifest.project.id;
      for (const link of manifest.project.sibling_links) {
        if (this.manifests.has(link.upstream_project_id)) {
          upstreamByProject.get(pid)?.add(link.upstream_project_id);
        }
      }
      for (const dep of manifest.project.downstream_dependents) {
        if (this.manifests.has(dep.project_id)) {
          upstreamByProject.get(dep.project_id)?.add(pid);
        }
      }
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const ordered: string[] = [];

    const visit = (id: string): void => {
      if (visited.has(id)) return;
      if (visiting.has(id)) {
        throw new FailClosedError(
          "SUBSYSTEM_INVARIANT_VIOLATION",
          `Cyclic multi-repo dependency detected in RepoGraph at "${id}"`,
        );
      }
      visiting.add(id);
      const upstreams = [...(upstreamByProject.get(id) ?? [])].sort();
      for (const up of upstreams) {
        visit(up);
      }
      visiting.delete(id);
      visited.add(id);
      ordered.push(id);
    };

    for (const id of [...this.manifests.keys()].sort()) {
      visit(id);
    }

    return ordered;
  }

  public computeTriggeredDownstreamProjects(
    upstreamProjectId: string,
    changedRelativePaths: readonly string[],
  ): TriggeredDownstreamTarget[] {
    const manifest = this.manifests.get(upstreamProjectId);
    if (!manifest) {
      return [];
    }

    const triggered: TriggeredDownstreamTarget[] = [];
    for (const dep of manifest.project.downstream_dependents) {
      const matched = changedRelativePaths.filter((p) =>
        matchesAnyGlob(p, dep.trigger_on_globs),
      );
      if (matched.length > 0) {
        triggered.push({
          downstreamProjectId: dep.project_id,
          downstreamRepo: dep.repo,
          matchedFiles: matched,
          postReleaseLockfileGlobs: dep.post_release_sync?.enabled
            ? dep.post_release_sync.lockfile_globs
            : [],
        });
      }
    }
    return triggered;
  }
}
