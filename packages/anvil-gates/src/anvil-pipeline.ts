import type { CartridgeManifest } from "@foundry/contracts";
import { ProcessGroupSupervisor } from "@foundry/crucible-sandbox";
import { type GateG1Result, HarmFirstScanner } from "./gate-g1-harm-first.js";
import { type GateG2Result, ZeroLeakageAndDieGate } from "./gate-g2-zero-leakage.js";
import {
  type GateG3Result,
  type RevertToRedTaskKind,
  RevertToRedVerifier,
} from "./gate-g3-revert-to-red.js";
import { CommitLedgerGate, type GateG4Result } from "./gate-g4-commit-ledger.js";

export interface RunAnvilPipelineInput {
  worktreePath: string;
  baseRefOrSha: string;
  manifest: CartridgeManifest;
  taskKind?: RevertToRedTaskKind;
  grantedRedlineGlobs?: readonly string[];
  allowedScopeGlobs?: readonly string[];
  enforceSubsystemDocSync?: boolean;
  sandboxEnv?: Readonly<Record<string, string>>;
  runCartridgeGuardsCmd?: boolean;
  guardsTimeoutMs?: number;
  testTimeoutMs?: number;
}

export interface AnvilPipelineReport {
  passed: boolean;
  parkForHumanDecision: boolean;
  failedGate: "G1" | "G2" | "G3" | "G4" | null;
  touchedUiGlobs: boolean;
  requiresReviewerBodyStubMutation: boolean;
  g1: GateG1Result;
  g2: GateG2Result | null;
  g3: GateG3Result | null;
  g4: GateG4Result | null;
}

/**
 * Executes all four zero-LLM deterministic Anvil Gates (`G1 -> G2 -> G3 -> G4`) in strict order.
 */
export class AnvilGatePipeline {
  public readonly g1: HarmFirstScanner;
  public readonly g2: ZeroLeakageAndDieGate;
  public readonly g3: RevertToRedVerifier;
  public readonly g4: CommitLedgerGate;

  public constructor(supervisor = new ProcessGroupSupervisor()) {
    this.g1 = new HarmFirstScanner();
    this.g2 = new ZeroLeakageAndDieGate(supervisor);
    this.g3 = new RevertToRedVerifier(supervisor);
    this.g4 = new CommitLedgerGate();
  }

  public async run(input: RunAnvilPipelineInput): Promise<AnvilPipelineReport> {
    const g1Result = this.g1.run({
      worktreePath: input.worktreePath,
      baseRefOrSha: input.baseRefOrSha,
      manifest: input.manifest,
      grantedRedlineGlobs: input.grantedRedlineGlobs,
      allowedScopeGlobs: input.allowedScopeGlobs,
      enforceSubsystemDocSync: input.enforceSubsystemDocSync,
    });

    if (!g1Result.passed) {
      return {
        passed: false,
        parkForHumanDecision: g1Result.parkForHumanDecision,
        failedGate: "G1",
        touchedUiGlobs: g1Result.touchedUiGlobs,
        requiresReviewerBodyStubMutation: false,
        g1: g1Result,
        g2: null,
        g3: null,
        g4: null,
      };
    }

    const g2Result = await this.g2.run({
      worktreePath: input.worktreePath,
      baseRefOrSha: input.baseRefOrSha,
      manifest: input.manifest,
      sandboxEnv: input.sandboxEnv,
      runCartridgeGuardsCmd: input.runCartridgeGuardsCmd,
      guardsTimeoutMs: input.guardsTimeoutMs,
    });

    if (!g2Result.passed) {
      return {
        passed: false,
        parkForHumanDecision: false,
        failedGate: "G2",
        touchedUiGlobs: g1Result.touchedUiGlobs,
        requiresReviewerBodyStubMutation: false,
        g1: g1Result,
        g2: g2Result,
        g3: null,
        g4: null,
      };
    }

    const g3Result = await this.g3.run({
      worktreePath: input.worktreePath,
      baseRefOrSha: input.baseRefOrSha,
      manifest: input.manifest,
      taskKind: input.taskKind,
      sandboxEnv: input.sandboxEnv,
      testTimeoutMs: input.testTimeoutMs,
    });

    if (!g3Result.passed) {
      return {
        passed: false,
        parkForHumanDecision: false,
        failedGate: "G3",
        touchedUiGlobs: g1Result.touchedUiGlobs,
        requiresReviewerBodyStubMutation: false,
        g1: g1Result,
        g2: g2Result,
        g3: g3Result,
        g4: null,
      };
    }

    const g4Result = this.g4.run({
      worktreePath: input.worktreePath,
    });

    if (!g4Result.passed) {
      return {
        passed: false,
        parkForHumanDecision: false,
        failedGate: "G4",
        touchedUiGlobs: g1Result.touchedUiGlobs,
        requiresReviewerBodyStubMutation: g3Result.requiresReviewerBodyStubMutation,
        g1: g1Result,
        g2: g2Result,
        g3: g3Result,
        g4: g4Result,
      };
    }

    return {
      passed: true,
      parkForHumanDecision: false,
      failedGate: null,
      touchedUiGlobs: g1Result.touchedUiGlobs,
      requiresReviewerBodyStubMutation: g3Result.requiresReviewerBodyStubMutation,
      g1: g1Result,
      g2: g2Result,
      g3: g3Result,
      g4: g4Result,
    };
  }
}
