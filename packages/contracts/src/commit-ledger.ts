import { z } from "zod";
import { FailClosedError } from "./errors.js";

export const COMMIT_TYPES = [
  "feat",
  "fix",
  "refactor",
  "perf",
  "test",
  "docs",
  "chore",
  "build",
  "ci",
  "revert",
] as const;

export const CommitTypeSchema = z.enum(COMMIT_TYPES);
export type CommitType = z.infer<typeof CommitTypeSchema>;

const SUBJECT_HEADER_REGEX =
  /^(feat|fix|refactor|perf|test|docs|chore|build|ci|revert)(?:\(([a-z0-9._/-]+)\))?(!)?: (.{5,120})$/;

const FORBIDDEN_SUBJECT_WORDS_REGEX = /\b(?:wip|todo|fixme|xxx)\b|^(?:fixup!|squash!)/i;

const UNEXPANDED_PLACEHOLDER_REGEX =
  /\{\{[^{}\r\n]+\}\}|<(?:type|scope|sha|test name|host|exact failure summary|packages run whole|duration)>/i;

export const CommitAuditLedgerSchema = z
  .object({
    type: CommitTypeSchema,
    scope: z.string().min(1).max(64).nullable(),
    breaking: z.boolean(),
    subject: z.string().min(5).max(120),
    summary: z.string().min(10).max(2000),
    before_fix_header: z.string().min(1),
    before_fix_items: z.array(z.string().min(1)).min(1),
    verified_header: z.string().min(1),
    verified_items: z.array(z.string().min(1)).min(1),
    revert_to_red_evidence: z.string().min(5),
    not_run: z.string().min(3),
  })
  .strict();

export type CommitAuditLedger = z.infer<typeof CommitAuditLedgerSchema>;

/**
 * Deterministically parses and validates a commit message against Gate G4 (`CommitAuditLedger`).
 */
export function parseCommitAuditLedger(commitMessage: string): CommitAuditLedger {
  const normalized = commitMessage.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    throw new FailClosedError("PARSE_FAILURE", "Commit message is empty");
  }

  if (UNEXPANDED_PLACEHOLDER_REGEX.test(normalized)) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      "Commit message contains unexpanded template placeholder tokens",
    );
  }

  const lines = normalized.split("\n");
  const headerLine = lines[0] ?? "";
  if ((lines[1] ?? "").trim().length !== 0) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      "Commit header must be a single line followed by a blank line",
    );
  }

  const headerMatch = SUBJECT_HEADER_REGEX.exec(headerLine);
  if (!headerMatch) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      `Commit subject "${headerLine}" does not match Conventional Commits (<type>(<scope>): <subject>)`,
    );
  }

  const rawType = headerMatch[1] as CommitType;
  const scope = headerMatch[2] ?? null;
  const breaking = headerMatch[3] === "!";
  const subject = (headerMatch[4] ?? "").trim();

  if (FORBIDDEN_SUBJECT_WORDS_REGEX.test(subject) || FORBIDDEN_SUBJECT_WORDS_REGEX.test(headerLine)) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      `Commit subject "${headerLine}" contains forbidden draft token (wip/todo/fixup!/squash!)`,
    );
  }

  const bodyLines = lines.slice(2);
  const beforeIdx = bodyLines.findIndex((l) => /^Before-fix reproduction\b.*:/i.test(l.trim()));
  const verifiedIdx = bodyLines.findIndex((l) => /^Verified\b.*:/i.test(l.trim()));
  const notRunIdx = bodyLines.findIndex((l) => /^Not run:/i.test(l.trim()));

  if (beforeIdx === -1 || verifiedIdx === -1 || notRunIdx === -1) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      'Commit body must include "Before-fix reproduction:", "Verified:", and "Not run:" sections',
    );
  }

  if (!(beforeIdx < verifiedIdx && verifiedIdx < notRunIdx)) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      'Commit audit sections must appear in order: summary -> "Before-fix reproduction" -> "Verified" -> "Not run:"',
    );
  }

  const summary = bodyLines.slice(0, beforeIdx).join("\n").trim();
  const beforeFixHeader = (bodyLines[beforeIdx] ?? "").trim();
  const beforeFixItems = bodyLines
    .slice(beforeIdx + 1, verifiedIdx)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2).trim());

  const verifiedHeader = (bodyLines[verifiedIdx] ?? "").trim();
  const verifiedItems = bodyLines
    .slice(verifiedIdx + 1, notRunIdx)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2).trim());

  const revertLine = verifiedItems.find((item) =>
    /^(?:Revert-to-Red|Broken-by-hand)\s+check:/i.test(item),
  );
  if (!revertLine) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      'Verified section must contain a "- Revert-to-Red check: ..." or "- Broken-by-hand check: ..." item',
    );
  }
  const revertEvidence = revertLine
    .replace(/^(?:Revert-to-Red|Broken-by-hand)\s+check:\s*/i, "")
    .trim();

  const notRunRaw = bodyLines
    .slice(notRunIdx)
    .join(" ")
    .replace(/^Not run:\s*/i, "")
    .trim();

  const candidate = {
    type: rawType,
    scope,
    breaking,
    subject,
    summary,
    before_fix_header: beforeFixHeader,
    before_fix_items: beforeFixItems,
    verified_header: verifiedHeader,
    verified_items: verifiedItems,
    revert_to_red_evidence: revertEvidence,
    not_run: notRunRaw,
  };

  const parsed = CommitAuditLedgerSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new FailClosedError(
      "SCHEMA_INVALID",
      `Invalid CommitAuditLedger: ${parsed.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
      { details: { issues: parsed.error.issues } },
    );
  }

  return parsed.data;
}

export function formatCommitAuditLedger(ledger: CommitAuditLedger): string {
  const validated = CommitAuditLedgerSchema.parse(ledger);
  const scopeSegment = validated.scope ? `(${validated.scope})` : "";
  const bang = validated.breaking ? "!" : "";
  return [
    `${validated.type}${scopeSegment}${bang}: ${validated.subject}`,
    "",
    validated.summary,
    "",
    validated.before_fix_header,
    ...validated.before_fix_items.map((item) => `- ${item}`),
    "",
    validated.verified_header,
    ...validated.verified_items.map((item) => `- ${item}`),
    "",
    `Not run: ${validated.not_run}`,
  ].join("\n");
}
