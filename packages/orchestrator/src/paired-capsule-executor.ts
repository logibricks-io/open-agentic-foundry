import { FailClosedError, type PairedCapsule, type Task } from "@foundry/contracts";
import type { EnqueueTaskInput } from "@foundry/state-store";
import type {
  ExecutePipelineTaskOptions,
  FoundryOrchestrator,
  PipelineExecutionReport,
} from "./pipeline-orchestrator.js";

export interface EnqueuePairedCapsuleInput {
  capsuleId: string;
  upstreamTask: Omit<EnqueueTaskInput, "capsuleId">;
  downstreamTasks: ReadonlyArray<Omit<EnqueueTaskInput, "capsuleId">>;
  actorId?: string;
}

export interface ExecutePairedCapsuleOptions {
  capsuleId: string;
  shadowMergeOnly?: boolean;
  upstreamTaskOptions?: Omit<ExecutePipelineTaskOptions, "taskId" | "shadowMergeOnly">;
  downstreamTaskOptions?: Omit<
    ExecutePipelineTaskOptions,
    "taskId" | "shadowMergeOnly" | "pairedUpstreamWorktrees"
  >;
}

export interface PairedCapsuleExecutionReport {
  capsule: PairedCapsule;
  upstreamReport: PipelineExecutionReport;
  downstreamReports: PipelineExecutionReport[];
  enqueuedLockfileSyncTasks: Task[];
}

/**
 * Coordinates cross-repository Paired Task Capsules (`RepoGraph`):
 * 1. Executes upstream contract task first;
 * 2. Mounts upstream capsule worktree (in `--shadow-merge` mode) or refreshed bare-mirror checkout
 *    (in merged mode) into downstream Crucibles via `SiblingLinkResolver`;
 * 3. Enqueues minimal upstream lockfile-sync tasks upon downstream post-merge completion.
 */
export class PairedCapsuleExecutor {
  private readonly orchestrator: FoundryOrchestrator;

  public constructor(orchestrator: FoundryOrchestrator) {
    this.orchestrator = orchestrator;
  }

