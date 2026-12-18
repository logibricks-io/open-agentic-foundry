import fs from "node:fs";
import path from "node:path";
import type { CartridgeManifest } from "@foundry/contracts";
import { ProcessGroupSupervisor } from "@foundry/crucible-sandbox";
import { type ChangedFileEntry, listChangedFilesSinceBase, resolveMergeBase } from "./git-diff.js";

export interface GateG2Violation {
  file: string;
  line: number;
  rule: string;
  detail: string;
}

export interface RunGateG2Input {
  worktreePath: string;
  baseRefOrSha: string;
  headRefOrSha?: string;
  manifest: CartridgeManifest;
  sandboxEnv?: Readonly<Record<string, string>>;
  runCartridgeGuardsCmd?: boolean;
  guardsTimeoutMs?: number;
  allowedEmailDomains?: readonly string[];
}

export interface GateG2Result {
  gate: "G2";
  passed: boolean;
  violations: GateG2Violation[];
  guardsCmdExecuted: boolean;
  guardsCmdExitCode: number | null;
  guardsCmdOutput: string;
}

const DEFAULT_ALLOWED_EMAIL_DOMAINS = new Set([
  "logibricks.ai",
  "logibricks.io",
  "example.com",
  "example.org",
  "example.net",
  "acme.test",
  "acme-org.example",
  "users.noreply.github.com",
  "localhost",
]);

const ALLOWED_PATH_PLACEHOLDERS = new Set([
  "<username>",
  "<user>",
  "<name>",
  "<developer>",
  "<os-user>",
]);

const BINARY_MAGIC_HEADERS = [
  { label: "ZIP/OOXML archive (PK\\x03\\x04)", bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04]) },
  { label: "PDF document (%PDF-)", bytes: Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]) },
  {
    label: "OLE2 Office document (D0 CF 11 E0)",
    bytes: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  },
  { label: "GZIP archive (1F 8B 08)", bytes: Buffer.from([0x1f, 0x8b, 0x08]) },
] as const;

const SECRET_REGEXES = [
  {
    rule: "SECRET_OPENAI_OR_SK_KEY",
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    rule: "SECRET_GITHUB_PAT",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
  },
  {
    rule: "SECRET_AWS_ACCESS_KEY",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    rule: "SECRET_GOOGLE_API_KEY",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    rule: "SECRET_SLACK_TOKEN",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{20,}\b/g,
  },
  {
    rule: "SECRET_PEM_PRIVATE_KEY",
    regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  },
  {
    rule: "SECRET_SIGNED_JWT",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g,
  },
] as const;

const POSIX_USER_PATH_REGEX =
  /(?:^|[^A-Za-z0-9_])(\/(?:Users|home)\/(<[A-Za-z0-9_-]+>|[A-Za-z0-9._-]{2,}))/g;

const PRIVATE_IP_REGEX =
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.169\.254)\b/g;

const EMAIL_REGEX =
  /(?<![A-Za-z0-9/_.-])([A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}))/g;

export function scanCandidateBufferForLeaks(
  relPath: string,
  buffer: Buffer,
  allowedEmails: ReadonlySet<string> = DEFAULT_ALLOWED_EMAIL_DOMAINS,
): GateG2Violation[] {
  const violations: GateG2Violation[] = [];

  for (const sig of BINARY_MAGIC_HEADERS) {
    if (buffer.length >= sig.bytes.length && buffer.subarray(0, sig.bytes.length).equals(sig.bytes)) {
      violations.push({
        file: relPath,
        line: 1,
        rule: "FORBIDDEN_BINARY_DOCUMENT",
        detail: `Raw binary archive/document header detected: ${sig.label}`,
      });
      return violations;
    }
  }

  if (buffer.includes(0x00)) {
    violations.push({
      file: relPath,
      line: 1,
      rule: "FORBIDDEN_BINARY_BLOB",
      detail: "Unexpected NUL byte in changed source file",
    });
    return violations;
  }

  const lines = buffer.toString("utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const lineNumber = i + 1;

    for (const item of SECRET_REGEXES) {
      item.regex.lastIndex = 0;
      const m = item.regex.exec(line);
      if (m) {
        violations.push({
          file: relPath,
          line: lineNumber,
          rule: item.rule,
          detail: `Secret token pattern detected (${m[0].slice(0, 10)}...)`,
        });
      }
    }

    POSIX_USER_PATH_REGEX.lastIndex = 0;
    let pathMatch = POSIX_USER_PATH_REGEX.exec(line);
    while (pathMatch !== null) {
      const fullPath = pathMatch[1] ?? "";
      const userSeg = (pathMatch[2] ?? "").toLowerCase();
      if (!ALLOWED_PATH_PLACEHOLDERS.has(userSeg)) {
        violations.push({
          file: relPath,
          line: lineNumber,
          rule: "PERSONAL_OS_USER_PATH",
          detail: `Hardcoded personal filesystem path "${fullPath}"`,
        });
      }
      pathMatch = POSIX_USER_PATH_REGEX.exec(line);
    }

    PRIVATE_IP_REGEX.lastIndex = 0;
    const ipMatch = PRIVATE_IP_REGEX.exec(line);
    if (ipMatch) {
      violations.push({
        file: relPath,
        line: lineNumber,
        rule: "PRIVATE_NETWORK_IP",
        detail: `Hardcoded private/metadata IP "${ipMatch[0]}"`,
      });
    }

    EMAIL_REGEX.lastIndex = 0;
    let emailMatch = EMAIL_REGEX.exec(line);
    while (emailMatch !== null) {
      const email = emailMatch[1] ?? "";
      const domain = (emailMatch[2] ?? "").toLowerCase();
      if (!allowedEmails.has(domain)) {
        violations.push({
          file: relPath,
          line: lineNumber,
          rule: "NON_SYNTHETIC_EMAIL",
          detail: `Non-synthetic email address "${email}"`,
        });
      }
      emailMatch = EMAIL_REGEX.exec(line);
    }
  }

  return violations;
}

