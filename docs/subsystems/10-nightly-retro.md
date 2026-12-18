# Subsystem 10: Nightly Retro & Four-Stage Rule Flywheel (`@foundry/orchestrator/retro`)

## 1. Responsibility & Architectural Boundary

`packages/orchestrator/src/retro/nightly-retro-auditor.ts` implements Role 7's deterministic rule-hardening flywheel, advancing the `LESSONS.md` (`Spark`) cursor, counting distinct UTC calendar days per recurring defect pattern, and promoting `Seen >= 3×` lessons permanently into `docs/code-standards.md` (`Alloy`).

- **Module**: `packages/orchestrator/src/retro/nightly-retro-auditor.ts` (exported via `@foundry/orchestrator`)

## 2. Primary Symbols & Escalation Invariants

- **`NightlyRetroAuditor`**:
  - **`auditAndPromote` / `applyToWorkspaceFiles`**: Fails closed on empty or unreadable `LESSONS.md` / `docs/code-standards.md` files (`PARSE_FAILURE` / `UNKNOWN_READ_FAILURE`) and validates `YYYY-MM-DD` UTC dates.
  - Deduplicates incidents occurring on the same UTC date so same-day retries never falsely trip the 3-day escalation threshold, parsing contiguous bullet blocks (`- Seen: N× (...)` or `Nx (...)`) without spanning across blank lines.
  - Once a Spark accumulates `>= 3` distinct UTC dates (`escalationDayThreshold = 3`) and is not yet present in `docs/code-standards.md`, appends a structured Alloy verification rule row under `## 4. Auto-Promoted Alloy Rules (3-Strike Escalations)` and updates `<!-- reviewed-through: ... -->`.

## 3. Verification

```bash
pnpm vitest run packages/orchestrator
```
