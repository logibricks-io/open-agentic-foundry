import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import {
  type CartridgeManifest,
  type Clock,
  FailClosedError,
  SystemClock,
  type Task,
} from "@foundry/contracts";
import {
  type CrucibleHandle,
  type CrucibleSandboxManager,
  ProcessGroupSupervisor,
} from "@foundry/crucible-sandbox";
import type { FoundryStateStore, ReleaseLedgerEntry } from "@foundry/state-store";

export interface FencedMergeOutcome {
  status: "MERGED" | "REBASE_REQUIRED";
  mergedSha?: string;
  currentBranchTipSha: string;
}

export interface DegradationAlertIssue {
  projectId: string;
  taskId: string;
  channel: string;
  commitSha: string;
  matchedLabels: string[];
  title: string;
  body: string;
}

export interface SoakEvaluationOutcome {
  action: "STILL_SOAKING" | "PROMOTED_TO_NEXT_CHANNEL" | "COMPLETED" | "ABORTED_REGRESSION";
  channel: string;
  nextChannel?: string;
  task: Task;
  degradationAlert?: DegradationAlertIssue;
}

function tokenizeSimpleCommand(cmd: string): { command: string; args: string[] } {
  const parts = cmd
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0);
  const command = parts[0];
  if (!command) {
    throw new FailClosedError("SCHEMA_INVALID", "Release publish_cmd cannot be empty");
  }
  return { command, args: parts.slice(1) };
}

/**
 * Role 6: Staged Release Promoter & `--match-head-commit` Fenced Loop Closer.
 */
export class StagedSoakReleasePromoter {
  private readonly stateStore: FoundryStateStore;
  private readonly crucibleManager: CrucibleSandboxManager;
  private readonly supervisor: ProcessGroupSupervisor;
  private readonly clock: Clock;

  public constructor(options: {
    stateStore: FoundryStateStore;
    crucibleManager: CrucibleSandboxManager;
    supervisor?: ProcessGroupSupervisor;
    clock?: Clock;
  }) {
    this.stateStore = options.stateStore;
    this.crucibleManager = options.crucibleManager;
    this.supervisor = options.supervisor ?? new ProcessGroupSupervisor();
    this.clock = options.clock ?? new SystemClock();
  }

