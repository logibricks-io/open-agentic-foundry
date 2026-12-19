import type { CommitAuditLedger } from "@foundry/contracts";

export function verifyCommitAuditLedgerMessage(
  commitMessage: string,
): Promise<CommitAuditLedger>;
