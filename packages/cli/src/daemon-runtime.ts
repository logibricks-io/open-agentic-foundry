import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type AgentDriver,
  createDefaultHostCliDrivers,
  HeterogeneousRoleDispatcher,
} from "@foundry/agent-drivers";
import {
  AgentDriverIdSchema,
  areDriversOrthogonal,
  type CartridgeManifest,
  type Clock,
  FailClosedError,
  loadCartridgeManifestFile,
  SystemClock,
  type Task,
  TaskPrioritySchema,
} from "@foundry/contracts";
import {
  CrucibleSandboxManager,
  expandLeadingHomeTilde,
  extractRepoNameFromSlug,
  HostSlotGovernor,
  HourlyResourceSweeper,
  type HourlySweepReport,
  ProcessGroupSupervisor,
  reapProcessGroupById,
} from "@foundry/crucible-sandbox";
import {
  type DecisionChannelAdapter,
  DecisionGatewayService,
  DecisionWebhookServer,
  FeishuCardAdapter,
  GitHubWebhookCommentAdapter,
  LocalApiCliAdapter,
  SlackInteractiveAdapter,
  WeComCardAdapter,
  type WorkbenchControllerPort,
  type WorkbenchDeliverResult,
  type WorkbenchOnboardProjectResult,
  type WorkbenchProjectSummary,
  type WorkbenchTaskDiffReport,
} from "@foundry/decision-gateway";
import { FoundryOrchestrator, type PipelineExecutionReport } from "@foundry/orchestrator";
import { FoundryStateStore, type ReclaimedLeaseReport } from "@foundry/state-store";
import { VisualQaPipeline } from "@foundry/visual-qa";
import { stringify as stringifyYaml } from "yaml";
import { initializeTargetCartridge } from "./init-generator.js";

export interface FoundryDaemonRuntimeOptions {
  dataDir: string;
  worktreeRoot?: string;
  allowTempRootForTesting?: boolean;
  hmacSecret: string;
  githubWebhookSecret?: string;
  wecomConfig?: {
    corpId: string;
    callbackToken: string;
    encodingAesKey: string;
  };
  slackSigningSecret?: string;
  feishuConfig?: {
    encryptKey: string;
    verificationToken?: string;
  };
  host?: string;
  port?: number;
  lightSlots?: number;
  heavySlots?: number;
  shadowMergeOnly?: boolean;
  pollIntervalMs?: number;
  soakEvalIntervalMs?: number;
  diskWatermarkPct?: number;
  diskUsagePctProvider?: (targetPath: string) => number;
  previewArtifactsDir?: string;
  clock?: Clock;
  customDrivers?: Iterable<AgentDriver>;
}

export class FoundryDaemonRuntime {
  public readonly stateStore: FoundryStateStore;
  public readonly crucibleManager: CrucibleSandboxManager;
  public readonly slotGovernor: HostSlotGovernor;
  public readonly roleDispatcher: HeterogeneousRoleDispatcher;
  public readonly decisionGateway: DecisionGatewayService;
  public readonly webhookServer: DecisionWebhookServer;
  public readonly orchestrator: FoundryOrchestrator;
  public readonly resourceSweeper: HourlyResourceSweeper;
  public readonly clock: Clock;

  private readonly supervisor = new ProcessGroupSupervisor();
  private readonly shadowMergeOnly: boolean;
  private readonly pollIntervalMs: number;
  private readonly soakEvalIntervalMs: number;
  private readonly previewArtifactsDir?: string;
  private pollTimer: NodeJS.Timeout | null = null;
  private tickInFlight: Promise<void> | null = null;
  private lastSoakEvalAtMs = 0;
  private stopped = false;