  public enqueuePairedCapsule(input: EnqueuePairedCapsuleInput): {
    capsule: PairedCapsule;
    upstreamTask: Task;
    downstreamTasks: Task[];
  } {
    if (input.downstreamTasks.length === 0) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        "PairedCapsule requires at least one downstream task",
      );
    }

    const upstreamTask = this.orchestrator.stateStore.enqueueTask({
      ...input.upstreamTask,
      capsuleId: input.capsuleId,
      actorId: input.actorId,
    });

    const downstreamTasks = input.downstreamTasks.map((dt) =>
      this.orchestrator.stateStore.enqueueTask({
        ...dt,
        capsuleId: input.capsuleId,
        actorId: input.actorId,
      }),
    );

    const capsule = this.orchestrator.stateStore.createPairedCapsule({
      id: input.capsuleId,
      upstreamTaskId: upstreamTask.id,
      downstreamTaskIds: downstreamTasks.map((t) => t.id),
      actorId: input.actorId,
    });

    return { capsule, upstreamTask, downstreamTasks };
  }

  public async executePairedCapsule(
    options: ExecutePairedCapsuleOptions,
  ): Promise<PairedCapsuleExecutionReport> {
    const capsule = this.orchestrator.stateStore.getPairedCapsule(options.capsuleId);
    if (!capsule) {
      throw new FailClosedError(
        "UNKNOWN_READ_FAILURE",
        `PairedCapsule "${options.capsuleId}" does not exist`,
      );
    }

    const shadowMergeOnly = options.shadowMergeOnly ?? false;
    const upstreamReport = await this.orchestrator.processNextOrResumedTask({
      ...options.upstreamTaskOptions,
      taskId: capsule.upstream_task_id,
      shadowMergeOnly,
    });

    const upstreamSucceeded =
      upstreamReport.status === "COMPLETED" ||
      upstreamReport.status === "SOAKING" ||
      upstreamReport.status === "SHADOW_READY_TO_MERGE";

    if (!upstreamSucceeded || !upstreamReport.task) {
      const nextCapsule =
        upstreamReport.status === "FAILED"
          ? this.orchestrator.stateStore.updatePairedCapsuleStatus(capsule.id, "ABORTED")
          : capsule;
      return {
        capsule: nextCapsule,
        upstreamReport,
        downstreamReports: [],
        enqueuedLockfileSyncTasks: [],
      };
    }

    const upstreamProject = this.orchestrator.stateStore.getProject(
      upstreamReport.task.project_id,
    );
    if (!upstreamProject) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        `Missing upstream project "${upstreamReport.task.project_id}"`,
      );
    }

    const pairedUpstreamWorktrees: Record<string, string> = {};
    if (shadowMergeOnly) {
      const activeUpCrucible = this.orchestrator.getActiveCrucible(upstreamReport.task.id);
      if (activeUpCrucible) {
        pairedUpstreamWorktrees[upstreamProject.id] = activeUpCrucible.paths.worktreePath;
      }
    } else {
      // Refresh upstream bare-mirror reference checkout to the newly merged default_branch tip!
      this.orchestrator.crucibleManager.mirrorPool.ensureReferenceCheckout(
        upstreamProject.id,
        `refs/heads/${upstreamProject.manifest.project.default_branch}`,
      );
    }

    const downstreamReports: PipelineExecutionReport[] = [];
    const enqueuedLockfileSyncTasks: Task[] = [];
    let anyDownstreamFailed = false;
    let allDownstreamFinished = true;

    for (const downTaskId of capsule.downstream_task_ids) {
      const downReport = await this.orchestrator.processNextOrResumedTask({
        ...options.downstreamTaskOptions,
        taskId: downTaskId,
        shadowMergeOnly,
        ...(Object.keys(pairedUpstreamWorktrees).length > 0
          ? { pairedUpstreamWorktrees }
          : {}),
      });
      downstreamReports.push(downReport);

      if (downReport.status === "FAILED") {
        anyDownstreamFailed = true;
        allDownstreamFinished = false;
        break;
      }
      if (downReport.status === "PARKED_AWAITING_HUMAN") {
        allDownstreamFinished = false;
        break;
      }

      // Enqueue post-release upstream lockfile sync PR when configured and not in shadow mode!
      if (!shadowMergeOnly && downReport.task) {
        const depConfig = upstreamProject.manifest.project.downstream_dependents.find(
          (d) => d.project_id === downReport.task!.project_id,
        );
        if (depConfig?.post_release_sync?.enabled && depConfig.post_release_sync.lockfile_globs.length > 0) {
          const syncTaskId = `sync-lock-${capsule.id}-${downReport.task.project_id}`;
          if (!this.orchestrator.stateStore.getTask(syncTaskId)) {
            const syncTask = this.orchestrator.stateStore.enqueueTask({
              id: syncTaskId,
              projectId: upstreamProject.id,
              title: `chore(sync): update ${depConfig.post_release_sync.lockfile_globs.join(", ")} for ${downReport.task.project_id}@${(downReport.task.merged_sha ?? "HEAD").slice(0, 7)}`,
              priority: 1,
              actorId: "paired-capsule-sync",
            });
            enqueuedLockfileSyncTasks.push(syncTask);
          }
        }
      }
    }

    let finalCapsule = capsule;
    if (anyDownstreamFailed) {
      finalCapsule = this.orchestrator.stateStore.updatePairedCapsuleStatus(capsule.id, "ABORTED");
    } else if (allDownstreamFinished && !shadowMergeOnly) {
      finalCapsule = this.orchestrator.stateStore.updatePairedCapsuleStatus(capsule.id, "COMPLETED");
    }

    return {
      capsule: finalCapsule,
      upstreamReport,
      downstreamReports,
      enqueuedLockfileSyncTasks,
    };
  }
}
