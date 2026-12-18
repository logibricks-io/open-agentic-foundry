# Subsystem Design References

These pages define the responsibilities, runtime paths, state transitions, failure semantics, and verification commands for each subsystem in `open-agentic-foundry`.

Before modifying a subsystem, read its owning reference and verify the linked source symbols. Update the owning reference in the same commit whenever a change alters an interface, state transition, security boundary, or failure behavior.

| Subsystem | Package / Path | Responsibility Summary |
| :--- | :--- | :--- |
| **[1. Cartridge Manifest & Core Contracts](01-contracts.md)** | `packages/contracts` | Zod v4 schemas for `.foundry/manifest.yaml`, `Task`, `PairedCapsule`, `Lease`, `DecisionTicket`, `DecisionResolution`, and `CommitAuditLedger`. |
| **[2. Persistent State & Lease Fencing](02-state-store.md)** | `packages/state-store` | SQLite WAL persistence, monotonic fencing-token leases, atomic state transitions, crash recovery of expired leases, and release soak ledger. |
| **[3. Crucible Worktree & Process Sandbox](03-crucible-sandbox.md)** | `packages/crucible-sandbox` | Bare git mirror cache, detached worktree lifecycle under `$FOUNDRY_WORKTREE_ROOT`, `SiblingLinkResolver`, ephemeral `HOME`/stand-in `PATH` isolation, `PGID` process-group reaping, and `Light`/`Heavy` host semaphores. |
| **[4. Anvil Mechanical Gates (`G1–G4`)](04-anvil-gates.md)** | `packages/anvil-gates` | Pre-execution `HarmFirstScanner`, OSS secret/binary/path guard, **`Mechanical Revert-to-Red Verifier`**, and commit-body audit ledger validator. |
| **[5. Heterogeneous Agent Drivers & Watchdog](05-agent-drivers.md)** | `packages/agent-drivers` | Headless CLI adapters (`ClaudeCodeDriver`, `CodexDriver`, `AntigravityDriver`, `CursorDriver`, `OpenAICompatDriver`), 3D Stall/Spin-Loop Watchdog, and quota-exhaustion failover policy. |
| **[6. Visual QA & Scene Recorder](06-visual-qa.md)** | `packages/visual-qa` | Three-stage privilege-isolated UI preview pipeline: synthetic cartridge seeding, Diff + 2-hop AST + live DOM scene planning, 2x Retina Playwright MP4 cursor recording, `mismatch` detection, and on-screen secret destruction. |
| **[7. Human Decision Gateway & Webhooks](07-decision-gateway.md)** | `packages/decision-gateway` | Non-blocking task parking (`AWAITING_HUMAN`), HMAC-SHA256 signed `DecisionTicket` emission, inbound HTTPS webhook server, and pluggable channel adapters (`LocalApiCli`, `GitHubComment`, `WeComCard`, `Slack`). |
| **[8. 7-Agent Orchestrator & Multi-Repo DAG](08-orchestrator.md)** | `packages/orchestrator` | Priority intake queue, issue claim locks, cross-repo `PairedCapsule` execution, adversarial review loop, `--match-head-commit` fencing merge, and worktree auto-cleanup. |
| **[9. Staged Soak Release Promoter](09-release-promoter.md)** | `packages/orchestrator/release` | Automated multi-channel release promotion (`edge` → `rc` → `stable` / `canary` → `ga`), soak-window verification, `Urgent:` bypass handling, and auto-filed degradation tracking issues. |
| **[10. Nightly Retro & Four-Stage Flywheel](10-nightly-retro.md)** | `packages/orchestrator/retro` | Nightly commit/CI forensic scan advancing `LESSONS.md` (`Spark`), counting `Seen` days, and generating promotion PRs to `docs/code-standards.md` (`Alloy`) and `tests/guards/` (`Die`). |
| **[11. Control-Plane CLI & Daemon Entrypoint](11-cli.md)** | `packages/cli` | `foundry` binary (`init`, `doctor`, `enqueue`, `status`, `decide`, `retro`, `daemon`) and `FoundryDaemonRuntime` composition root. |

## Maintaining Subsystem References

1. **Link symbols, never line numbers**: Reference file paths and exported types/functions rather than line numbers that drift on edits.
2. **Document current truth separately from roadmap**: Subsystem pages describe what the code currently guarantees; upcoming milestones live in [00-master-blueprint.md](../architecture/00-master-blueprint.md).
3. **Semantic PR / Commit Descriptions**: Every behavior change states its trigger, before/after behavior, failure mode, and exact verification evidence.
