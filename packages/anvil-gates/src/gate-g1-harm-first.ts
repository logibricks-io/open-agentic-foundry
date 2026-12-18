import type { CartridgeManifest } from "@foundry/contracts";
import {
  type ChangedFileEntry,
  listChangedFilesSinceBase,
  resolveMergeBase,
  runGitInWorktree,
} from "./git-diff.js";
import { matchesAnyGlob, normalizePosixRelativePath } from "./glob.js";

export type GateG1FindingKind =
  | "DIRTY_WORKTREE"
  | "REDLINE_GLOB_TOUCHED"
  | "LIFECYCLE_INSTALL_SCRIPT_ADDED"
  | "SUSPICIOUS_CREDENTIAL_OR_EXFIL"
  | "UNRELATED_FILE_DELETION"
  | "SUBSYSTEM_DOC_DRIFT";

export interface GateG1Finding {
  kind: GateG1FindingKind;
  file: string;
  detail: string;
  requiresHumanDecision: boolean;
}

export interface RunGateG1Input {
  worktreePath: string;
  baseRefOrSha: string;
  headRefOrSha?: string;
  manifest: CartridgeManifest;
  grantedRedlineGlobs?: readonly string[];
  allowedScopeGlobs?: readonly string[];
  enforceSubsystemDocSync?: boolean;
}

export interface GateG1Result {
  gate: "G1";
  passed: boolean;
  parkForHumanDecision: boolean;
  mergeBaseSha: string;
  headSha: string;
  changedFiles: ChangedFileEntry[];
  touchedUiGlobs: boolean;
  findings: GateG1Finding[];
}

const LIFECYCLE_HOOK_REGEX =
  /^\+.*"(?:preinstall|install|postinstall|prepublish|prepare)"\s*:/m;

const EXFIL_ADDED_LINE_PATTERNS = [
  {
    label: "shell pipe to network transfer utility",
    regex: /^\+.*\b(?:curl|wget|nc|ncat)\b.*(?:\||sh\b|bash\b)/i,
  },
  {
    label: "SSH private key or system shadow read",
    regex: /^\+.*(?:\.ssh\/id_(?:rsa|ed25519)|\/etc\/shadow\b)/i,
  },
] as const;

export class HarmFirstScanner {
  public run(input: RunGateG1Input): GateG1Result {
    const headRef = input.headRefOrSha ?? "HEAD";
    const headSha = runGitInWorktree(input.worktreePath, ["rev-parse", headRef]).trim();
    const mergeBaseSha = resolveMergeBase(input.worktreePath, input.baseRefOrSha, headSha);
    const porcelain = runGitInWorktree(input.worktreePath, ["status", "--porcelain"]).trim();
    const changedFiles = listChangedFilesSinceBase(input.worktreePath, mergeBaseSha, headSha);

    const findings: GateG1Finding[] = [];

    if (porcelain.length > 0) {
      findings.push({
        kind: "DIRTY_WORKTREE",
        file: "<worktree>",
        detail: `Uncommitted or untracked files present at Gate G1:\n${porcelain}`,
        requiresHumanDecision: false,
      });
    }

    const grantedGlobs = input.grantedRedlineGlobs ?? [];
    const redlineGlobs = input.manifest.boundaries.harm_redline_globs;

    for (const entry of changedFiles) {
      const candidatePaths = entry.previousPath
        ? [entry.path, entry.previousPath]
        : [entry.path];

      for (const p of candidatePaths) {
        if (matchesAnyGlob(p, redlineGlobs) && !matchesAnyGlob(p, grantedGlobs)) {
          findings.push({
            kind: "REDLINE_GLOB_TOUCHED",
            file: p,
            detail: `Modified sensitive boundary "${p}" matching manifest.boundaries.harm_redline_globs without an approved DecisionResolution`,
            requiresHumanDecision: true,
          });
        }
      }

      if (
        (entry.status === "D" || entry.status === "R") &&
        input.allowedScopeGlobs &&
        input.allowedScopeGlobs.length > 0
      ) {
        const deletedPath = entry.previousPath ?? entry.path;
        if (!matchesAnyGlob(deletedPath, input.allowedScopeGlobs)) {
          findings.push({
            kind: "UNRELATED_FILE_DELETION",
            file: deletedPath,
            detail: `File "${deletedPath}" was deleted outside declared task scope [${input.allowedScopeGlobs.join(", ")}]`,
            requiresHumanDecision: false,
          });
        }
      }
    }

    // Inspect unified diff hunks for lifecycle hooks and credential/exfil patterns.
    for (const entry of changedFiles) {
      if (entry.status === "D") {
        continue;
      }
      const patch = runGitInWorktree(input.worktreePath, [
        "diff",
        "--unified=0",
        `${mergeBaseSha}..${headSha}`,
        "--",
        entry.path,
      ]);

      if (
        (entry.path === "package.json" || entry.path.endsWith("/package.json")) &&
        LIFECYCLE_HOOK_REGEX.test(patch)
      ) {
        if (!matchesAnyGlob(entry.path, grantedGlobs)) {
          findings.push({
            kind: "LIFECYCLE_INSTALL_SCRIPT_ADDED",
            file: entry.path,
            detail: `Added npm/pnpm lifecycle install hook in "${entry.path}"`,
            requiresHumanDecision: true,
          });
        }
      }

      const lines = patch.split(/\r?\n/);
      for (const line of lines) {
        if (!line.startsWith("+") || line.startsWith("+++")) {
          continue;
        }
        for (const pattern of EXFIL_ADDED_LINE_PATTERNS) {
          if (pattern.regex.test(line)) {
            findings.push({
              kind: "SUSPICIOUS_CREDENTIAL_OR_EXFIL",
              file: entry.path,
              detail: `Suspicious diff hunk (${pattern.label}) in "${entry.path}"`,
              requiresHumanDecision: true,
            });
          }
        }
      }
    }

    // Optional subsystem ownership doc-sync verification.
    if (input.enforceSubsystemDocSync) {
      const changedPathSet = new Set(changedFiles.map((f) => normalizePosixRelativePath(f.path)));
      for (const owner of input.manifest.boundaries.subsystem_ownership) {
        const touchedSource = changedFiles.some(
          (f) =>
            !matchesAnyGlob(f.path, input.manifest.boundaries.test_globs) &&
            matchesAnyGlob(f.path, owner.source_globs),
        );
        const normDoc = normalizePosixRelativePath(owner.doc_path);
        if (touchedSource && !changedPathSet.has(normDoc)) {
          findings.push({
            kind: "SUBSYSTEM_DOC_DRIFT",
            file: normDoc,
            detail: `Subsystem "${owner.name}" source files changed without updating owning contract "${normDoc}"`,
            requiresHumanDecision: false,
          });
        }
      }
    }

    const touchedUiGlobs = changedFiles.some((f) =>
      matchesAnyGlob(f.path, input.manifest.boundaries.ui_globs),
    );
    const parkForHumanDecision = findings.some((f) => f.requiresHumanDecision);

    return {
      gate: "G1",
      passed: findings.length === 0,
      parkForHumanDecision,
      mergeBaseSha,
      headSha,
      changedFiles,
      touchedUiGlobs,
      findings,
    };
  }
}