  public constructor(options: FoundryDaemonRuntimeOptions) {
    this.clock = options.clock ?? new SystemClock();
    this.shadowMergeOnly = options.shadowMergeOnly ?? false;
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.soakEvalIntervalMs = options.soakEvalIntervalMs ?? 60_000;
    this.previewArtifactsDir = options.previewArtifactsDir;

    const dataDir = path.resolve(options.dataDir);
    this.stateStore = new FoundryStateStore({
      dbPath: path.join(dataDir, "foundry.sqlite"),
      clock: this.clock,
    });

    this.crucibleManager = new CrucibleSandboxManager({
      dataDir,
      worktreeRoot: options.worktreeRoot,
      allowTempRootForTesting: options.allowTempRootForTesting,
    });

    this.resourceSweeper = new HourlyResourceSweeper({
      crucibleManager: this.crucibleManager,
      dataDir,
      diskWatermarkPct: options.diskWatermarkPct,
      diskUsagePctProvider: options.diskUsagePctProvider,
      clock: this.clock,
    });

    this.slotGovernor = new HostSlotGovernor({
      lightSlots: options.lightSlots,
      heavySlots: options.heavySlots,
    });

    const drivers = options.customDrivers ?? createDefaultHostCliDrivers().values();
    this.roleDispatcher = new HeterogeneousRoleDispatcher(drivers);

    const adapters: DecisionChannelAdapter[] = [
      new LocalApiCliAdapter({
        hmacSecret: options.hmacSecret,
        clock: this.clock,
      }),
    ];

    if (options.githubWebhookSecret) {
      adapters.push(
        new GitHubWebhookCommentAdapter({
          webhookSecret: options.githubWebhookSecret,
        }),
      );
    }

    if (options.wecomConfig) {
      adapters.push(new WeComCardAdapter(options.wecomConfig));
    }

    if (options.slackSigningSecret) {
      adapters.push(
        new SlackInteractiveAdapter({
          signingSecret: options.slackSigningSecret,
          clock: this.clock,
        }),
      );
    }

    if (options.feishuConfig) {
      adapters.push(
        new FeishuCardAdapter({
          ...options.feishuConfig,
          clock: this.clock,
        }),
      );
    }

    this.decisionGateway = new DecisionGatewayService({
      stateStore: this.stateStore,
      hmacSecret: options.hmacSecret,
      clock: this.clock,
      adapters,
    });

    this.orchestrator = new FoundryOrchestrator({
      stateStore: this.stateStore,
      crucibleManager: this.crucibleManager,
      slotGovernor: this.slotGovernor,
      roleDispatcher: this.roleDispatcher,
      decisionGateway: this.decisionGateway,
      visualQaPipeline: new VisualQaPipeline(),
      supervisor: this.supervisor,
      clock: this.clock,
    });

    this.webhookServer = new DecisionWebhookServer({
      gateway: this.decisionGateway,
      host: options.host ?? "127.0.0.1",
      port: options.port ?? 4310,
      workbench: this.createWorkbenchController(),
      slotTelemetryProvider: () => {
        const snap = this.slotGovernor.snapshot();
        return {
          light: {
            capacity: snap.light.capacity,
            inUse: snap.light.inUse,
            queued: snap.light.queued,
          },
          heavy: {
            capacity: snap.heavy.capacity,
            inUse: snap.heavy.inUse,
            queued: snap.heavy.queued,
          },
        };
      },
    });
  }