export class ZeroLeakageAndDieGate {
  private readonly supervisor: ProcessGroupSupervisor;

  public constructor(supervisor = new ProcessGroupSupervisor()) {
    this.supervisor = supervisor;
  }

  public async run(input: RunGateG2Input): Promise<GateG2Result> {
    const headRef = input.headRefOrSha ?? "HEAD";
    const mergeBase = resolveMergeBase(input.worktreePath, input.baseRefOrSha, headRef);
    const changed: ChangedFileEntry[] = listChangedFilesSinceBase(
      input.worktreePath,
      mergeBase,
      headRef,
    );

    const allowedDomains = input.allowedEmailDomains
      ? new Set(input.allowedEmailDomains.map((d) => d.toLowerCase()))
      : DEFAULT_ALLOWED_EMAIL_DOMAINS;

    const violations: GateG2Violation[] = [];

    for (const entry of changed) {
      if (entry.status === "D") {
        continue;
      }
      const absPath = path.join(input.worktreePath, entry.path);
      let buf: Buffer;
      try {
        buf = fs.readFileSync(absPath);
      } catch (err) {
        violations.push({
          file: entry.path,
          line: 1,
          rule: "UNKNOWN_READ_FAILURE",
          detail: `Failed closed: unable to read changed file "${entry.path}" (${String(err)})`,
        });
        continue;
      }
      violations.push(...scanCandidateBufferForLeaks(entry.path, buf, allowedDomains));
    }

    let guardsCmdExecuted = false;
    let guardsCmdExitCode: number | null = null;
    let guardsCmdOutput = "";

    const shouldRunGuards = input.runCartridgeGuardsCmd ?? true;
    if (shouldRunGuards && violations.length === 0) {
      const rawTokens = input.manifest.verification.guards_cmd
        .trim()
        .split(/\s+/)
        .filter((t) => t.length > 0);
      const command = rawTokens[0];
      if (command) {
        guardsCmdExecuted = true;
        const timeoutMs = input.guardsTimeoutMs ?? 5_000;
        const runRes = await this.supervisor.run({
          command,
          args: rawTokens.slice(1),
          cwd: input.worktreePath,
          env: input.sandboxEnv,
          timeoutMs,
        });
        guardsCmdExitCode = runRes.exitCode;
        guardsCmdOutput = `${runRes.stdout}\n${runRes.stderr}`.trim();

        if (runRes.timedOut) {
          violations.push({
            file: "<guards_cmd>",
            line: 1,
            rule: "CARTRIDGE_GUARDS_TIMEOUT",
            detail: `manifest.verification.guards_cmd exceeded ${String(timeoutMs)}ms budget`,
          });
        } else if (runRes.exitCode !== 0) {
          violations.push({
            file: "<guards_cmd>",
            line: 1,
            rule: "CARTRIDGE_GUARDS_FAILED",
            detail: `manifest.verification.guards_cmd exited ${String(runRes.exitCode)}: ${guardsCmdOutput.slice(0, 400)}`,
          });
        }
      }
    }

    return {
      gate: "G2",
      passed: violations.length === 0,
      violations,
      guardsCmdExecuted,
      guardsCmdExitCode,
      guardsCmdOutput,
    };
  }
}
