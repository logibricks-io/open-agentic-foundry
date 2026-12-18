# Subsystem 1: Cartridge Manifest & Core Contracts (`@foundry/contracts`)

## 1. Responsibility & Architectural Boundary

`packages/contracts` (`@foundry/contracts`) is the foundational zero-internal-dependency schema layer of `open-agentic-foundry`. Every persistent record, target repository cartridge manifest, cryptographic human decision ticket, commit audit ledger, and deterministic clock boundary is validated here using **Zod v4** before entering any downstream subsystem.

- **Package**: `@foundry/contracts` (`packages/contracts/src/index.ts`)
- **Allowed `@foundry/*` Dependencies**: `[]` (strict DAG root enforced by `scripts/guard-oss.mjs`)

## 2. Owned Contracts & Exported Symbols

| Module | Primary Symbols | Guarantee |
| :--- | :--- | :--- |
| `packages/contracts/src/errors.ts` | `FailClosedError`, `FailClosedCode` | Enforces the Alloy rule that any failed file read, YAML/JSON parse, schema violation, stale SHA, or unverifiable signature throws a typed error (`UNKNOWN_READ_FAILURE`, `PARSE_FAILURE`, `SCHEMA_INVALID`, `SIGNATURE_INVALID`, etc.) and never coerces to empty defaults. |
| `packages/contracts/src/clock.ts` | `Clock`, `SystemClock`, `FrozenClock` | Eliminates ambient `Date.now()` reads; `FrozenClock` pins tests to `2026-06-15T12:00:00.000Z` (noon UTC) with explicit `advanceMs` and `setIso` midnight-boundary control. |
| `packages/contracts/src/agents.ts` | `AgentDriverIdSchema`, `ModelFamilySchema`, `DEFAULT_DRIVER_MODEL_FAMILY`, `DEFAULT_HOST_ROLE_PAIRING`, `areDriversOrthogonal` | Codifies the heterogeneous CLI target matrix (`claude-code`, `cursor`, `zcode`, `codex`, `antigravity`, `kimi`, `grok`, `copilot`, `openai-compat`) and mechanically rejects same-family adversarial reviewer pairings when `require_orthogonal_family: true`. |
| `packages/contracts/src/manifest.ts` | `CartridgeManifestSchema`, `parseCartridgeManifestYaml`, `loadCartridgeManifestFile` | Validates `.foundry/manifest.yaml` (`foundry.logibricks.io/v1alpha1`) with strict `uniqueKeys: true` YAML parsing, safe `{{test_files}}` argv placeholder verification (rejecting shell metacharacters `[;&|` + "`$`" + `]`), orthogonal agent pairing checks, and acyclic release channel promotion validation. |
| `packages/contracts/src/task.ts` | `TASK_STATES`, `TaskStateSchema`, `TaskSchema`, `PairedCapsuleSchema`, `ALLOWED_TASK_TRANSITIONS`, `isValidTaskTransition`, `assertValidTaskTransition` | Defines the 13-state task lifecycle (`QUEUED` through `COMPLETED` / `FAILED`) and enforces legal state transitions deterministically. |
| `packages/contracts/src/lease.ts` | `ResourceKeySchema`, `LeaseSchema`, `LeaseMetadataSchema` | Validates resource lease keys (`task:*`, `slot:light:*`, `slot:heavy:*`, `mirror:*`, `issue:*`), positive integer `fencing_token >= 1`, and `expires_at > acquired_at`. |
| `packages/contracts/src/decision.ts` | `DecisionTicketSchema`, `DecisionResolutionSchema`, `DecisionOptionSchema`, `DecisionChannelSchema` | Enforces 64-char hex HMAC-SHA256 digests, unique option IDs, non-reentrant `resume_state` targets, and `hmac_verified: true` on all accepted human resolutions. |
| `packages/contracts/src/commit-ledger.ts` | `CommitAuditLedgerSchema`, `parseCommitAuditLedger`, `formatCommitAuditLedger` | Enforces Gate `G4` Conventional Commit subjects (blocking `wip`/`todo`/`fixup!`/unexpanded placeholders) and mandatory ordered `Before-fix reproduction`, `Verified` (including `Revert-to-Red check:`), and `Not run:` audit sections. |

## 3. 13-State Task Transition Invariants

- Terminal state `COMPLETED` permits zero outgoing transitions.
- `FAILED` transitions only to `QUEUED` upon explicit operator re-enqueue.
- `AWAITING_HUMAN` stores `previous_state` on `Task` and only resumes to declared post-decision target states (`TRIAGING`, `IMPLEMENTING`, `ANVIL_GATING`, `VISUAL_QA`, `REVIEWING`, `READY_TO_MERGE`, `RELEASING`, or `FAILED` on abort).

## 4. Verification

```bash
pnpm guard:oss
pnpm typecheck
pnpm vitest run packages/contracts
```
