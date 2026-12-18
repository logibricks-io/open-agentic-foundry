import {
  type AgentDriverId,
  areDriversOrthogonal,
  DEFAULT_HOST_ROLE_PAIRING,
  FailClosedError,
  type ModelFamily,
} from "@foundry/contracts";
import type {
  AgentDriver,
  AgentTurnRequest,
  AgentTurnResult,
  DriverFailureCategory,
  PipelineAgentRole,
} from "./ports.js";
import {
  computeWorkspaceProgressDigest,
  ThreeDimensionalWatchdog,
  type WatchdogTurnEvaluation,
} from "./watchdog.js";

export interface RoleDriverChain {
  primary: AgentDriverId;
  fallback?: AgentDriverId;
  secondaryFallback?: AgentDriverId;
  requireOrthogonalTo?: AgentDriverId;
}

export interface DispatchAttemptRecord {
  driverId: AgentDriverId;
  modelFamily: ModelFamily;
  turnNumber: number;
  failureCategory: DriverFailureCategory;
  watchdog?: WatchdogTurnEvaluation;
}

export interface RoleDispatchOutcome {
  ok: boolean;
  result: AgentTurnResult;
  usedDriverId: AgentDriverId;
  usedModelFamily: ModelFamily;
  failoverOccurred: boolean;
  escalateToHumanDecision: boolean;
  escalationReason?: "SPIN_LOOP_DEADLOCK";
  attempts: DispatchAttemptRecord[];
}

export class HeterogeneousRoleDispatcher {
  private readonly drivers = new Map<AgentDriverId, AgentDriver>();

  public constructor(drivers?: Iterable<AgentDriver>) {
    for (const d of drivers ?? []) {
      this.registerDriver(d);
    }
  }

  public registerDriver(driver: AgentDriver): void {
    this.drivers.set(driver.driverId, driver);
  }

  public getDriver(id: AgentDriverId): AgentDriver | undefined {
    return this.drivers.get(id);
  }

  public static defaultChainForRole(
    role: PipelineAgentRole,
    implementerDriverForOrthogonality?: AgentDriverId,
  ): RoleDriverChain {
    switch (role) {
      case "implementer":
        return {
          primary: DEFAULT_HOST_ROLE_PAIRING.implementer.primary,
          fallback: DEFAULT_HOST_ROLE_PAIRING.implementer.fallback,
          secondaryFallback: DEFAULT_HOST_ROLE_PAIRING.implementer.secondary_fallback,
        };
      case "reviewer":
        return {
          primary: DEFAULT_HOST_ROLE_PAIRING.reviewer.primary,
          fallback: DEFAULT_HOST_ROLE_PAIRING.reviewer.fallback,
          requireOrthogonalTo: implementerDriverForOrthogonality,
        };
      case "visual_qa":
        return {
          primary: DEFAULT_HOST_ROLE_PAIRING.visual_qa.primary,
          fallback: DEFAULT_HOST_ROLE_PAIRING.visual_qa.fallback,
          secondaryFallback: DEFAULT_HOST_ROLE_PAIRING.visual_qa.secondary_fallback,
        };
      case "retro_auditor":
        return {
          primary: DEFAULT_HOST_ROLE_PAIRING.retro_auditor.primary,
          fallback: DEFAULT_HOST_ROLE_PAIRING.retro_auditor.fallback,
          secondaryFallback: DEFAULT_HOST_ROLE_PAIRING.retro_auditor.secondary_fallback,
        };
      case "fast_triage":
        return {
          primary: DEFAULT_HOST_ROLE_PAIRING.fast_triage.primary,
          fallback: DEFAULT_HOST_ROLE_PAIRING.fast_triage.fallback,
          secondaryFallback: DEFAULT_HOST_ROLE_PAIRING.fast_triage.secondary_fallback,
        };
    }
  }

