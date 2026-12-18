import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  HeterogeneousRoleDispatcher,
  type RoleDriverChain,
  ThreeDimensionalWatchdog,
} from "@foundry/agent-drivers";
import {
  AnvilGatePipeline,
  type AnvilPipelineReport,
  listChangedFilesSinceBase,
  matchesAnyGlob,
  resolveMergeBase,
  type RevertToRedTaskKind,
} from "@foundry/anvil-gates";
import {
  type AgentDriverId,
  type CartridgeManifest,
  type Clock,
  FailClosedError,
  SystemClock,
  type Task,
} from "@foundry/contracts";
import {
  type CrucibleHandle,
  type CrucibleSandboxManager,
  type HostSlotGovernor,
  ProcessGroupSupervisor,
} from "@foundry/crucible-sandbox";
import type { DecisionGatewayService } from "@foundry/decision-gateway";
import type { FoundryStateStore } from "@foundry/state-store";
import {
  resolveTwoHopImportContext,
  type VisualQaPipeline,
  type VisualQaReport,
  type VisualScenePlan,
  VisualScenePlanSchema,
} from "@foundry/visual-qa";
import { StagedSoakReleasePromoter } from "./release/soak-promoter.js";
import { RepoGraphCoordinator, type TriggeredDownstreamTarget } from "./repo-graph.js";

export interface ReviewerStructuredVerdict {
  approved: boolean;
  summary: string;
  quantifiedFindings?: string[];
}

export interface ExecutePipelineTaskOptions {
  taskId?: string;
  workerId?: string;
  leaseTtlMs?: number;
  taskKind?: RevertToRedTaskKind;
  specConflictSummary?: string;
  enforceSubsystemDocSync?: boolean;
  runCartridgeGuardsCmd?: boolean;
  runHeavyWorkspaceCommands?: boolean;
  executeReleasePublishCommands?: boolean;
  visualScenePlanOverride?: VisualScenePlan;
  visualOutputBaseDir?: string;
  pairedUpstreamWorktrees?: Readonly<Record<string, string>>;
  shadowMergeOnly?: boolean;
  runSandboxInstallCmd?: boolean;
}

export interface PipelineExecutionReport {
  status:
    | "NO_QUEUED_TASK"
    | "PARKED_AWAITING_HUMAN"
    | "SHADOW_READY_TO_MERGE"
    | "SOAKING"
    | "COMPLETED"
    | "FAILED";
  task: Task | null;
  ticketId?: string;
  implementerDriverId?: AgentDriverId;
  reviewerDriverId?: AgentDriverId;
  anvilReport?: AnvilPipelineReport;
  visualQaReport?: VisualQaReport;
  triggeredDownstreamTargets?: TriggeredDownstreamTarget[];
}

function parseReviewerVerdict(rawText: string): ReviewerStructuredVerdict {
  const trimmed = rawText.trim();
  const jsonMatch = /\{[\s\S]*\}/.exec(trimmed);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      if (typeof parsed.approved === "boolean") {
        return {
          approved: parsed.approved,
          summary: typeof parsed.summary === "string" ? parsed.summary : trimmed,
          quantifiedFindings: Array.isArray(parsed.quantifiedFindings)
            ? parsed.quantifiedFindings.filter((x): x is string => typeof x === "string")
            : undefined,
        };
      }
    } catch {
      // Fall through to deterministic keyword check.
    }
  }

  if (/^APPROVED\b/i.test(trimmed)) {
    return { approved: true, summary: trimmed };
  }

  return {
    approved: false,
    summary: trimmed || "Reviewer did not emit explicit APPROVED verdict",
    quantifiedFindings: [trimmed || "Missing explicit approval"],
  };
}

function loadTurn0ProgressiveContext(
  worktreePath: string,
  manifest: CartridgeManifest,
): string {
  const snippets: string[] = [];
  for (const rel of [
    ...manifest.project.context.turn0_files,
    manifest.project.context.standards_file,
  ]) {
    const abs = path.join(worktreePath, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const text = fs.readFileSync(abs, "utf8").slice(0, 8_000);
      snippets.push(`--- ${rel} ---\n${text}`);
    }
  }
  return snippets.join("\n\n");
}

function tokenizeCommand(rawCmd: string): { command: string; args: string[] } {
  const parts = rawCmd
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0);
  const command = parts[0];
  if (!command) {
    throw new FailClosedError("SCHEMA_INVALID", "Verification command cannot be empty");
  }
  return { command, args: parts.slice(1) };
}

/**
 * The 7-Role Autonomous Software R&D Control-Plane Orchestrator.
 */
export class FoundryOrchestrator {
  public readonly stateStore: FoundryStateStore;
  public readonly crucibleManager: CrucibleSandboxManager;
  public readonly slotGovernor: HostSlotGovernor;
  public readonly anvilPipeline: AnvilGatePipeline;
  public readonly roleDispatcher: HeterogeneousRoleDispatcher;
  public readonly decisionGateway: DecisionGatewayService;
  public readonly repoGraph: RepoGraphCoordinator;
  public readonly releasePromoter: StagedSoakReleasePromoter;
  public readonly visualQaPipeline?: VisualQaPipeline;
  public readonly clock: Clock;

