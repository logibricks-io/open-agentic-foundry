#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function verifyCommitAuditLedgerMessage(commitMessage) {
  const contractsEntry = pathToFileURL(
    path.join(REPO_ROOT, "packages/contracts/dist/index.js"),
  ).href;
  const { parseCommitAuditLedger } = await import(contractsEntry);
  return parseCommitAuditLedger(commitMessage);
}

async function main() {
  const ref = process.argv[2] || "HEAD";
  const msg = execFileSync("git", ["log", "-1", "--format=%B", ref], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const parsed = await verifyCommitAuditLedgerMessage(msg);
  process.stdout.write(
    `[guard:commit] OK — ${parsed.type}${parsed.scope ? `(${parsed.scope})` : ""}: ${parsed.subject}\n`,
  );
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[guard:commit] HALT — ${message}\n`);
    process.exit(1);
  });
}
