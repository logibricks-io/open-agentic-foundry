# Subsystem 2: Persistent State & Lease Fencing (`@foundry/state-store`)

## 1. Responsibility & Architectural Boundary

`packages/state-store` (`@foundry/state-store`) manages the durable control-plane state machine in a local **SQLite WAL** database (`node:sqlite` `DatabaseSync`), enforcing monotonic fencing-token lease guards, crash recovery of expired worker leases, non-blocking human decision persistence, and an append-only hash-chained audit ledger.

- **Package**: `@foundry/state-store` (`packages/state-store/src/index.ts`)
- **Allowed `@foundry/*` Dependencies**: `["@foundry/contracts"]`

## 2. Owned Tables & Invariants (`packages/state-store/src/schema.ts`)

| Table | Purpose & Mechanical Invariant |
| :--- | :--- |
| `schema_migrations` | Rejects databases created by unknown future schema versions (`UNKNOWN_STATE_STORE_FAILURE`). |
| `projects` & `paired_capsules` | Stores validated `CartridgeManifest` JSON, bare mirror locations, and cross-repo paired task capsules (`createPairedCapsule`, `getPairedCapsule`, `updatePairedCapsuleStatus`). |
| `tasks` | Stores the 13-state task lifecycle, priority queue index `(state, priority ASC, created_at ASC)`, candidate/reviewed/merged commit SHAs, and granted redline globs. |
| `lease_sequences` & `leases` | Issues strictly monotonic `fencing_token` integers per `resource_key` across releases, expirations, and daemon restarts. Live leases (`expires_at_ms > clock.nowMs()`) are never preempted. |
| `decision_tickets`, `decision_resolutions`, `webhook_deliveries` | Persists HMAC-signed `DecisionTicket` records, `webhook_deliveries` replay-prevention IDs, and `hmac_verified = 1` human resolutions. |
| `release_ledger` | Tracks channel artifacts (`edge`, `rc`, `stable`), SHA-256 digests, and soak timestamps. |
| `audit_events` | Append-only SHA-256 hash-chained ledger (`prev_hash` → `event_hash`) protected by `BEFORE UPDATE` and `BEFORE DELETE` SQLite `RAISE(ABORT, ...)` triggers. |

## 3. Primary Symbols & Runtime Semantics (`packages/state-store/src/state-store.ts`)

- **`FoundryStateStore`**:
  - Configures `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;` and runs `PRAGMA quick_check(1)` on open.
  - **Fail-Closed Corruption Recovery**: If an existing file fails the 16-byte SQLite header check or integrity check, `FoundryStateStore` copies the untouched file to `<dbPath>.corrupt.<timestamp>.bak` and throws `FailClosedError("UNKNOWN_STATE_STORE_FAILURE")`.
  - **`acquireLease` / `heartbeatLease` / `releaseLease` / `transitionTaskState`**: Every task state mutation runs inside `BEGIN IMMEDIATE` and checks `leases.resource_key = 'task:' || taskId AND fencing_token = ? AND expires_at_ms > nowMs`, failing closed with `STALE_FENCING_TOKEN` if a lease expired or was reclaimed.
  - **`claimNextQueuedTask` & `claimNextResumableTask`**: Atomically claims the highest-priority unleased `QUEUED` task (advancing to `TRIAGING`) or unleased resumed in-flight task (e.g., `ANVIL_GATING`, `IMPLEMENTING`, `REVIEWING`, `READY_TO_MERGE` unlocked after `AWAITING_HUMAN` webhook resolution) under a new monotonic `fencing_token`.
  - **`upsertProject`, `getProject` & `listProjects`**: Persists and enumerates registered `CartridgeManifest` cartridges and their bare mirror paths for CLI, orchestrator, and Workbench Cockpit discovery.
  - **`parkTaskForDecision` & `resolveDecisionTicket`**: Atomically parks a task into `AWAITING_HUMAN` while deleting its compute slot leases (`slot:light:*`, `slot:heavy:*`) in the same transaction; upon resolution, rejects duplicate `delivery_id` (`REPLAY_DETECTED`), expired TTL (`TICKET_EXPIRED`), or mismatched `reviewed_head_sha` (`STALE_HEAD_SHA`).
  - **`recoverExpiredLeases`**: Scans `expires_at_ms <= nowMs`, advances `lease_sequences` to fence out zombie workers before invoking `reapProcessGroup(pgid)` and `inspectWorktree(worktreePath)`, and preserves committed non-idempotent task states untouched.

## 4. Verification

```bash
pnpm guard:oss
pnpm typecheck
pnpm vitest run packages/state-store
```