  private readonly supervisor: ProcessGroupSupervisor;
  private readonly activeCrucibles = new Map<string, CrucibleHandle>();

  public constructor(options: {
    stateStore: FoundryStateStore;
    crucibleManager: CrucibleSandboxManager;
    slotGovernor: HostSlotGovernor;
    roleDispatcher: HeterogeneousRoleDispatcher;
    decisionGateway: DecisionGatewayService;
    anvilPipeline?: AnvilGatePipeline;
    visualQaPipeline?: VisualQaPipeline;
    repoGraph?: RepoGraphCoordinator;
    releasePromoter?: StagedSoakReleasePromoter;
    supervisor?: ProcessGroupSupervisor;
    clock?: Clock;
  }) {
    this.clock = options.clock ?? new SystemClock();
    this.supervisor = options.supervisor ?? new ProcessGroupSupervisor();
    this.stateStore = options.stateStore;
    this.crucibleManager = options.crucibleManager;
    this.slotGovernor = options.slotGovernor;
    this.roleDispatcher = options.roleDispatcher;
    this.decisionGateway = options.decisionGateway;
    this.anvilPipeline = options.anvilPipeline ?? new AnvilGatePipeline(this.supervisor);
    this.visualQaPipeline = options.visualQaPipeline;
    this.repoGraph = options.repoGraph ?? new RepoGraphCoordinator();
    this.releasePromoter =
      options.releasePromoter ??
      new StagedSoakReleasePromoter({
        stateStore: this.stateStore,
        crucibleManager: this.crucibleManager,
        supervisor: this.supervisor,
        clock: this.clock,
      });
  }

  public getActiveCrucible(taskId: string): CrucibleHandle | undefined {
    return this.activeCrucibles.get(taskId);
  }

  public discardActiveShadowCrucible(taskId: string): void {
    const handle = this.activeCrucibles.get(taskId);
    if (!handle) return;
    this.crucibleManager.reapCrucible(handle, { mode: "force-aborted" });
    this.activeCrucibles.delete(taskId);
  }