  /**
   * Executes `--match-head-commit <reviewedSha>` compare-and-swap fast-forward merge
   * against the bare mirror's `refs/heads/<defaultBranch>` and reaps the Crucible worktree.
   */
  public fencedMergeAndReap(input: {
    taskId: string;
    fencingToken: number;
    expectedReviewedSha: string;
    expectedBaseMainSha: string;
    manifest: CartridgeManifest;
    crucible: CrucibleHandle;
  }): FencedMergeOutcome {
    const inspection = this.crucibleManager.inspectWorktree(input.crucible.paths.worktreePath);
    if (!inspection.exists || !inspection.clean) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        `Cannot merge dirty or missing Crucible worktree "${input.crucible.paths.worktreePath}"`,
      );
    }

    if (
      !inspection.headSha ||
      inspection.headSha.toLowerCase() !== input.expectedReviewedSha.toLowerCase()
    ) {
      throw new FailClosedError(
        "STALE_HEAD_SHA",
        `--match-head-commit failed: worktree HEAD (${String(inspection.headSha)}) !== reviewed_sha (${input.expectedReviewedSha})`,
      );
    }

    const branch = input.manifest.project.default_branch;
    const currentMainTip = this.crucibleManager.mirrorPool.resolveRef(
      input.manifest.project.id,
      `refs/heads/${branch}`,
    );

    if (currentMainTip.toLowerCase() !== input.expectedBaseMainSha.toLowerCase()) {
      return {
        status: "REBASE_REQUIRED",
        currentBranchTipSha: currentMainTip,
      };
    }

    // Verify `currentMainTip` is an ancestor of `expectedReviewedSha` (strict fast-forward on rebased commit).
    try {
      execFileSync(
        "git",
        ["merge-base", "--is-ancestor", currentMainTip, input.expectedReviewedSha],
        { cwd: input.crucible.mirrorPath, stdio: "ignore" },
      );
    } catch {
      return {
        status: "REBASE_REQUIRED",
        currentBranchTipSha: currentMainTip,
      };
    }

    // Compare-and-swap Git ref update (`git update-ref <ref> <newValue> <oldValue>`).
    execFileSync(
      "git",
      [
        "update-ref",
        `refs/heads/${branch}`,
        input.expectedReviewedSha,
        currentMainTip,
      ],
      { cwd: input.crucible.mirrorPath, stdio: "ignore" },
    );

    this.stateStore.transitionTaskState({
      taskId: input.taskId,
      fencingToken: input.fencingToken,
      toState: "MERGED",
      patch: { mergedSha: input.expectedReviewedSha },
    });

    this.crucibleManager.reapCrucible(input.crucible, {
      mode: "verified-merged",
      targetRef: `refs/heads/${branch}`,
    });

    return {
      status: "MERGED",
      mergedSha: input.expectedReviewedSha,
      currentBranchTipSha: input.expectedReviewedSha,
    };
  }

  public async initiatePostMergeRelease(input: {
    taskId: string;
    fencingToken: number;
    manifest: CartridgeManifest;
    mergedSha: string;
    releaseCwd: string;
    urgentBypassApproved?: boolean;
    executePublishCommands?: boolean;
  }): Promise<Task> {
    const channels = input.manifest.release.channels;
    const initialChannel = channels.find((c) => c.auto_publish_on_merge);

    if (input.manifest.release.strategy !== "staged-soak" || !initialChannel) {
      return this.stateStore.transitionTaskState({
        taskId: input.taskId,
        fencingToken: input.fencingToken,
        toState: "COMPLETED",
      });
    }

    this.stateStore.transitionTaskState({
      taskId: input.taskId,
      fencingToken: input.fencingToken,
      toState: "RELEASING",
    });

    await this.publishChannelArtifact({
      taskId: input.taskId,
      manifest: input.manifest,
      channelName: initialChannel.name,
      publishCmd: initialChannel.publish_cmd,
      soakHours: input.urgentBypassApproved ? 0 : initialChannel.soak_hours,
      mergedSha: input.mergedSha,
      releaseCwd: input.releaseCwd,
      executePublishCommands: input.executePublishCommands ?? false,
    });

    return this.stateStore.transitionTaskState({
      taskId: input.taskId,
      fencingToken: input.fencingToken,
      toState: "SOAKING",
    });
  }

  private async publishChannelArtifact(input: {
    taskId: string;
    manifest: CartridgeManifest;
    channelName: string;
    publishCmd: string;
    soakHours: number;
    mergedSha: string;
    releaseCwd: string;
    executePublishCommands: boolean;
  }): Promise<ReleaseLedgerEntry> {
    if (input.executePublishCommands) {
      const argv = tokenizeSimpleCommand(input.publishCmd);
      const res = await this.supervisor.run({
        command: argv.command,
        args: argv.args,
        cwd: input.releaseCwd,
        timeoutMs: 120_000,
      });
      if (res.timedOut || res.exitCode !== 0) {
        throw new FailClosedError(
          "SUBSYSTEM_INVARIANT_VIOLATION",
          `Release publish_cmd for channel "${input.channelName}" failed (exit=${String(res.exitCode)})`,
        );
      }
    }

    const nowMs = this.clock.nowMs();
    const soakStartedAt = new Date(nowMs).toISOString();
    const soakExpiresAt = new Date(nowMs + input.soakHours * 3_600_000).toISOString();
    const version = `0.0.0-${input.channelName}.${input.mergedSha.slice(0, 7)}`;
    const artifactSha256 = crypto
      .createHash("sha256")
      .update(`${input.manifest.project.id}:${version}:${input.mergedSha}`, "utf8")
      .digest("hex");

    const entry: ReleaseLedgerEntry = {
      id: `rel-${input.taskId}-${input.channelName}`,
      projectId: input.manifest.project.id,
      taskId: input.taskId,
      channel: input.channelName,
      version,
      commitSha: input.mergedSha,
      artifactSha256,
      status: "SOAKING",
      soakStartedAt,
      soakExpiresAt,
      promotedAt: null,
    };

    this.stateStore.recordReleaseArtifact(entry);
    return entry;
  }

  public async evaluateSoakTick(input: {
    taskId: string;
    fencingToken: number;
    manifest: CartridgeManifest;
    releaseCwd: string;
    activeRegressionLabels?: readonly string[];
    urgentBypassApproved?: boolean;
    executePublishCommands?: boolean;
  }): Promise<SoakEvaluationOutcome> {
    const releases = this.stateStore.listReleasesForTask(input.taskId);
    const currentRelease = releases[releases.length - 1];
    if (!currentRelease) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        `No release_ledger entry found for soaking task "${input.taskId}"`,
      );
    }

    const channelSpec = input.manifest.release.channels.find(
      (c) => c.name === currentRelease.channel,
    );
    if (!channelSpec) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        `Channel "${currentRelease.channel}" missing from manifest`,
      );
    }

    const activeLabels = new Set(input.activeRegressionLabels ?? []);
    const matchedAbortLabels = channelSpec.abort_on_regression_labels.filter((lbl) =>
      activeLabels.has(lbl),
    );

    if (matchedAbortLabels.length > 0) {
      const failedTask = this.stateStore.transitionTaskState({
        taskId: input.taskId,
        fencingToken: input.fencingToken,
        toState: "FAILED",
      });

      const alert: DegradationAlertIssue = {
        projectId: input.manifest.project.id,
        taskId: input.taskId,
        channel: currentRelease.channel,
        commitSha: currentRelease.commitSha,
        matchedLabels: matchedAbortLabels,
        title: `[Degradation Alert] Soak aborted on ${currentRelease.channel} (${currentRelease.commitSha.slice(0, 7)})`,
        body: `Automated soak promotion halted for task \`${input.taskId}\` on channel \`${currentRelease.channel}\` due to regression label(s): ${matchedAbortLabels.join(", ")}.`,
      };

      return {
        action: "ABORTED_REGRESSION",
        channel: currentRelease.channel,
        task: failedTask,
        degradationAlert: alert,
      };
    }

    if (
      !input.urgentBypassApproved &&
      this.clock.nowMs() < Date.parse(currentRelease.soakExpiresAt)
    ) {
      return {
        action: "STILL_SOAKING",
        channel: currentRelease.channel,
        task: this.stateStore.getTask(input.taskId)!,
      };
    }

    const nextChannel = input.manifest.release.channels.find(
      (c) => c.auto_promote_from === currentRelease.channel,
    );

    if (!nextChannel) {
      const completedTask = this.stateStore.transitionTaskState({
        taskId: input.taskId,
        fencingToken: input.fencingToken,
        toState: "COMPLETED",
      });
      return {
        action: "COMPLETED",
        channel: currentRelease.channel,
        task: completedTask,
      };
    }

    // Transition SOAKING -> RELEASING -> publish next channel -> SOAKING.
    this.stateStore.transitionTaskState({
      taskId: input.taskId,
      fencingToken: input.fencingToken,
      toState: "RELEASING",
    });

    await this.publishChannelArtifact({
      taskId: input.taskId,
      manifest: input.manifest,
      channelName: nextChannel.name,
      publishCmd: nextChannel.publish_cmd,
      soakHours: input.urgentBypassApproved ? 0 : nextChannel.soak_hours,
      mergedSha: currentRelease.commitSha,
      releaseCwd: input.releaseCwd,
      executePublishCommands: input.executePublishCommands ?? false,
    });

    const soakingNext = this.stateStore.transitionTaskState({
      taskId: input.taskId,
      fencingToken: input.fencingToken,
      toState: "SOAKING",
    });

    return {
      action: "PROMOTED_TO_NEXT_CHANNEL",
      channel: currentRelease.channel,
      nextChannel: nextChannel.name,
      task: soakingNext,
    };
  }

  /**
   * Acquires a short-lived per-tick lease on `task:<taskId>`, evaluates one soak promotion tick,
   * and releases the lease cleanly in `finally` (designed for 24h-72h periodic daemon ticks).
   */
  public async runScheduledSoakTick(input: {
    taskId: string;
    manifest: CartridgeManifest;
    releaseCwd: string;
    workerId?: string;
    leaseTtlMs?: number;
    activeRegressionLabels?: readonly string[];
    urgentBypassApproved?: boolean;
    executePublishCommands?: boolean;
  }): Promise<SoakEvaluationOutcome> {
    const lease = this.stateStore.acquireLease({
      resourceKey: `task:${input.taskId}`,
      ownerWorkerId: input.workerId ?? "soak-promoter-tick",
      ttlMs: input.leaseTtlMs ?? 60_000,
    });
    try {
      return await this.evaluateSoakTick({
        taskId: input.taskId,
        fencingToken: lease.fencing_token,
        manifest: input.manifest,
        releaseCwd: input.releaseCwd,
        activeRegressionLabels: input.activeRegressionLabels,
        urgentBypassApproved: input.urgentBypassApproved,
        executePublishCommands: input.executePublishCommands,
      });
    } finally {
      this.stateStore.releaseLease({
        resourceKey: `task:${input.taskId}`,
        fencingToken: lease.fencing_token,
      });
    }
  }
}
