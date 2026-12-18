import fs from "node:fs";
import path from "node:path";
import { type CartridgeManifest, FailClosedError } from "@foundry/contracts";
import { expandTargetedTestArgv, ProcessGroupSupervisor } from "@foundry/crucible-sandbox";
import {
  type ChangedFileEntry,
  listChangedFilesSinceBase,
  resolveMergeBase,
  runGitInWorktree,
} from "./git-diff.js";
import { matchesAnyGlob } from "./glob.js";

export type RevertToRedTaskKind = "bugfix" | "feature" | "docs-only";

export type GateG3Verdict =
  | "PASSED_RUNTIME_RED_TO_GREEN"
  | "PASSED_COMPILE_RED_NEW_SYMBOL"
  | "SKIPPED_NO_PROD_CHANGES"
  | "MISSING_TEST_FILES"
  | "FAILED_AT_HEAD_NOT_GREEN"
  | "TAUTOLOGICAL_TEST_STAYED_GREEN"
  | "COMPILE_ERROR_ON_BUGFIX_NOT_RUNTIME_RED"
  | "PRE_FIX_TEST_TIMED_OUT";

export interface RunGateG3Input {
  worktreePath: string;
  baseRefOrSha: string;
  manifest: CartridgeManifest;
  taskKind?: RevertToRedTaskKind;
  sandboxEnv?: Readonly<Record<string, string>>;
  testTimeoutMs?: number;
}

export interface GateG3Result {
  gate: "G3";
  passed: boolean;
  verdict: GateG3Verdict;
  requiresReviewerBodyStubMutation: boolean;
  mergeBaseSha: string;
  headSha: string;
  testFiles: string[];
  prodFiles: string[];
  headGreenOutput: string;
  revertedRedExitCode: number | null;
  revertedRedOutput: string;
}

const COMPILE_OR_MISSING_SYMBOL_PATTERNS = [
  /\bTS(?:2304|2305|2307|2339|2551|2724):/,
  /SyntaxError:\s+The requested module .* does not provide an export named/i,
  /Error \[ERR_MODULE_NOT_FOUND\]/i,
  /Cannot find module ['"][^'"]+['"]/i,
  /ImportError:\s+cannot import name/i,
  /ModuleNotFoundError:\s+No module named/i,
  /\bundefined:\s+[A-Za-z_][A-Za-z0-9_]*/,
  /error\[E0425\]:\s+cannot find (?:value|function|type)/i,
  /error\[E0432\]:\s+unresolved import/i,
] as const;

export function isCompileOrMissingSymbolFailure(output: string): boolean {
  return COMPILE_OR_MISSING_SYMBOL_PATTERNS.some((re) => re.test(output));
}

/**
 * Anvil Gate G3 — Deterministic Mechanical Revert-to-Red Verifier.
 * Physically reverts non-test production files to `merge-base` inside the Crucible sandbox,
 * executes the candidate's changed test files, and rejects tautological tests that stay green.
 */
export class RevertToRedVerifier {
  private readonly supervisor: ProcessGroupSupervisor;

  public constructor(supervisor = new ProcessGroupSupervisor()) {
    this.supervisor = supervisor;
  }