  /**
   * Claims the next queued task (or resumes an existing task ready to continue after webhook approval)
   * and drives it deterministically through Roles 1 -> 2 -> 3 -> Anvil G1-G4 -> (Role 5) -> Role 4 -> Role 6.
   */
  public async processNextOrResumedTask(
    options: ExecutePipelineTaskOptions = {},
  ): Promise<PipelineExecutionReport> {
    const workerId = options.workerId ?? "foundry-orchestrator-worker";
    const leaseTtlMs = options.leaseTtlMs ?? 300_000;

    let task: Task;
    let fencingToken: number;

    if (options.taskId) {
      const existing = this.stateStore.getTask(options.taskId);
      if (!existing) {
        throw new FailClosedError(
          "SUBSYSTEM_INVARIANT_VIOLATION",
          `Task "${options.taskId}" not found`,
        );
      }
      const lease = this.stateStore.acquireLease({
        resourceKey: `task:${existing.id}`,
        ownerWorkerId: workerId,
        ttlMs: leaseTtlMs,
      });
      task = existing;
      fencingToken = lease.fencing_token;
      if (task.state === "QUEUED") {
        task = this.stateStore.transitionTaskState({
          taskId: task.id,
          fencingToken,
          toState: "TRIAGING",
          patch: { incrementAttemptCount: true },
        });
      }
    } else {
      const resumableStates = options.shadowMergeOnly
        ? (["REVIEWING", "VISUAL_QA", "ANVIL_GATING", "IMPLEMENTING", "TRIAGING"] as const)
        : ([
            "READY_TO_MERGE",
            "REVIEWING",
            "VISUAL_QA",
            "ANVIL_GATING",
            "IMPLEMENTING",
            "TRIAGING",
          ] as const);

      const resumed = this.stateStore.claimNextResumableTask({
        ownerWorkerId: workerId,
        ttlMs: leaseTtlMs,
        states: resumableStates,
      });
      if (resumed) {
        task = resumed.task;
        fencingToken = resumed.lease.fencing_token;
      } else {
        const claimed = this.stateStore.claimNextQueuedTask({
          ownerWorkerId: workerId,
          ttlMs: leaseTtlMs,
        });
        if (!claimed) {
          return { status: "NO_QUEUED_TASK", task: null };
        }
        task = claimed.task;
        fencingToken = claimed.lease.fencing_token;
      }
    }

    const project = this.stateStore.getProject(task.project_id);
    if (!project) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        `Registered project "${task.project_id}" not found for task "${task.id}"`,
      );
    }
    const manifest = project.manifest;
    this.repoGraph.registerManifest(manifest);

    // Keep task lease alive across multi-minute real-LLM implementation & review turns.
    const heartbeatEveryMs = Math.max(20, Math.floor(leaseTtlMs / 3));
    const leaseHeartbeatTimer = setInterval(() => {
      try {
        this.stateStore.heartbeatLease({
          resourceKey: `task:${task.id}`,
          fencingToken,
          ttlMs: leaseTtlMs,
        });
      } catch {
        // Lease was cleanly released by parkTask or final merge completion.
      }
    }, heartbeatEveryMs);
    leaseHeartbeatTimer.unref?.();

    // Acquire Light Slot for triage, Crucible provisioning, implementation, and G1-G4 gates.
    let lightPermit = await this.slotGovernor.acquireLight(task.id, {
      priority: task.priority,
    });
    let lightReleasedByPark = false;

    const releaseLightSafely = (): void => {
      if (!lightReleasedByPark) {
        lightReleasedByPark = true;
        lightPermit.release();
      }
    };

    try {
      // Provision or re-attach Crucible detached git worktree (survives daemon restarts across AWAITING_HUMAN).
      let crucible = this.activeCrucibles.get(task.id);
      if (!crucible) {
        const expectedPaths = this.crucibleManager.pathPolicy.resolveTaskWorktreePaths({
          repoSlugOrName: manifest.project.repo,
          taskSlug: task.id,
          isolateInTaskContainer: manifest.project.sibling_links.length > 0,
        });
        const crucibleInput = {
          taskId: task.id,
          taskSlug: task.id,
          manifest,
          ...(task.base_sha ? { baseRef: task.base_sha } : {}),
          ...(options.pairedUpstreamWorktrees
            ? { pairedUpstreamWorktrees: options.pairedUpstreamWorktrees }
            : {}),
        };
        const hasPersistedWorktree =
          task.attempt_count > 0 &&
          Boolean(task.worktree_path || task.candidate_sha) &&
          fs.existsSync(path.join(expectedPaths.worktreePath, ".git"));

        crucible = hasPersistedWorktree
          ? this.crucibleManager.reattachExistingCrucible(crucibleInput)
          : this.crucibleManager.provisionCrucible(crucibleInput);
        this.activeCrucibles.set(task.id, crucible);
      }

      const worktreePath = crucible.paths.worktreePath;
      let baseMainSha = task.base_sha ?? crucible.baseSha;

      const shouldRunInstall =
        options.runSandboxInstallCmd ??
        (process.env.FOUNDRY_TESTENV_ACTIVE !== "1" &&
          fs.existsSync(path.join(worktreePath, "package.json")) &&
          !fs.existsSync(path.join(worktreePath, "node_modules")));

      if (shouldRunInstall && manifest.sandbox.install_cmd.trim().length > 0) {
        const installArgv = tokenizeCommand(manifest.sandbox.install_cmd);
        const installRes = await this.supervisor.run({
          command: installArgv.command,
          args: installArgv.args,
          cwd: worktreePath,
          env: crucible.sandboxEnv.env,
          timeoutMs: 300_000,
        });
        if (installRes.timedOut || installRes.exitCode !== 0) {
          throw new FailClosedError(
            "SUBSYSTEM_INVARIANT_VIOLATION",
            `Cartridge sandbox.install_cmd failed in "${worktreePath}": ${installRes.stderr || installRes.stdout}`,
          );
        }
      }

      // Role 2: Harm-First Ambiguity / Spec-Conflict Gate before burning Implementer tokens.
      if (task.state === "TRIAGING" && options.specConflictSummary && manifest.decision_gateway.park_on_ambiguity) {
        const parked = await this.decisionGateway.parkTask({
          taskId: task.id,
          fencingToken,
          reason: "SPEC_CONFLICT",
          tldr: options.specConflictSummary,
          baseHeadSha: baseMainSha,
          notifyChannels: manifest.decision_gateway.notify_channels,
          ttlHours: manifest.decision_gateway.ticket_ttl_hours,
          onSlotsReleased: releaseLightSafely,
          options: [
            {
              id: "proceed-implement",
              label: "Proceed With Subsystem Spec",
              description: "Follow owning docs/subsystems/*.md contract.",
              effect: "RESUME",
              resume_state: "IMPLEMENTING",
              granted_redline_globs: [],
            },
            {
              id: "abort",
              label: "Abort Task",
              description: "Cancel ambiguous task.",
              effect: "ABORT_TASK",
              granted_redline_globs: [],
            },
          ],
        });
        return {
          status: "PARKED_AWAITING_HUMAN",
          task: parked.task,
          ticketId: parked.ticket.id,
        };
      }

      if (task.state === "TRIAGING") {
        task = this.stateStore.transitionTaskState({
          taskId: task.id,
          fencingToken,
          toState: "IMPLEMENTING",
          patch: {
            worktreePath,
            baseSha: baseMainSha,
          },
        });
      }

      const maxReviewRounds = manifest.decision_gateway.max_review_rejections_before_park;
      const turn0Context = loadTurn0ProgressiveContext(worktreePath, manifest);
      let implementerDriverUsed: AgentDriverId =
        manifest.agents?.implementer.primary ?? "claude-code";
      let reviewerDriverUsed: AgentDriverId | undefined;
      let lastFeedback: string | null = null;
      let latestAnvilReport: AnvilPipelineReport | undefined;
      let latestVisualReport: VisualQaReport | undefined;

      for (let round = 0; round <= maxReviewRounds; round += 1) {
        // ---------------------------------------------------------------------
        // Role 3: Crucible Implementer (Model Family A) + Anvil Gates (G1-G4)
        // ---------------------------------------------------------------------
        if (task.state === "IMPLEMENTING") {
          const implChain: RoleDriverChain = {
            primary: manifest.agents?.implementer.primary ?? "claude-code",
            fallback: manifest.agents?.implementer.fallback ?? "cursor",
            secondaryFallback: manifest.agents?.implementer.secondary_fallback,
          };

          const implOutcome = await this.roleDispatcher.runSupervisedRepairLoop({
            baseRequest: {
              taskId: task.id,
              role: "implementer",
              worktreePath,
              sandboxEnv: crucible.sandboxEnv.env,
            },
            chain: implChain,
            maxTurns: manifest.agents?.implementer.max_turns ?? 8,
            watchdog: new ThreeDimensionalWatchdog({ maxIdenticalErrorTurns: 3 }),
            buildPrompt: (turnNum, prevErr, isReset) =>
              [
                `Task ${task.id}: ${task.title}`,
                isReset ? "[WATCHDOG FALLBACK CONTEXT RESET]" : `Turn ${String(turnNum)}`,
                `Working directory (isolated Crucible git worktree): ${worktreePath}`,
                [
                  "MANDATORY COMPLETION CONTRACT (Anvil Gates G1-G4):",
                  "1. Implement the requested change cleanly, compile/build (`pnpm build` if applicable), and add or update a real behavioral test matching `boundaries.test_globs`.",
                  `2. Avoid touching redline files (${manifest.boundaries.harm_redline_globs.join(", ")}) unless explicitly requested.`,
                  "3. Stage and commit ALL changes onto HEAD (`git add -A && git commit`) leaving `git status --porcelain` completely empty.",
                  "4. Your commit message MUST follow Conventional Commits (`fix(scope): subject` or `feat(scope): subject`) and include these 3 ordered Gate G4 audit sections (replace the descriptions with real text, leaving NO angle-bracket or curly-brace placeholder tokens):",
                  "   Before-fix reproduction (base HEAD):",
                  "   - Describe the exact pre-change missing behavior or failing test",
                  "   Verified (local worktree):",
                  "   - List the exact build, guard, and test commands run",
                  "   - Revert-to-Red check: Explain what fails when production code is reverted",
                  "   Not run: List out-of-scope external systems",
                ].join("\n"),
                turn0Context,
                lastFeedback
                  ? `Reviewer / Gate Feedback (fix and commit/amend onto HEAD):\n${lastFeedback}`
                  : "",
                prevErr ? `Previous Turn Error:\n${prevErr}` : "",
              ]
                .filter((s) => s.length > 0)
                .join("\n\n"),
          });

          implementerDriverUsed = implOutcome.usedDriverId;

          if (!implOutcome.ok) {
            if (implOutcome.escalateToHumanDecision) {
              const currentHead = execFileSync("git", ["rev-parse", "HEAD"], {
                cwd: worktreePath,
                encoding: "utf8",
              }).trim();
              const parked = await this.decisionGateway.parkTask({
                taskId: task.id,
                fencingToken,
                reason: "SPIN_LOOP_DEADLOCK",
                tldr: `Implementer hit 3x identical error signature across primary and fallback drivers on task ${task.id}.`,
                baseHeadSha: currentHead,
                notifyChannels: manifest.decision_gateway.notify_channels,
                ttlHours: manifest.decision_gateway.ticket_ttl_hours,
                onSlotsReleased: releaseLightSafely,
                options: [
                  {
                    id: "retry-implement",
                    label: "Resume With Guidance",
                    description: "Re-enter IMPLEMENTING with maintainer guidance.",
                    effect: "RESUME",
                    resume_state: "IMPLEMENTING",
                    granted_redline_globs: [],
                  },
                  {
                    id: "abort",
                    label: "Abort Task",
                    description: "Mark task FAILED.",
                    effect: "ABORT_TASK",
                    granted_redline_globs: [],
                  },
                ],
              });
              return {
                status: "PARKED_AWAITING_HUMAN",
                task: parked.task,
                ticketId: parked.ticket.id,
                implementerDriverId: implementerDriverUsed,
              };
            }

            const failed = this.stateStore.transitionTaskState({
              taskId: task.id,
              fencingToken,
              toState: "FAILED",
            });
            this.crucibleManager.reapCrucible(crucible, { mode: "force-aborted" });
            this.activeCrucibles.delete(task.id);
            return {
              status: "FAILED",
              task: failed,
              implementerDriverId: implementerDriverUsed,
            };
          }

          const candidateSha = execFileSync("git", ["rev-parse", "HEAD"], {
            cwd: worktreePath,
            encoding: "utf8",
          }).trim();

          task = this.stateStore.transitionTaskState({
            taskId: task.id,
            fencingToken,
            toState: "ANVIL_GATING",
            patch: { candidateSha },
          });
        }

        // ---------------------------------------------------------------------
        // Deterministic Non-LLM Anvil Gates (G1 -> G2 -> G3 -> G4)
        // ---------------------------------------------------------------------
        if (task.state === "ANVIL_GATING") {
          const headSubject = execFileSync("git", ["log", "-1", "--format=%s", "HEAD"], {
            cwd: worktreePath,
            encoding: "utf8",
          }).trim();
          const inferredTaskKind: RevertToRedTaskKind = /^feat(?:\([^)]+\))?!?:/.test(headSubject)
            ? "feature"
            : /^(?:docs|chore|ci)(?:\([^)]+\))?!?:/.test(headSubject)
              ? "docs-only"
              : "bugfix";
          const effectiveTaskKind = options.taskKind ?? inferredTaskKind;

          const grantedGlobs = this.stateStore.getGrantedRedlineGlobs(task.id);
          const anvilReport = await this.anvilPipeline.run({
            worktreePath,
            baseRefOrSha: baseMainSha,
            manifest,
            taskKind: effectiveTaskKind,
            grantedRedlineGlobs: grantedGlobs,
            enforceSubsystemDocSync: options.enforceSubsystemDocSync ?? false,
            sandboxEnv: crucible.sandboxEnv.env,
            runCartridgeGuardsCmd: options.runCartridgeGuardsCmd ?? true,
          });
          latestAnvilReport = anvilReport;

          if (!anvilReport.passed) {
            if (anvilReport.parkForHumanDecision) {
              const redlineFiles = anvilReport.g1.findings
                .filter((f) => f.requiresHumanDecision)
                .map((f) => f.file);
              const matchingRedlineGlobs = manifest.boundaries.harm_redline_globs.filter((g) =>
                redlineFiles.some((rf) => matchesAnyGlob(rf, [g])),
              );

              const parked = await this.decisionGateway.parkTask({
                taskId: task.id,
                fencingToken,
                reason: "HARM_REDLINE",
                tldr: `Gate G1 blocked sensitive edit(s) on [${redlineFiles.join(", ")}]. Maintainer unlock required.`,
                baseHeadSha: anvilReport.g1.headSha,
                notifyChannels: manifest.decision_gateway.notify_channels,
                ttlHours: manifest.decision_gateway.ticket_ttl_hours,
                onSlotsReleased: releaseLightSafely,
                options: [
                  {
                    id: "unlock-redline",
                    label: "Unlock Touched Redline",
                    description: "Grant one-time redline permission for this commit SHA.",
                    effect: "APPROVE_REDLINE",
                    resume_state: "ANVIL_GATING",
                    granted_redline_globs:
                      matchingRedlineGlobs.length > 0 ? matchingRedlineGlobs : redlineFiles,
                  },
                  {
                    id: "abort",
                    label: "Abort Task",
                    description: "Reject unauthorized boundary edit.",
                    effect: "ABORT_TASK",
                    granted_redline_globs: [],
                  },
                ],
              });
              return {
                status: "PARKED_AWAITING_HUMAN",
                task: parked.task,
                ticketId: parked.ticket.id,
                implementerDriverId: implementerDriverUsed,
                anvilReport,
              };
            }

            // Mechanical gate failure (e.g. Gate G3 Tautological Test!) -> bounce back to Role 3 at ZERO reviewer token cost!
            if (round >= maxReviewRounds) {
              const failed = this.stateStore.transitionTaskState({
                taskId: task.id,
                fencingToken,
                toState: "FAILED",
              });
              this.crucibleManager.reapCrucible(crucible, { mode: "force-aborted" });
              this.activeCrucibles.delete(task.id);
              return {
                status: "FAILED",
                task: failed,
                implementerDriverId: implementerDriverUsed,
                anvilReport,
              };
            }

            lastFeedback = `Anvil Gate ${String(anvilReport.failedGate)} failed: ${JSON.stringify({
              g1: anvilReport.g1.findings,
              g2: anvilReport.g2?.violations,
              g3: anvilReport.g3?.verdict,
              g4: anvilReport.g4?.errorDetail,
            })}`;

            task = this.stateStore.transitionTaskState({
              taskId: task.id,
              fencingToken,
              toState: "IMPLEMENTING",
            });
            continue;
          }

          if (
            anvilReport.touchedUiGlobs &&
            manifest.verification.ui_preview?.enabled &&
            this.visualQaPipeline
          ) {
            task = this.stateStore.transitionTaskState({
              taskId: task.id,
              fencingToken,
              toState: "VISUAL_QA",
            });
          } else {
            task = this.stateStore.transitionTaskState({
              taskId: task.id,
              fencingToken,
              toState: "REVIEWING",
            });
          }
        }

        // ---------------------------------------------------------------------
        // Role 5: Visual QA Planner (Multimodal Model Family C, Heavy Slot)
        // ---------------------------------------------------------------------
        if (task.state === "VISUAL_QA" && this.visualQaPipeline && manifest.verification.ui_preview) {
          const uiPreview = manifest.verification.ui_preview;
          const changedUiPaths =
            latestAnvilReport?.g1.changedFiles.map((f) => f.path) ?? [];
          const astContext = resolveTwoHopImportContext(worktreePath, changedUiPaths);

          let scenePlan = options.visualScenePlanOverride;
          if (!scenePlan) {
            const vqaChain = HeterogeneousRoleDispatcher.defaultChainForRole("visual_qa");
            const vqaTurn = await this.roleDispatcher.dispatchSingleTurn(
              {
                taskId: task.id,
                role: "visual_qa",
                turnNumber: 1,
                prompt: `Plan 2x UI preview scenes for task ${task.id}. 2-hop context: ${astContext.allContextFiles.join(", ")}`,
                worktreePath,
                sandboxEnv: crucible.sandboxEnv.env,
              },
              vqaChain,
            );
            scenePlan = VisualScenePlanSchema.parse(JSON.parse(vqaTurn.result.outputText));
          }

          const outDir = path.join(
            options.visualOutputBaseDir ?? path.join(worktreePath, "..", `.vqa-out-${task.id}`),
            task.id,
          );

          const vqaReport = await this.slotGovernor.withHeavySlot(
            task.id,
            async () =>
              this.visualQaPipeline!.run({
                worktreePath,
                previewConfig: uiPreview,
                sandboxEnv: crucible.sandboxEnv.env,
                plan: scenePlan!,
                outputDir: outDir,
              }),
            { priority: task.priority },
          );
          latestVisualReport = vqaReport;

          if (vqaReport.secretLeakDetected) {
            const failed = this.stateStore.transitionTaskState({
              taskId: task.id,
              fencingToken,
              toState: "FAILED",
            });
            this.crucibleManager.reapCrucible(crucible, { mode: "force-aborted" });
            this.activeCrucibles.delete(task.id);
            return {
              status: "FAILED",
              task: failed,
              implementerDriverId: implementerDriverUsed,
              anvilReport: latestAnvilReport,
              visualQaReport: vqaReport,
            };
          }

          if (!vqaReport.passed) {
            lastFeedback = `Visual QA mismatch: ${vqaReport.mismatchReasons.join("; ")}`;
            task = this.stateStore.transitionTaskState({
              taskId: task.id,
              fencingToken,
              toState: "IMPLEMENTING",
            });
            continue;
          }

          task = this.stateStore.transitionTaskState({
            taskId: task.id,
            fencingToken,
            toState: "REVIEWING",
          });
        }

        // ---------------------------------------------------------------------
        // Role 4: Orthogonal Adversarial Reviewer (Heavy Slot + Rebase Latest Main)
        // ---------------------------------------------------------------------
        if (task.state === "REVIEWING") {
          // Release Light Slot while holding Heavy Slot during full review & verification.
          releaseLightSafely();

          const reviewStep = await this.slotGovernor.withHeavySlot(
            task.id,
            async () => {
              const latestMainTip = this.crucibleManager.mirrorPool.resolveRef(
                manifest.project.id,
                `refs/heads/${manifest.project.default_branch}`,
              );

              if (latestMainTip.toLowerCase() !== baseMainSha.toLowerCase()) {
                try {
                  // Crucible worktrees share the bare mirror object store directly; rebase onto local commit SHA.
                  execFileSync("git", ["rebase", latestMainTip], {
                    cwd: worktreePath,
                    stdio: "ignore",
                  });
                } catch {
                  try {
                    execFileSync("git", ["rebase", "--abort"], {
                      cwd: worktreePath,
                      stdio: "ignore",
                    });
                  } catch {
                    // Best-effort abort.
                  }
                  return { kind: "rebase_conflict" as const };
                }

                baseMainSha = latestMainTip;
                const rebasedAnvil = await this.anvilPipeline.run({
                  worktreePath,
                  baseRefOrSha: baseMainSha,
                  manifest,
                  taskKind: options.taskKind ?? "bugfix",
                  grantedRedlineGlobs: this.stateStore.getGrantedRedlineGlobs(task.id),
                  enforceSubsystemDocSync: options.enforceSubsystemDocSync ?? false,
                  sandboxEnv: crucible!.sandboxEnv.env,
                  runCartridgeGuardsCmd: options.runCartridgeGuardsCmd ?? true,
                });
                latestAnvilReport = rebasedAnvil;
                if (!rebasedAnvil.passed) {
                  return {
                    kind: "post_rebase_gate_fail" as const,
                    detail: `Post-rebase Gate ${String(rebasedAnvil.failedGate)} failed`,
                  };
                }
              }

              if (options.runHeavyWorkspaceCommands) {
                for (const cmdStr of [
                  manifest.verification.typecheck_cmd,
                  manifest.verification.unit_test_cmd,
                ]) {
                  const argv = tokenizeCommand(cmdStr);
                  const runRes = await this.supervisor.run({
                    command: argv.command,
                    args: argv.args,
                    cwd: worktreePath,
                    env: crucible!.sandboxEnv.env,
                    timeoutMs: 300_000,
                  });
                  if (runRes.timedOut || runRes.exitCode !== 0) {
                    return {
                      kind: "heavy_verify_fail" as const,
                      detail: `Heavy verification "${cmdStr}" failed: ${runRes.stderr || runRes.stdout}`,
                    };
                  }
                }
              }

              const headToReview = execFileSync("git", ["rev-parse", "HEAD"], {
                cwd: worktreePath,
                encoding: "utf8",
              }).trim();

              const reviewerChain: RoleDriverChain = {
                primary: manifest.agents?.reviewer.primary ?? "codex",
                fallback: manifest.agents?.reviewer.fallback ?? "antigravity",
                ...(manifest.agents?.reviewer.require_orthogonal_family !== false
                  ? { requireOrthogonalTo: implementerDriverUsed }
                  : {}),
              };

              const revOut = await this.roleDispatcher.dispatchSingleTurn(
                {
                  taskId: task.id,
                  role: "reviewer",
                  turnNumber: round + 1,
                  prompt: [
                    `Orthogonal Adversarial Review for task "${task.id}" (${task.title}) in git worktree ${worktreePath} (base ${baseMainSha}..HEAD ${headToReview}).`,
                    `Inspect \`git show --stat ${headToReview}\` and \`git diff ${baseMainSha}..${headToReview}\` directly in the repository.`,
                    latestAnvilReport?.requiresReviewerBodyStubMutation
                      ? "MANDATORY: Gate G3 recorded PASSED_COMPILE_RED_NEW_SYMBOL; verify the new feature test checks real runtime behavior and is not a trivial symbol-existence stub."
                      : "Anvil Gates G1-G4 (including mechanical Revert-to-Red) already passed.",
                    'Output ONLY a final JSON object of the exact form {"approved":boolean,"summary":"...","quantifiedFindings":["..."]} (do not wrap in prose).',
                  ]
                    .filter((s) => s.length > 0)
                    .join("\n"),
                  worktreePath,
                  sandboxEnv: crucible!.sandboxEnv.env,
                },
                reviewerChain,
              );

              return {
                kind: "reviewed" as const,
                headToReview,
                revOut,
              };
            },
            { priority: task.priority },
          );

          if (reviewStep.kind !== "reviewed") {
            lightPermit = await this.slotGovernor.acquireLight(task.id, {
              priority: task.priority,
            });
            lightReleasedByPark = false;
            lastFeedback =
              reviewStep.kind === "rebase_conflict"
                ? "Rebase onto updated origin/main conflicted; resolve conflict cleanly."
                : reviewStep.detail;
            task = this.stateStore.transitionTaskState({
              taskId: task.id,
              fencingToken,
              toState: "IMPLEMENTING",
              patch: { baseSha: baseMainSha },
            });
            continue;
          }

          reviewerDriverUsed = reviewStep.revOut.usedDriverId;
          const verdict = parseReviewerVerdict(reviewStep.revOut.result.outputText);

          if (!verdict.approved) {
            task = this.stateStore.transitionTaskState({
              taskId: task.id,
              fencingToken,
              toState: "IMPLEMENTING",
              patch: {
                baseSha: baseMainSha,
                candidateSha: reviewStep.headToReview,
                incrementReviewRejectionCount: true,
              },
            });

            if (task.review_rejection_count >= maxReviewRounds) {
              const parked = await this.decisionGateway.parkTask({
                taskId: task.id,
                fencingToken,
                reason: "REVIEW_DEADLOCK",
                tldr: `Task ${task.id} reached ${String(task.review_rejection_count)} adversarial review rejections: ${verdict.summary.slice(0, 240)}`,
                baseHeadSha: reviewStep.headToReview,
                notifyChannels: manifest.decision_gateway.notify_channels,
                ttlHours: manifest.decision_gateway.ticket_ttl_hours,
                options: [
                  {
                    id: "override-merge",
                    label: "Approve Merge Override",
                    description: "Proceed to READY_TO_MERGE.",
                    effect: "APPROVE_MERGE",
                    resume_state: "READY_TO_MERGE",
                    granted_redline_globs: [],
                  },
                  {
                    id: "resume-implement",
                    label: "Continue Implementation",
                    description: "Grant additional repair cycles.",
                    effect: "RESUME",
                    resume_state: "IMPLEMENTING",
                    granted_redline_globs: [],
                  },
                  {
                    id: "abort",
                    label: "Abort Task",
                    description: "Cancel task.",
                    effect: "ABORT_TASK",
                    granted_redline_globs: [],
                  },
                ],
              });
              return {
                status: "PARKED_AWAITING_HUMAN",
                task: parked.task,
                ticketId: parked.ticket.id,
                implementerDriverId: implementerDriverUsed,
                reviewerDriverId: reviewerDriverUsed,
                anvilReport: latestAnvilReport,
                visualQaReport: latestVisualReport,
              };
            }

            lightPermit = await this.slotGovernor.acquireLight(task.id, {
              priority: task.priority,
            });
            lightReleasedByPark = false;
            lastFeedback = `Adversarial Reviewer Rejected (${reviewerDriverUsed}): ${(
              verdict.quantifiedFindings ?? [verdict.summary]
            ).join("; ")}`;
            continue;
          }

          // Sign-Off! Stamp `reviewed_sha` and advance to READY_TO_MERGE.
          task = this.stateStore.transitionTaskState({
            taskId: task.id,
            fencingToken,
            toState: "READY_TO_MERGE",
            patch: {
              baseSha: baseMainSha,
              candidateSha: reviewStep.headToReview,
              reviewedSha: reviewStep.headToReview,
            },
          });
          break;
        }

        if (task.state === "READY_TO_MERGE") {
          break;
        }
      }

      // -----------------------------------------------------------------------
      // Role 6: `--match-head-commit` Fenced Merge, Worktree Reap & Staged Soak
      // -----------------------------------------------------------------------
      if (task.state === "READY_TO_MERGE") {
        if (options.shadowMergeOnly) {
          this.stateStore.releaseLease({
            resourceKey: `task:${task.id}`,
            fencingToken,
          });
          return {
            status: "SHADOW_READY_TO_MERGE",
            task,
            implementerDriverId: implementerDriverUsed,
            reviewerDriverId: reviewerDriverUsed,
            anvilReport: latestAnvilReport,
            visualQaReport: latestVisualReport,
          };
        }

        const reviewedSha = task.reviewed_sha ?? task.candidate_sha;
        if (!reviewedSha) {
          throw new FailClosedError(
            "SUBSYSTEM_INVARIANT_VIOLATION",
            `READY_TO_MERGE task "${task.id}" has no reviewed_sha`,
          );
        }

        const mergeBase = resolveMergeBase(worktreePath, baseMainSha, reviewedSha);
        const changedForGraph = listChangedFilesSinceBase(worktreePath, mergeBase, reviewedSha).map(
          (e) => e.path,
        );
        const triggeredDownstream = this.repoGraph.computeTriggeredDownstreamProjects(
          manifest.project.id,
          changedForGraph,
        );

        const mergeRes = this.releasePromoter.fencedMergeAndReap({
          taskId: task.id,
          fencingToken,
          expectedReviewedSha: reviewedSha,
          expectedBaseMainSha: baseMainSha,
          manifest,
          crucible,
        });

        if (mergeRes.status === "REBASE_REQUIRED") {
          clearInterval(leaseHeartbeatTimer);
          task = this.stateStore.transitionTaskState({
            taskId: task.id,
            fencingToken,
            toState: "IMPLEMENTING",
            patch: { baseSha: mergeRes.currentBranchTipSha },
          });
          this.stateStore.releaseLease({
            resourceKey: `task:${task.id}`,
            fencingToken,
          });
          return this.processNextOrResumedTask({ ...options, taskId: task.id });
        }

        this.activeCrucibles.delete(task.id);

        const postReleaseTask = await this.releasePromoter.initiatePostMergeRelease({
          taskId: task.id,
          fencingToken,
          manifest,
          mergedSha: reviewedSha,
          releaseCwd: crucible.mirrorPath,
          executePublishCommands: options.executeReleasePublishCommands ?? false,
        });

        this.stateStore.releaseLease({
          resourceKey: `task:${task.id}`,
          fencingToken,
        });

        return {
          status: postReleaseTask.state === "SOAKING" ? "SOAKING" : "COMPLETED",
          task: postReleaseTask,
          implementerDriverId: implementerDriverUsed,
          reviewerDriverId: reviewerDriverUsed,
          anvilReport: latestAnvilReport,
          visualQaReport: latestVisualReport,
          triggeredDownstreamTargets: triggeredDownstream,
        };
      }

      return {
        status: task.state === "COMPLETED" ? "COMPLETED" : "FAILED",
        task,
        implementerDriverId: implementerDriverUsed,
        reviewerDriverId: reviewerDriverUsed,
      };
    } finally {
      clearInterval(leaseHeartbeatTimer);
      releaseLightSafely();
    }
  }
}
