import path from "node:path";
import {
  type AgentDriver,
  createDefaultHostCliDrivers,
  HeterogeneousRoleDispatcher,
} from "@foundry/agent-drivers";
import { type Clock, SystemClock } from "@foundry/contracts";
import {
  CrucibleSandboxManager,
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
} from "@foundry/decision-gateway";
import { FoundryOrchestrator, type PipelineExecutionReport } from "@foundry/orchestrator";
import { FoundryStateStore, type ReclaimedLeaseReport } from "@foundry/state-store";
import { VisualQaPipeline } from "@foundry/visual-qa";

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

    this.webhookServer = new DecisionWebhookServer({
      gateway: this.decisionGateway,
      host: options.host ?? "127.0.0.1",
      port: options.port ?? 4310,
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