  public async run(input: RunGateG3Input): Promise<GateG3Result> {
    const taskKind = input.taskKind ?? "bugfix";
    const testTimeoutMs = input.testTimeoutMs ?? 60_000;

    const initialStatus = runGitInWorktree(input.worktreePath, ["status", "--porcelain"]).trim();
    if (initialStatus.length > 0) {
      throw new FailClosedError(
        "SUBSYSTEM_INVARIANT_VIOLATION",
        `RevertToRedVerifier requires a clean worktree before running; found:\n${initialStatus}`,
      );
    }

    const headSha = runGitInWorktree(input.worktreePath, ["rev-parse", "HEAD"]).trim();
    const mergeBaseSha = resolveMergeBase(input.worktreePath, input.baseRefOrSha, headSha);
    const changed: ChangedFileEntry[] = listChangedFilesSinceBase(
      input.worktreePath,
      mergeBaseSha,
      headSha,
    );

    const testGlobs = input.manifest.boundaries.test_globs;
    const testFiles: string[] = [];
    const prodEntries: ChangedFileEntry[] = [];

    for (const entry of changed) {
      if (matchesAnyGlob(entry.path, testGlobs)) {
        if (entry.status !== "D") {
          testFiles.push(entry.path);
        }
      } else {
        prodEntries.push(entry);
      }
    }

    const prodFiles = prodEntries.map((e) => e.path);

    if (prodEntries.length === 0) {
      return {
        gate: "G3",
        passed: true,
        verdict: "SKIPPED_NO_PROD_CHANGES",
        requiresReviewerBodyStubMutation: false,
        mergeBaseSha,
        headSha,
        testFiles,
        prodFiles,
        headGreenOutput: "",
        revertedRedExitCode: null,
        revertedRedOutput: "",
      };
    }

    if (testFiles.length === 0) {
      if (taskKind === "docs-only") {
        return {
          gate: "G3",
          passed: true,
          verdict: "SKIPPED_NO_PROD_CHANGES",
          requiresReviewerBodyStubMutation: false,
          mergeBaseSha,
          headSha,
          testFiles: [],
          prodFiles,
          headGreenOutput: "",
          revertedRedExitCode: null,
          revertedRedOutput: "",
        };
      }
      return {
        gate: "G3",
        passed: false,
        verdict: "MISSING_TEST_FILES",
        requiresReviewerBodyStubMutation: false,
        mergeBaseSha,
        headSha,
        testFiles: [],
        prodFiles,
        headGreenOutput: "",
        revertedRedExitCode: null,
        revertedRedOutput: "",
      };
    }

    const argv = expandTargetedTestArgv(
      input.manifest.verification.targeted_test_cmd,
      testFiles,
    );

    // Step A: Verify changed testFiles PASS at HEAD (Green).
    const headRun = await this.supervisor.run({
      command: argv.command,
      args: argv.args,
      cwd: input.worktreePath,
      env: input.sandboxEnv,
      timeoutMs: testTimeoutMs,
    });
    const headGreenOutput = `${headRun.stdout}\n${headRun.stderr}`.trim();

    if (headRun.timedOut || headRun.exitCode !== 0) {
      return {
        gate: "G3",
        passed: false,
        verdict: "FAILED_AT_HEAD_NOT_GREEN",
        requiresReviewerBodyStubMutation: false,
        mergeBaseSha,
        headSha,
        testFiles,
        prodFiles,
        headGreenOutput,
        revertedRedExitCode: null,
        revertedRedOutput: "",
      };
    }

    // Step B & C: Physically revert prodEntries to `mergeBaseSha` while keeping `testFiles` from `HEAD`.
    let revertedExitCode: number | null = null;
    let revertedOutput = "";
    let revertedTimedOut = false;

    try {
      const pathsExistingAtBase = new Set<string>();
      const pathsAddedAfterBase: string[] = [];

      for (const entry of prodEntries) {
        if (entry.status === "A" || entry.status === "C") {
          pathsAddedAfterBase.push(entry.path);
        } else if (entry.status === "R") {
          pathsAddedAfterBase.push(entry.path);
          if (entry.previousPath) {
            pathsExistingAtBase.add(entry.previousPath);
          }
        } else {
          pathsExistingAtBase.add(entry.path);
        }
      }

      for (const addedRel of pathsAddedAfterBase) {
        const absAdded = path.join(input.worktreePath, addedRel);
        if (fs.existsSync(absAdded)) {
          fs.rmSync(absAdded, { force: true });
        }
      }

      if (pathsExistingAtBase.size > 0) {
        runGitInWorktree(input.worktreePath, [
          "checkout",
          mergeBaseSha,
          "--",
          ...pathsExistingAtBase,
        ]);
      }

      const redRun = await this.supervisor.run({
        command: argv.command,
        args: argv.args,
        cwd: input.worktreePath,
        env: input.sandboxEnv,
        timeoutMs: testTimeoutMs,
      });

      revertedExitCode = redRun.exitCode;
      revertedTimedOut = redRun.timedOut;
      revertedOutput = `${redRun.stdout}\n${redRun.stderr}`.trim();
    } finally {
      // Step D: Restore HEAD deterministically and assert zero leftover dirty state.
      runGitInWorktree(input.worktreePath, ["reset", "--hard", headSha]);
      runGitInWorktree(input.worktreePath, ["clean", "-fd"]);

      const restoredHead = runGitInWorktree(input.worktreePath, ["rev-parse", "HEAD"]).trim();
      const restoredStatus = runGitInWorktree(input.worktreePath, [
        "status",
        "--porcelain",
      ]).trim();

      if (restoredHead !== headSha || restoredStatus.length > 0) {
        throw new FailClosedError(
          "SUBSYSTEM_INVARIANT_VIOLATION",
          `RevertToRedVerifier failed to restore clean HEAD (${headSha}) in "${input.worktreePath}"`,
          { details: { expectedHead: headSha, restoredHead, restoredStatus } },
        );
      }
    }

    if (revertedTimedOut) {
      return {
        gate: "G3",
        passed: false,
        verdict: "PRE_FIX_TEST_TIMED_OUT",
        requiresReviewerBodyStubMutation: false,
        mergeBaseSha,
        headSha,
        testFiles,
        prodFiles,
        headGreenOutput,
        revertedRedExitCode: revertedExitCode,
        revertedRedOutput: revertedOutput,
      };
    }

    if (revertedExitCode === 0) {
      return {
        gate: "G3",
        passed: false,
        verdict: "TAUTOLOGICAL_TEST_STAYED_GREEN",
        requiresReviewerBodyStubMutation: false,
        mergeBaseSha,
        headSha,
        testFiles,
        prodFiles,
        headGreenOutput,
        revertedRedExitCode: 0,
        revertedRedOutput: revertedOutput,
      };
    }

    if (isCompileOrMissingSymbolFailure(revertedOutput)) {
      if (taskKind === "bugfix") {
        return {
          gate: "G3",
          passed: false,
          verdict: "COMPILE_ERROR_ON_BUGFIX_NOT_RUNTIME_RED",
          requiresReviewerBodyStubMutation: false,
          mergeBaseSha,
          headSha,
          testFiles,
          prodFiles,
          headGreenOutput,
          revertedRedExitCode: revertedExitCode,
          revertedRedOutput: revertedOutput,
        };
      }

      return {
        gate: "G3",
        passed: true,
        verdict: "PASSED_COMPILE_RED_NEW_SYMBOL",
        requiresReviewerBodyStubMutation: true,
        mergeBaseSha,
        headSha,
        testFiles,
        prodFiles,
        headGreenOutput,
        revertedRedExitCode: revertedExitCode,
        revertedRedOutput: revertedOutput,
      };
    }

    return {
      gate: "G3",
      passed: true,
      verdict: "PASSED_RUNTIME_RED_TO_GREEN",
      requiresReviewerBodyStubMutation: false,
      mergeBaseSha,
      headSha,
      testFiles,
      prodFiles,
      headGreenOutput,
      revertedRedExitCode: revertedExitCode,
      revertedRedOutput: revertedOutput,
    };
  }
}