  private resolveMirrorOriginPath(bareMirrorPath: string | null): string | null {
    if (!bareMirrorPath || !fs.existsSync(bareMirrorPath)) return null;
    try {
      const originUrl = execFileSync(
        "git",
        [`--git-dir=${bareMirrorPath}`, "config", "--get", "remote.origin.url"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      if (originUrl && fs.existsSync(originUrl) && fs.statSync(originUrl).isDirectory()) {
        return path.resolve(originUrl);
      }
    } catch {
      // Non-local or unset remote URL.
    }
    return null;
  }

  private createWorkbenchController(): WorkbenchControllerPort {
    return {
      listProjects: () => this.listWorkbenchProjects(),
      onboardLocalRepository: (input) => this.onboardLocalRepository(input),
      enqueueTask: (input) => this.enqueueWorkbenchTask(input),
      inspectTaskDiff: (taskId) => this.inspectTaskDiff(taskId),
      deliverTaskBranch: (input) => this.deliverTaskBranch(input),
    };
  }

  public listWorkbenchProjects(): readonly WorkbenchProjectSummary[] {
    return this.stateStore.listProjects().map((proj) => ({
      id: proj.id,
      repo: proj.repo,
      language: proj.manifest.project.language,
      defaultBranch: proj.manifest.project.default_branch,
      sourceRepoPath: this.resolveMirrorOriginPath(proj.bareMirrorPath),
      updatedAt: proj.updatedAt,
    }));
  }

  public async onboardLocalRepository(input: {
    repoPath: string;
    projectId?: string;
    repoSlug?: string;
  }): Promise<WorkbenchOnboardProjectResult> {
    const targetDir = path.resolve(expandLeadingHomeTilde(input.repoPath.trim()));
    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
      throw new FailClosedError(
        "UNKNOWN_READ_FAILURE",
        `Local repository directory "${targetDir}" does not exist`,
      );
    }

    try {
      execFileSync("git", ["-C", targetDir, "rev-parse", "--verify", "HEAD"], {
        stdio: "ignore",
      });
    } catch {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        `Directory "${targetDir}" must be a Git repository with at least one commit (run git init && git commit first)`,
      );
    }

    let detectedBranch = "main";
    try {
      const sym = execFileSync("git", ["-C", targetDir, "symbolic-ref", "--short", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (sym) detectedBranch = sym;
    } catch {
      // Detached HEAD defaults to main.
    }

    const manifestPath = path.join(targetDir, ".foundry", "manifest.yaml");
    let manifest: CartridgeManifest;

    if (fs.existsSync(manifestPath)) {
      manifest = this.applyHostEnvAgentOverrides(loadCartridgeManifestFile(manifestPath));
    } else {
      const initialized = initializeTargetCartridge({
        targetDir,
        projectId: input.projectId,
        repoSlug: input.repoSlug,
        defaultBranch: detectedBranch,
      });
      manifest = this.adaptFreshOnboardedManifest(targetDir, initialized.manifest);
      fs.writeFileSync(manifestPath, stringifyYaml(manifest), "utf8");
      manifest = this.applyHostEnvAgentOverrides(loadCartridgeManifestFile(manifestPath));
    }

    const bareMirrorPath = this.crucibleManager.mirrorPool.ensureBareMirror(
      manifest.project.id,
      targetDir,
    );
    this.stateStore.upsertProject({
      manifest,
      bareMirrorPath,
      actorId: "workbench-operator",
    });

    return {
      projectId: manifest.project.id,
      repo: manifest.project.repo,
      language: manifest.project.language,
      defaultBranch: manifest.project.default_branch,
      sourceRepoPath: targetDir,
      manifestPath,
    };
  }

  private adaptFreshOnboardedManifest(
    targetDir: string,
    base: CartridgeManifest,
  ): CartridgeManifest {
    let installCmd = base.sandbox.install_cmd;
    let guardsCmd = base.verification.guards_cmd;
    let targetedTestCmd = base.verification.targeted_test_cmd;
    let typecheckCmd = base.verification.typecheck_cmd;
    let unitTestCmd = base.verification.unit_test_cmd;
    const testGlobs = [...base.boundaries.test_globs];

    if (base.project.language === "typescript" || base.project.language === "javascript") {
      const hasLockfile =
        fs.existsSync(path.join(targetDir, "pnpm-lock.yaml")) ||
        fs.existsSync(path.join(targetDir, "yarn.lock")) ||
        fs.existsSync(path.join(targetDir, "package-lock.json"));
      if (!hasLockfile) {
        installCmd = "node --version";
      }

      const pkgPath = path.join(targetDir, "package.json");
      let scripts: Record<string, string> = {};
      let allDeps: Record<string, string> = {};
      if (fs.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
            scripts?: Record<string, string>;
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
          };
          scripts = pkg.scripts ?? {};
          allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        } catch {
          // Ignore malformed package.json during heuristic detection.
        }
      }

      const pm = base.project.package_manager;
      guardsCmd = scripts["guard:oss"] ? `${pm} run guard:oss` : "node --version";
      typecheckCmd = scripts.typecheck ? `${pm} run typecheck` : "node --version";

      if (allDeps.vitest) {
        targetedTestCmd = `${pm} vitest run {{test_files}}`;
        unitTestCmd = scripts.test ? `${pm} test` : `${pm} vitest run`;
      } else if (allDeps.jest) {
        targetedTestCmd = `${pm} jest {{test_files}}`;
        unitTestCmd = scripts.test ? `${pm} test` : `${pm} jest`;
      } else {
        targetedTestCmd = "node --test {{test_files}}";
        unitTestCmd = "node --test";
      }

      for (const glob of ["**/*.test.js", "**/*.test.mjs", "**/*.spec.js"]) {
        if (!testGlobs.includes(glob)) testGlobs.push(glob);
      }
    }

    return this.applyHostEnvAgentOverrides({
      ...base,
      sandbox: {
        ...base.sandbox,
        install_cmd: installCmd,
      },
      boundaries: {
        ...base.boundaries,
        test_globs: testGlobs,
      },
      verification: {
        ...base.verification,
        guards_cmd: guardsCmd,
        targeted_test_cmd: targetedTestCmd,
        typecheck_cmd: typecheckCmd,
        unit_test_cmd: unitTestCmd,
      },
    });
  }

