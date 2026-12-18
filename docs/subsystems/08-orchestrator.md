# Subsystem 8: 7-Agent Orchestrator & Multi-Repo DAG (`@foundry/orchestrator`)

## 1. Responsibility & Architectural Boundary

`packages/orchestrator` (`@foundry/orchestrator`) integrates all Milestone 1 and Milestone 2 subsystems into the deterministic 7-role delivery loop—driving tasks from `QUEUED` priority intake through Turn-0 progressive context injection, Anvil Gates `G1–G4`, Visual QA (`Role 5`), post-rebase orthogonal Adversarial Review (`Role 4`), non-blocking `DecisionGateway` parking, `--match-head-commit` fenced merges (`Role 6`), and multi-repository `RepoGraph` downstream triggers.

- **Package**: `@foundry/orchestrator` (`packages/orchestrator/src/index.ts`)
- **Allowed `@foundry/*` Dependencies**: `["@foundry/contracts", "@foundry/state-store", "@foundry/crucible-sandbox", "@foundry/anvil-gates", "@foundry/agent-drivers", "@foundry/visual-qa", "@foundry/decision-gateway"]`

## 2. Owned Modules & Exported Symbols

| Module | Primary Symbols | Orchestration Guarantee |
| :--- | :--- | :--- |
| `packages/orchestrator/src/pipeline-orchestrator.ts` | `FoundryOrchestrator`, `PipelineExecutionReport` | Claims unleased resumed in-flight tasks (`claimNextResumableTask`) ahead of new `QUEUED` tasks (`claimNextQueuedTask`), re-attaches persisted Crucible worktrees (`reattachExistingCrucible`) across daemon/container restarts, heartbeats active task leases every `leaseTtlMs / 3` across multi-minute LLM runs, and executes `manifest.sandbox.install_cmd` on fresh dependency-bearing worktrees; acquires `LightSlot` for `Role 1–3` and `G1–G4` (anchoring detached Crucible worktrees at explicit `task.base_sha` and inferring default `G3` `taskKind` from Conventional Commit subject `feat` / `docs` / `fix`); bounces mechanical `G1–G4` failures back to `Role 3` at zero reviewer token cost; parks `G1` redlines, `SPEC_CONFLICT`, `SPIN_LOOP_DEADLOCK`, and `3x` `REVIEW_DEADLOCK` into `AWAITING_HUMAN` while freeing compute slots synchronously; acquires exclusive `HeavySlot` for `Role 5` (`Visual QA`) and `Role 4` (rebasing directly against the bare mirror's shared local commit SHA, re-running `G1–G4`, enforcing orthogonal reviewer model family, and stamping `reviewed_sha`); supports `--shadow-merge` (`SHADOW_READY_TO_MERGE`). |
| `packages/orchestrator/src/repo-graph.ts` | `RepoGraphCoordinator`, `TriggeredDownstreamTarget` | Validates acyclic upstream/downstream cartridge topologies (`topologicalOrder()`) and computes downstream cartridges triggered by merged upstream file globs (`downstream_dependents.trigger_on_globs`). |
| `packages/orchestrator/src/paired-capsule-executor.ts` | `PairedCapsuleExecutor`, `PairedCapsuleExecutionReport` | Orchestrates cross-repository `PairedCapsule` DAG execution: runs upstream contract task first, mounts live unmerged upstream worktrees (`--shadow-merge`) or refreshed bare-mirror checkouts into downstream Crucibles via `SiblingLinkResolver`, updates capsule status (`ACTIVE` → `COMPLETED` / `ABORTED`), and auto-enqueues upstream `post_release_sync` lockfile PRs upon downstream merge. |

## 3. Verification

```bash
pnpm guard:oss
pnpm typecheck
pnpm vitest run packages/orchestrator
```
