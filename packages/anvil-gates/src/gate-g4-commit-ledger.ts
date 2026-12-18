import {
  type CommitAuditLedger,
  FailClosedError,
  parseCommitAuditLedger,
} from "@foundry/contracts";
import { runGitInWorktree } from "./git-diff.js";

export interface RunGateG4Input {
  worktreePath: string;
  headRefOrSha?: string;
}

export interface GateG4Result {
  gate: "G4";
  passed: boolean;
  headSha: string;
  rawMessage: string;
  ledger: CommitAuditLedger | null;
  errorDetail: string | null;
}

export class CommitLedgerGate {
  public run(input: RunGateG4Input): GateG4Result {
    const headRef = input.headRefOrSha ?? "HEAD";
    const headSha = runGitInWorktree(input.worktreePath, ["rev-parse", headRef]).trim();
    const rawMessage = runGitInWorktree(input.worktreePath, [
      "log",
      "-n",
      "1",
      "--format=%B",
      headSha,
    ]);

    try {
      const ledger = parseCommitAuditLedger(rawMessage);
      return {
        gate: "G4",
        passed: true,
        headSha,
        rawMessage,
        ledger,
        errorDetail: null,
      };
    } catch (err) {
      const detail =
        err instanceof FailClosedError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      return {
        gate: "G4",
        passed: false,
        headSha,
        rawMessage,
        ledger: null,
        errorDetail: detail,
      };
    }
  }
}