  private applyHostEnvAgentOverrides(base: CartridgeManifest): CartridgeManifest {
    const envImpl = AgentDriverIdSchema.safeParse(process.env.FOUNDRY_DRIVER_IMPLEMENTER);
    if (!envImpl.success) {
      return base;
    }
    const envRev = AgentDriverIdSchema.safeParse(process.env.FOUNDRY_DRIVER_REVIEWER);
    const primaryImpl = envImpl.data;
    const candidateRev =
      envRev.success && areDriversOrthogonal(primaryImpl, envRev.data)
        ? envRev.data
        : primaryImpl === "codex"
          ? "grok"
          : "codex";
    const fallbackImpl = primaryImpl === "codex" ? "grok" : "codex";
    const fallbackRev = candidateRev === "kimi" ? "grok" : "kimi";
    return {
      ...base,
      sandbox: {
        ...base.sandbox,
        isolate_home: false,
      },
      agents: {
        implementer: {
          primary: primaryImpl,
          fallback: fallbackImpl,
          secondary_fallback: "kimi",
          max_turns: base.agents?.implementer.max_turns ?? 8,
        },
        reviewer: {
          primary: candidateRev,
          fallback: areDriversOrthogonal(primaryImpl, fallbackRev) ? fallbackRev : candidateRev,
          require_orthogonal_family: true,
        },
        visual_qa: {
          primary: candidateRev,
          fallback: fallbackImpl,
        },
        fast_triage: {
          primary: "kimi",
          fallback: "grok",
        },
      },
    };
  }