  private resolveCandidateChain(chain: RoleDriverChain): AgentDriver[] {
    const rawIds = [chain.primary, chain.fallback, chain.secondaryFallback].filter(
      (id): id is AgentDriverId => id !== undefined,
    );
    const uniqueIds = [...new Set(rawIds)];

    const familyOverrides: Partial<Record<AgentDriverId, ModelFamily>> = {};
    for (const [id, drv] of this.drivers.entries()) {
      familyOverrides[id] = drv.modelFamily;
    }

    const candidates: AgentDriver[] = [];
    for (const id of uniqueIds) {
      const drv = this.drivers.get(id);
      if (!drv) {
        continue;
      }
      if (chain.requireOrthogonalTo) {
        if (!areDriversOrthogonal(chain.requireOrthogonalTo, id, familyOverrides)) {
          continue;
        }
      }
      candidates.push(drv);
    }

    if (candidates.length === 0) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        chain.requireOrthogonalTo
          ? `No registered orthogonal reviewer driver available against implementer "${chain.requireOrthogonalTo}"`
          : `No registered agent driver found for chain [${uniqueIds.join(", ")}]`,
      );
    }

    return candidates;
  }

  /**
   * Executes a single turn with automatic failover across `QUOTA_OR_RATE_LIMIT`,
   * `BINARY_UNAVAILABLE`, and `STREAM_HEARTBEAT_STALL`.
   */
  public async dispatchSingleTurn(
    request: AgentTurnRequest,
    chain: RoleDriverChain,
  ): Promise<RoleDispatchOutcome> {
    const candidates = this.resolveCandidateChain(chain);
    const attempts: DispatchAttemptRecord[] = [];
    let lastResult: AgentTurnResult | null = null;

    for (let idx = 0; idx < candidates.length; idx += 1) {
      const driver = candidates[idx]!;
      const res = await driver.executeTurn(request);
      lastResult = res;
      attempts.push({
        driverId: driver.driverId,
        modelFamily: driver.modelFamily,
        turnNumber: request.turnNumber,
        failureCategory: res.failureCategory,
      });

      if (res.ok) {
        return {
          ok: true,
          result: res,
          usedDriverId: driver.driverId,
          usedModelFamily: driver.modelFamily,
          failoverOccurred: idx > 0,
          escalateToHumanDecision: false,
          attempts,
        };
      }

      const canFailover =
        res.failureCategory === "QUOTA_OR_RATE_LIMIT" ||
        res.failureCategory === "BINARY_UNAVAILABLE" ||
        res.failureCategory === "STREAM_HEARTBEAT_STALL";

      if (!canFailover) {
        break;
      }
    }

    const finalRes = lastResult!;
    return {
      ok: false,
      result: finalRes,
      usedDriverId: finalRes.driverId,
      usedModelFamily: finalRes.modelFamily,
      failoverOccurred: attempts.length > 1,
      escalateToHumanDecision: false,
      attempts,
    };
  }

  /**
   * Runs a multi-turn implementation/repair loop supervised by `ThreeDimensionalWatchdog`.
   * If the primary driver trips the 3-turn identical-error spin-loop with zero structural progress,
   * resets context for ONE fallback-driver attempt, and escalates `SPIN_LOOP_DEADLOCK` if still deadlocked.
   */
  public async runSupervisedRepairLoop(input: {
    baseRequest: Omit<AgentTurnRequest, "turnNumber" | "prompt">;
    chain: RoleDriverChain;
    maxTurns: number;
    watchdog?: ThreeDimensionalWatchdog;
    buildPrompt: (turnNumber: number, lastError: string | null, isFallbackReset: boolean) => string;
    verifyCandidate?: (turnResult: AgentTurnResult) => Promise<{ passed: boolean; errorSummary?: string }>;
  }): Promise<RoleDispatchOutcome> {
    const candidates = this.resolveCandidateChain(input.chain);
    const watchdog = input.watchdog ?? new ThreeDimensionalWatchdog();
    const attempts: DispatchAttemptRecord[] = [];

    let driverIdx = 0;
    let fallbackResetUsed = false;
    let isFreshFallbackTurn = false;
    let lastError: string | null = null;
    let lastTurnResult: AgentTurnResult | null = null;

    for (let turn = 1; turn <= input.maxTurns; turn += 1) {
      const driver = candidates[driverIdx]!;
      const beforeDigest = computeWorkspaceProgressDigest(input.baseRequest.worktreePath);
      const prompt = input.buildPrompt(turn, lastError, isFreshFallbackTurn);
      isFreshFallbackTurn = false;

      const turnRes = await driver.executeTurn({
        ...input.baseRequest,
        turnNumber: turn,
        prompt,
      });
      lastTurnResult = turnRes;

      // Transient quota/binary/heartbeat failure -> immediately switch to fallback driver without consuming spin budget.
      if (
        !turnRes.ok &&
        (turnRes.failureCategory === "QUOTA_OR_RATE_LIMIT" ||
          turnRes.failureCategory === "BINARY_UNAVAILABLE" ||
          turnRes.failureCategory === "STREAM_HEARTBEAT_STALL")
      ) {
        attempts.push({
          driverId: driver.driverId,
          modelFamily: driver.modelFamily,
          turnNumber: turn,
          failureCategory: turnRes.failureCategory,
        });
        if (driverIdx + 1 < candidates.length) {
          driverIdx += 1;
          watchdog.reset();
          continue;
        }
        return {
          ok: false,
          result: turnRes,
          usedDriverId: driver.driverId,
          usedModelFamily: driver.modelFamily,
          failoverOccurred: driverIdx > 0,
          escalateToHumanDecision: false,
          attempts,
        };
      }

      let combinedError = turnRes.ok ? "" : turnRes.errorOutput ?? "Driver turn failed";
      if (turnRes.ok && input.verifyCandidate) {
        const check = await input.verifyCandidate(turnRes);
        if (check.passed) {
          attempts.push({
            driverId: driver.driverId,
            modelFamily: driver.modelFamily,
            turnNumber: turn,
            failureCategory: "NONE",
          });
          return {
            ok: true,
            result: turnRes,
            usedDriverId: driver.driverId,
            usedModelFamily: driver.modelFamily,
            failoverOccurred: driverIdx > 0,
            escalateToHumanDecision: false,
            attempts,
          };
        }
        combinedError = check.errorSummary ?? "Candidate verification failed";
      } else if (turnRes.ok) {
        attempts.push({
          driverId: driver.driverId,
          modelFamily: driver.modelFamily,
          turnNumber: turn,
          failureCategory: "NONE",
        });
        return {
          ok: true,
          result: turnRes,
          usedDriverId: driver.driverId,
          usedModelFamily: driver.modelFamily,
          failoverOccurred: driverIdx > 0,
          escalateToHumanDecision: false,
          attempts,
        };
      }

      const afterDigest = computeWorkspaceProgressDigest(input.baseRequest.worktreePath);
      const evalRes = watchdog.evaluateTurn({
        beforeWorkspaceDigest: beforeDigest,
        afterWorkspaceDigest: afterDigest,
        errorOutput: combinedError,
      });
      lastError = combinedError;

      attempts.push({
        driverId: driver.driverId,
        modelFamily: driver.modelFamily,
        turnNumber: turn,
        failureCategory: evalRes.spinLoopTripped ? "SPIN_LOOP_DEADLOCK" : "EXECUTION_ERROR",
        watchdog: evalRes,
      });

      if (evalRes.spinLoopTripped) {
        if (!fallbackResetUsed && driverIdx + 1 < candidates.length) {
          // Reset context for ONE fallback-driver attempt per Blueprint §3.3!
          fallbackResetUsed = true;
          driverIdx += 1;
          watchdog.reset();
          isFreshFallbackTurn = true;
          continue;
        }

        return {
          ok: false,
          result: {
            ...turnRes,
            ok: false,
            failureCategory: "SPIN_LOOP_DEADLOCK",
            errorOutput: combinedError,
          },
          usedDriverId: driver.driverId,
          usedModelFamily: driver.modelFamily,
          failoverOccurred: driverIdx > 0,
          escalateToHumanDecision: true,
          escalationReason: "SPIN_LOOP_DEADLOCK",
          attempts,
        };
      }
    }

    const fallbackFinal = lastTurnResult!;
    return {
      ok: false,
      result: fallbackFinal,
      usedDriverId: fallbackFinal.driverId,
      usedModelFamily: fallbackFinal.modelFamily,
      failoverOccurred: driverIdx > 0,
      escalateToHumanDecision: true,
      escalationReason: "SPIN_LOOP_DEADLOCK",
      attempts,
    };
  }
}
