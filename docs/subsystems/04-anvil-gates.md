# Subsystem 4: Anvil Mechanical Gates `G1–G4` (`@foundry/anvil-gates`)

## 1. Responsibility & Architectural Boundary

`packages/anvil-gates` (`@foundry/anvil-gates`) executes four zero-LLM deterministic verification gates inside an isolated Crucible worktree before any candidate commit consumes Adversarial Reviewer tokens or enters merge/release promotion.

- **Package**: `@foundry/anvil-gates` (`packages/anvil-gates/src/index.ts`)
- **Allowed `@foundry/*` Dependencies**: `["@foundry/contracts", "@foundry/crucible-sandbox"]`

## 2. The Four Mechanical Gates & Exported Symbols

| Gate / Module | Primary Symbols | Mechanical Invariant |
| :--- | :--- | :--- |
| **`G1` Scope, Dirty-Tree & Harm-First Fence** (`packages/anvil-gates/src/gate-g1-harm-first.ts`) | `HarmFirstScanner`, `GateG1Result` | Inspects `git status --porcelain` and `merge-base..HEAD` diffs; halts with `parkForHumanDecision: true` on ungranted `harm_redline_globs`, `preinstall`/`postinstall` lifecycle hooks, or credential/exfil patterns; blocks out-of-scope deletions (`UNRELATED_FILE_DELETION`) and missing owning subsystem doc updates (`SUBSYSTEM_DOC_DRIFT`); computes `touchedUiGlobs` for Role 5 routing. |
| **`G2` Zero-Leakage & Cartridge Die Guard** (`packages/anvil-gates/src/gate-g2-zero-leakage.ts`) | `ZeroLeakageAndDieGate`, `scanCandidateBufferForLeaks` | Scans added/modified files for binary document headers (`PK\x03\x04`, `%PDF-`, `D0 CF 11 E0`, `1F 8B 08`), credentials/PATs/PEMs/JWTs, personal OS paths, private IPs, and non-synthetic emails (failing closed on unreadable files), then runs `manifest.verification.guards_cmd` inside a `< 5s` process-group budget. |
| **`G3` Mechanical Revert-to-Red Verifier** (`packages/anvil-gates/src/gate-g3-revert-to-red.ts`) | `RevertToRedVerifier`, `isCompileOrMissingSymbolFailure` | Partitions `merge-base..HEAD` into `testFiles` (`manifest.boundaries.test_globs`) and `prodFiles`; verifies `testFiles` pass at `HEAD`, physically reverts `prodFiles` to `merge-base` (removing newly added `prodFiles` and checking out existing ones), re-runs `testFiles`, rejects tautological always-green tests (`TAUTOLOGICAL_TEST_STAYED_GREEN`) and bugfix compile-only failures (`COMPILE_ERROR_ON_BUGFIX_NOT_RUNTIME_RED`), flags net-new symbol exports (`PASSED_COMPILE_RED_NEW_SYMBOL`, `requiresReviewerBodyStubMutation: true`), and restores clean `HEAD` in `finally`. |
| **`G4` Commit Audit Ledger Validator** (`packages/anvil-gates/src/gate-g4-commit-ledger.ts` & `scripts/guard-commit.mjs`) | `CommitLedgerGate`, `verifyCommitAuditLedgerMessage` | Extracts `git log -n 1 --format=%B HEAD` and validates Conventional Commit headers and ordered `Before-fix reproduction`, `Verified` (`Revert-to-Red check:` or `Broken-by-hand check:`), and `Not run:` sections via `parseCommitAuditLedger` (invoked both inside Crucible sandboxes and pre-push/CI via `pnpm guard:commit`). |
| **Sequential Pipeline** (`packages/anvil-gates/src/anvil-pipeline.ts`) | `AnvilGatePipeline` | Executes `G1 -> G2 -> G3 -> G4` with deterministic short-circuiting and structured gate diagnostics. |

## 3. Verification

```bash
pnpm guard:oss
pnpm typecheck
pnpm vitest run packages/anvil-gates
```