  public async enqueueWorkbenchTask(input: {
    projectId: string;
    title: string;
    priority: number;
  }): Promise<{ task: Task }> {
    const priority = TaskPrioritySchema.parse(input.priority);
    const proj = this.stateStore.getProject(input.projectId);
    if (!proj) {
      throw new FailClosedError(
        "UNKNOWN_READ_FAILURE",
        `Project "${input.projectId}" is not registered`,
      );
    }

    const sourceRepoPath = this.resolveMirrorOriginPath(proj.bareMirrorPath);
    if (sourceRepoPath) {
      this.crucibleManager.mirrorPool.ensureBareMirror(proj.id, sourceRepoPath);
    }

    const taskId = `task-${this.clock.nowMs().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
    const task = this.stateStore.enqueueTask({
      id: taskId,
      projectId: proj.id,
      title: input.title.trim(),
      priority,
      actorId: "workbench-operator",
    });

    if (!this.stopped && this.pollTimer && !this.tickInFlight) {
      this.tickInFlight = this.runSingleTick({ evaluateSoaks: false })
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          this.tickInFlight = null;
        });
    }

    return { task };
  }

  public async inspectTaskDiff(taskId: string): Promise<WorkbenchTaskDiffReport> {
    const task = this.stateStore.getTask(taskId);
    if (!task) {
      throw new FailClosedError("UNKNOWN_READ_FAILURE", `Task "${taskId}" not found`);
    }
    const proj = this.stateStore.getProject(task.project_id);
    const sourceRepoPath = this.resolveMirrorOriginPath(proj?.bareMirrorPath ?? null);

    const hasWorktree = Boolean(
      task.worktree_path && fs.existsSync(path.join(task.worktree_path, ".git")),
    );
    const hasMirror = Boolean(proj?.bareMirrorPath && fs.existsSync(proj.bareMirrorPath));
    const headSha = task.merged_sha ?? task.reviewed_sha ?? task.candidate_sha;

    let commitMessage = "";
    let diffStat = "";
    let patchText = "";
    let baseSha = task.base_sha;

    const runGitSafe = (args: string[]): string => {
      try {
        return execFileSync("git", args, {
          encoding: "utf8",
          maxBuffer: 8 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"],
        }).trimEnd();
      } catch {
        return "";
      }
    };

    if (headSha && (hasWorktree || hasMirror)) {
      const prefix = hasWorktree
        ? ["-C", task.worktree_path!]
        : [`--git-dir=${proj!.bareMirrorPath!}`];
      commitMessage = runGitSafe([...prefix, "log", "-1", "--format=%B", headSha]);
      if (!baseSha) {
        baseSha = runGitSafe([...prefix, "rev-parse", `${headSha}~1`]) || null;
      }
      if (baseSha) {
        diffStat = runGitSafe([...prefix, "diff", "--stat", `${baseSha}..${headSha}`]);
        patchText = runGitSafe([...prefix, "diff", `${baseSha}..${headSha}`]).slice(0, 120_000);
      } else {
        diffStat = runGitSafe([...prefix, "show", "--stat", "--format=", headSha]);
        patchText = runGitSafe([...prefix, "show", "--format=", headSha]).slice(0, 120_000);
      }
    } else if (hasWorktree) {
      commitMessage = "[Live in-progress Crucible worktree — uncommitted changes]";
      diffStat = runGitSafe(["-C", task.worktree_path!, "status", "-sb"]);
      patchText = runGitSafe(["-C", task.worktree_path!, "diff", "HEAD"]).slice(0, 120_000);
    }

    const canDeliverToSourceRepo = Boolean(
      sourceRepoPath &&
        headSha &&
        (task.state === "READY_TO_MERGE" ||
          task.state === "SOAKING" ||
          task.state === "COMPLETED"),
    );

    return {
      taskId: task.id,
      projectId: task.project_id,
      title: task.title,
      state: task.state,
      baseSha,
      headSha,
      exportedBranch: task.branch_name,
      commitMessage,
      diffStat,
      patchText,
      sourceRepoPath,
      canDeliverToSourceRepo,
    };
  }

  public async deliverTaskBranch(input: {
    taskId: string;
    branchName?: string;
  }): Promise<WorkbenchDeliverResult> {
    const task = this.stateStore.getTask(input.taskId);
    if (!task) {
      throw new FailClosedError("UNKNOWN_READ_FAILURE", `Task "${input.taskId}" not found`);
    }
    const commitSha = task.merged_sha ?? task.reviewed_sha ?? task.candidate_sha;
    if (
      !commitSha ||
      (task.state !== "READY_TO_MERGE" &&
        task.state !== "SOAKING" &&
        task.state !== "COMPLETED")
    ) {
      throw new FailClosedError(
        "INVALID_STATE_TRANSITION",
        `Task "${task.id}" in state "${task.state}" does not have a verified commit ready to deliver`,
      );
    }

    const proj = this.stateStore.getProject(task.project_id);
    const sourceRepoPath = this.resolveMirrorOriginPath(proj?.bareMirrorPath ?? null);
    if (!proj || !sourceRepoPath) {
      throw new FailClosedError(
        "UNKNOWN_READ_FAILURE",
        `Task "${task.id}" has no local source repository directory linked to its mirror`,
      );
    }

    const targetBranch = input.branchName?.trim() || `foundry/${task.id}`;
    if (
      !/^[A-Za-z0-9._/-]{2,120}$/.test(targetBranch) ||
      targetBranch.includes("..") ||
      targetBranch.startsWith("/") ||
      targetBranch.endsWith("/") ||
      targetBranch === proj.manifest.project.default_branch
    ) {
      throw new FailClosedError(
        "SCHEMA_INVALID",
        `Invalid or protected export branch name "${targetBranch}"`,
      );
    }

    const hasWorktree = Boolean(
      task.worktree_path && fs.existsSync(path.join(task.worktree_path, ".git")),
    );
    const fetchSource = hasWorktree ? task.worktree_path! : proj.bareMirrorPath!;

    execFileSync(
      "git",
      ["-C", sourceRepoPath, "fetch", fetchSource, `${commitSha}:refs/heads/${targetBranch}`],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    if (proj.bareMirrorPath && fs.existsSync(proj.bareMirrorPath)) {
      try {
        execFileSync(
          "git",
          [
            `--git-dir=${proj.bareMirrorPath}`,
            "update-ref",
            `refs/foundry/tasks/${task.id}`,
            commitSha,
          ],
          { stdio: "ignore" },
        );
      } catch {
        // Best-effort mirror ref pin so diff inspection survives worktree cleanup and git gc.
      }
    }

    let finalState: WorkbenchDeliverResult["taskState"] = task.state;
    if (task.state === "READY_TO_MERGE") {
      const lease = this.stateStore.acquireLease({
        resourceKey: `task:${task.id}`,
        ownerWorkerId: "workbench-deliver",
        ttlMs: 30_000,
      });
      try {
        this.stateStore.transitionTaskState({
          taskId: task.id,
          fencingToken: lease.fencing_token,
          toState: "MERGED",
          patch: {
            branchName: targetBranch,
            mergedSha: commitSha,
          },
        });
        this.stateStore.transitionTaskState({
          taskId: task.id,
          fencingToken: lease.fencing_token,
          toState: "COMPLETED",
        });
        finalState = "COMPLETED";
      } finally {
        this.stateStore.releaseLease({
          resourceKey: `task:${task.id}`,
          fencingToken: lease.fencing_token,
        });
      }

      this.orchestrator.discardActiveShadowCrucible(task.id);
      if (hasWorktree && proj.bareMirrorPath && fs.existsSync(task.worktree_path!)) {
        try {
          execFileSync(
            "git",
            [`--git-dir=${proj.bareMirrorPath}`, "worktree", "remove", "--force", task.worktree_path!],
            { stdio: "ignore" },
          );
          execFileSync("git", [`--git-dir=${proj.bareMirrorPath}`, "worktree", "prune"], {
            stdio: "ignore",
          });
        } catch {
          // Best-effort cleanup if already reaped.
        }
      }
    }

    return {
      taskId: task.id,
      sourceRepoPath,
      exportedBranch: targetBranch,
      commitSha,
      taskState: finalState,
    };
  }

  public async bootRecover(): Promise<ReclaimedLeaseReport[]> {
    return this.stateStore.recoverExpiredLeases({
      reapProcessGroup: async (pgid) => {
        await reapProcessGroupById(pgid, { graceMs: 100 });
      },
      inspectWorktree: (wt) => this.crucibleManager.inspectWorktree(wt),
    });
  }

  public async runSingleTick(options?: { evaluateSoaks?: boolean }): Promise<{
    pipelineReport: PipelineExecutionReport;
    soakEvaluatedCount: number;
  }> {
    const pipelineReport = await this.orchestrator.processNextOrResumedTask({
      shadowMergeOnly: this.shadowMergeOnly,
    });

    const shouldEvaluateSoaks =
      options?.evaluateSoaks ?? true;

    let soakEvaluatedCount = 0;
    if (shouldEvaluateSoaks) {
      this.lastSoakEvalAtMs = this.clock.nowMs();
      const soakingTasks = this.stateStore.listTasksByState("SOAKING");
      for (const soaking of soakingTasks) {
        const proj = this.stateStore.getProject(soaking.project_id);
        if (!proj) continue;
        await this.orchestrator.releasePromoter.runScheduledSoakTick({
          taskId: soaking.id,
          manifest: proj.manifest,
          releaseCwd: this.crucibleManager.mirrorPool.getMirrorPath(proj.id),
        });
        soakEvaluatedCount += 1;
      }
    }

    return { pipelineReport, soakEvaluatedCount };
  }

  public async runHourlySweep(
    projects: ReadonlyArray<{ projectId: string; repoSlug: string; defaultBranch: string }>,
  ): Promise<HourlySweepReport> {
    const nonTerminalStates = [
      "QUEUED",
      "TRIAGING",
      "IMPLEMENTING",
      "ANVIL_GATING",
      "VISUAL_QA",
      "REVIEWING",
      "AWAITING_HUMAN",
      "READY_TO_MERGE",
    ] as const;

    const activeSlugs = new Set<string>();
    for (const st of nonTerminalStates) {
      for (const t of this.stateStore.listTasksByState(st)) {
        activeSlugs.add(t.id);
      }
    }

    return this.resourceSweeper.sweep({
      activeTaskSlugs: activeSlugs,
      projects: projects.map((p) => ({
        projectId: p.projectId,
        repoName: extractRepoNameFromSlug(p.repoSlug),
        defaultBranch: p.defaultBranch,
      })),
      previewArtifactsDir: this.previewArtifactsDir,
    });
  }

  public async start(): Promise<{ webhookBaseUrl: string; reclaimedLeases: ReclaimedLeaseReport[] }> {
    this.stopped = false;
    const reclaimedLeases = await this.bootRecover();
    const webhookBaseUrl = await this.webhookServer.start();

    this.pollTimer = setInterval(() => {
      if (this.stopped || this.tickInFlight) return;
      const nowMs = this.clock.nowMs();
      const dueForSoakEval = nowMs - this.lastSoakEvalAtMs >= this.soakEvalIntervalMs;
      this.tickInFlight = this.runSingleTick({ evaluateSoaks: dueForSoakEval })
        .then(async (res) => {
          // Immediately promote newly merged 0h `edge -> rc` tasks without waiting 60s!
          if (!dueForSoakEval && res.pipelineReport.status === "SOAKING") {
            await this.runSingleTick({ evaluateSoaks: true });
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.tickInFlight = null;
        });
    }, this.pollIntervalMs);

    return { webhookBaseUrl, reclaimedLeases };
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.tickInFlight) {
      await this.tickInFlight;
    }
    await this.webhookServer.stop();
    await this.supervisor.reapAll(100);
    this.stateStore.close();
  }
}
