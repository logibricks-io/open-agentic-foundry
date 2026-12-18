# Subsystem 9: Staged Soak Release Promoter (`@foundry/orchestrator/release`)

## 1. Responsibility & Architectural Boundary

`packages/orchestrator/src/release/soak-promoter.ts` implements Role 6's fenced merge closer and multi-channel staged soak release state machine (`edge` → `rc` → `stable`).

- **Module**: `packages/orchestrator/src/release/soak-promoter.ts` (exported via `@foundry/orchestrator`)

## 2. Primary Symbols & Release Invariants

- **`StagedSoakReleasePromoter`**:
  - **`fencedMergeAndReap`**: Verifies clean worktree status, enforces `worktree HEAD === expectedReviewedSha` (`--match-head-commit`, throwing `STALE_HEAD_SHA` on drift), detects concurrent `default_branch` advancement (`REBASE_REQUIRED`), executes atomic compare-and-swap `git update-ref refs/heads/<branch> <reviewedSha> <expectedBaseMainSha>`, transitions task to `MERGED`, and reaps the Crucible worktree in `verified-merged` mode.
  - **`initiatePostMergeRelease`, `evaluateSoakTick`, & `runScheduledSoakTick`**: Publishes `auto_publish_on_merge` channels, records `release_ledger` SHA-256 artifacts in `@foundry/state-store`, acquires short-lived per-tick leases across 24h–72h windows, promotes sequentially across `auto_promote_from` channels once `clock.nowMs() >= Date.parse(soakExpiresAt)` (supporting authorized `urgentBypassApproved`), and aborts immediately into `FAILED` with a structured `DegradationAlertIssue` if any active regression label matches `abort_on_regression_labels`.

## 3. Verification

```bash
pnpm vitest run packages/orchestrator
```
