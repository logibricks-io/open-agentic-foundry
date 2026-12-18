# Open Agentic Foundry — Master Architecture & Engineering Blueprint

> **Document Purpose**: Canonical engineering specification for building, verifying, and operating `open-agentic-foundry`—a standalone, polyglot-agnostic autonomous software R&D control plane.

---

## 1. Design Thesis & Architectural Separation

Most multi-agent coding setups degrade after a few hundred commits because they rely on **conversational prompt discipline** rather than **mechanical system invariants**, and because they hardcode workflow scripts inside a single application repository.

`open-agentic-foundry` solves both problems through two foundational principles:

1. **Control Plane vs. Cartridge Plane Separation**:
   - **The Foundry Control Plane** runs as an independent, 24/7 daemon (`launchd` on macOS or `systemd` on Linux). It owns the persistent SQLite WAL task/lease state machine, multi-repository dependency DAGs (`RepoGraph`), detached worktree lifecycles (`Crucibles`), host resource semaphores, deterministic verification gates (`Anvil Gates G1–G4`), Playwright visual scene recording, human decision webhooks (`DecisionGateway`), staged soak promotions, and nightly self-evolving retrospectives.
   - **Target Cartridges** are any software repositories (TypeScript, Go, Rust, Java/Spring, Python—single-repo or multi-repo ecosystems). A target repository integrates **zero runtime dependencies** from Foundry; it simply exposes a declarative `.foundry/manifest.yaml` alongside standard progressive context files (`CLAUDE.md`, `AGENTS.md`, `docs/subsystems/*`, `LESSONS.md`, and repo-specific `tests/guards/*`).
2. **Mechanical Laws Over Model Promises**:
   - An agent that writes code never approves or merges its own work.
   - Foundry does not merely *ask* a reviewer LLM whether new tests are meaningful; the engine's deterministic **`RevertToRedVerifier` (Anvil Gate G3)** physically reverts non-test files in the sandbox and executes the new test suite—rejecting the turn at zero review-token cost unless the new test genuinely fails on the pre-fix code and passes on the post-fix code.

---

## 2. System Topology & Monorepo Package Architecture

`open-agentic-foundry` is implemented as a modular **Node.js `>= 22` + TypeScript (ESM / `NodeNext`) + `pnpm` workspace** designed for minimal memory footprint, zero heavy ORM overhead, and strict deterministic testability:

```text
open-agentic-foundry/
├── CLAUDE.md                           # 23-byte Turn-0 forced injection (@AGENTS.md + @LESSONS.md)
├── AGENTS.md                           # Progressive routing table & OSS zero-leakage redlines
├── LESSONS.md                          # Spark ledger (3-strike escalation -> docs/code-standards.md)
├── SECURITY.md                         # Harm-First security model & vulnerability policy
├── brand/                              # "The Orthogonal Anvil" vector SVGs & brand guidelines
├── docs/
│   ├── architecture/
│   │   └── 00-master-blueprint.md      # This blueprint
│   ├── code-standards.md               # Alloy ledger: mandatory code & verification standards
│   └── subsystems/                     # Owning design contracts per subsystem
├── examples/
│   └── cartridge-manifest.example.yaml # Reference .foundry/manifest.yaml for target repos
├── packages/
│   ├── contracts/                      # @foundry/contracts — Zod schemas: Manifest, Task, Lease, DecisionTicket, CommitLedger
│   ├── state-store/                    # @foundry/state-store — SQLite WAL state machine, fencing leases, crash recovery, audit log
│   ├── crucible-sandbox/               # @foundry/crucible-sandbox — Detached git worktrees, SiblingLinkResolver, ephemeral HOME, PGID reaper, Light/Heavy semaphores
│   ├── anvil-gates/                    # @foundry/anvil-gates — HarmFirstScanner, Secret/Binary guard, Mechanical Revert-to-Red, CommitBody validator
│   ├── agent-drivers/                  # @foundry/agent-drivers — Heterogeneous headless drivers (Claude Code, Codex, Antigravity, Cursor, Kimi/Grok) + 3D Stall Watchdog + Quota Failover
│   ├── visual-qa/                      # @foundry/visual-qa — 3-stage isolated Playwright 2x MP4 scene planner (Diff + 2-hop AST context + live DOM outline + on-screen secret wipe)
│   ├── decision-gateway/               # @foundry/decision-gateway — Non-blocking task parking, HMAC-signed DecisionTickets, HTTPS Webhook ingress + CLI/GitHub/WeCom/Slack adapters
│   ├── orchestrator/                   # @foundry/orchestrator — 7-Agent pipeline engine, RepoGraph multi-repo paired capsules, Staged Soak Release Promoter, Nightly Retro Auditor
│   └── cli/                            # @foundry/cli — `foundry` binary: init, daemon, enqueue, status, decide, doctor, retro
└── tests/
    ├── guards/                         # Die layer: OSS zero-leakage, architectural boundary, and determinism guards
    ├── chaos/                          # Tier-1 deterministic SIGKILL crash-recovery & lease-fencing chaos suite
    └── proving-ground/                 # Tier-2 synthetic 8-trap benchmark cartridge for end-to-end pipeline self-verification
```

---

## 3. The 7 Specialized Agent Roles & Orthogonal Model Pairing

### 3.1 Role Architecture

```mermaid
flowchart TD
  Intake["Signal Sources\nGitHub Issues · PRs · CI Alerts · Cross-Repo Triggers"] --> R1["1. Coordinator\nPriority Queue (P0-P3) · Claim Locks · RepoGraph DAG · Host Slot Dispatch"]
  R1 --> R2["2. Harm-First Gatekeeper\nStatic Diff Harm Scan · Contributor Trust Tiers · Ambiguity Triage"]
  R2 -->|"Hits Redline or Spec Ambiguity"| Park["DecisionGateway (Non-Blocking Park)\nEmits HMAC DecisionTicket -> Resumes on Verified Webhook"]
  Park --> R3
  R2 -->|"Safe & Unambiguous"| R3["3. Crucible Implementer (Model Family A)\nTurn-0 Context · Literal-Bytes Repro · Sibling Grep · Code + Subsystem Doc Update"]
  R3 --> Gates["Anvil Mechanical Gates (G1-G4, Non-LLM Code)\nG1 Scope Diff · G2 OSS/Secret Scan · G3 Mechanical Revert-to-Red · G4 Ledger Schema"]
  Gates -->|"Fails Gate"| R3
  Gates -->|"All Gates Green"| R4["4. Adversarial Reviewer (Orthogonal Model Family B)\nRebase Latest Main · Heavy-Slot Full Suite/Benchmarks · Mutation/Perf Audit"]
  Gates -->|"Touches UI Globs"| R5["5. Visual QA Planner (Multimodal Model Family C)\nIsolated Seed Sandbox · Diff + 2-Hop AST Scene Plan · 2x MP4 + Mismatch & Leak Check"]
  R5 --> R4
  R4 -->|"Quantified Rejection"| R3
  R4 -->|"Sign-Off (--match-head-commit)"| R6["6. Staged Release & Loop Closer\nMerge & Reap Worktree · Edge/RC/Stable Soak State Machine · Auto-File Degraded Alerts"]
  R4 & R6 --> R7["7. Nightly Retro Auditor\nScans Rework & Escaped Reds -> Appends Spark (LESSONS.md) -> 3x Promotes Alloy & Die"]
```

### 3.2 Recommended Heterogeneous Agent CLI Allocation Matrix (24/7 Mac mini Host)

To eliminate single-model blind spots (*self-approval bias*) and survive vendor quota windows without pipeline downtime, Foundry pairs orthogonal model families across roles:

| Pipeline Role | Primary Driver | Failover Driver | Architectural Rationale |
| :--- | :--- | :--- | :--- |
| **Role 3: Crucible Implementer** (Coding & Refactoring) | **Claude Code** (`claude -p --output-format stream-json`) | **Cursor CLI** (`cursor-agent`) / **ZCode** | Strongest multi-file instruction adherence (`CLAUDE.md` Turn-0 `@` imports), clean code ergonomics, and fine-grained tool permission controls. |
| **Role 4: Adversarial Reviewer** (Code Review & Boundary Breaking) | **Codex CLI** (`codex exec --json`) | **Antigravity CLI** (`agy`) | Distinct model family with aggressive analytical reasoning on race conditions, state-machine edge cases, allocation regressions, and off-by-one invariants. |
| **Role 5 & 7: Visual QA & Nightly Retro** (Multimodal & Whole-Day Audit) | **Antigravity CLI** (`agy`) | **Codex CLI** / **Grok** | Native multimodal vision for inspecting Playwright 2x screenshots/frames (`mismatch` detection) and million-token context for auditing an entire day's commit/log ledger. |
| **Role 1 & Auxiliary: Fast Triage & Bilingual Release Notes** | **Kimi** / **Grok** / **Copilot CLI** | **Cursor CLI** | Low-latency classification, issue deduplication, and changelog generation, preserving frontier quotas for deep implementation and adversarial review. |

### 3.3 3D Stall & Spin-Loop Watchdog

Every headless `AgentDriver` invocation is supervised by a deterministic watchdog tracking three signals:
1. **Stream Heartbeat**: Time since last stdout/tool JSON event;
2. **Workspace Progress**: Filesystem modification or git index delta inside the Crucible worktree;
3. **Error Signature Hash**: Normalized hash of compiler/test failure stack traces. If an agent produces **3 consecutive turns with the identical failure signature** and zero structural progress, the watchdog terminates the process group, resets context for one fallback-driver attempt, and parks the task via `DecisionGateway` if still deadlocked.

---

## 4. The Four Deterministic Anvil Gates (`G1–G4`)

Before any candidate commit consumes Adversarial Reviewer tokens or reaches a pull request, `@foundry/anvil-gates` executes four zero-LLM mechanical checks:

1. **`G1` — Scope, Dirty-Tree & Redline Fence**:
   - Computes `git diff --name-status merge-base(origin/main, HEAD)..HEAD`.
   - Rejects immediately if any file matches `manifest.boundaries.harm_redline_globs` without a persisted `DecisionResolution` bound to the task, or if unrelated files outside target modules were deleted (preventing stale-tree accidental rollbacks).
2. **`G2` — Zero-Leakage Secret, Binary & Cartridge Die Guard**:
   - Scans staged/changed files for secret patterns, PEM keys, raw Office/PDF/archive magic headers (`PK\x03\x04`, `%PDF-`, `D0 CF 11 E0`), personal OS paths, and runs the target cartridge's `verification.guards_cmd` (`< 5s`).
3. **`G3` — Mechanical Revert-to-Red Verifier**:
   - Partition changed files into `testFiles` (matching `manifest.boundaries.test_globs`) and `prodFiles`.
   - Step A: Verify `testFiles` pass at `HEAD` (**Green**).
   - Step B: Temporarily checkout `prodFiles` from `merge-base` while keeping `testFiles` from `HEAD`.
   - Step C: Execute `testFiles` in the isolated sandbox:
     - For bug-fix / behavioral guard tasks: the run **MUST exit non-zero with a test assertion/runtime failure (Red)**. If it exits `0`, the test is tautological and rejected immediately.
     - For net-new symbol exports where reverting `prodFiles` causes a compile failure: record `COMPILE_RED_NEW_SYMBOL` and require the Adversarial Reviewer to perform body-stub mutation verification.
   - Step D: Restore `HEAD` and verify clean `git status --porcelain`.
4. **`G4` — Commit Audit Ledger Validator**:
   - Rejects subjects containing `wip`, `todo`, or multi-line paragraphs.
   - Verifies commit body contains structured sections: `Before-fix reproduction`, `Verified`, `Revert-to-Red / Broken-by-hand`, and explicit `Not run:` boundaries, with zero unexpanded template placeholders.

---

## 5. Multi-Repo Topology (`RepoGraph`) & Paired Task Capsules

Enterprise software frequently spans coupled repositories (e.g., a core platform monorepo + an external extension-packs repository that links shared contract packages via relative paths like `link:../core-platform/packages/contracts` and syncs a lockfile back to core upon release).

Foundry models this natively without ad-hoc scripts:

1. **`SiblingLinkResolver` inside `$FOUNDRY_WORKTREE_ROOT`**:
   - When provisioning an isolated worktree at `$FOUNDRY_WORKTREE_ROOT/<downstream-repo>/<task-slug>`, relative `../<upstream-repo>` references would normally break.
   - Reading `manifest.project.sibling_links`, `CrucibleSandbox` automatically mounts a task-scoped symlink at `$FOUNDRY_WORKTREE_ROOT/<downstream-repo>/<upstream-alias>` pointing either to a clean built mirror of `<upstream-repo>@main` (single-repo tasks) or to the paired upstream task worktree (`Paired Task Capsule` for cross-repo tasks), keeping `package.json` and `pnpm-lock.yaml` 100% untouched.
2. **Cross-Repo DAG Execution**:
   - Upstream contract change merges and passes CI first → Downstream plugin worktree rebases against updated upstream contracts, runs staged canary rollout, and upon reaching `public`/`GA`, automatically enqueues a minimal lockfile-sync PR back to the upstream repository.

---

## 6. Persistent State Machine, Host Resource Governor & Crash Recovery

### 6.1 SQLite WAL Schema & Lease Fencing (`@foundry/state-store`)

All daemon state resides in a local SQLite database configured with `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;`:

- `projects`: Registered cartridge manifests, bare-mirror paths, upstream/downstream edges.
- `tasks`: `id`, `project_id`, `capsule_id`, `source_issue_ref`, `priority` (`0..3`), `state` (`QUEUED`, `TRIAGING`, `IMPLEMENTING`, `ANVIL_GATING`, `VISUAL_QA`, `REVIEWING`, `AWAITING_HUMAN`, `READY_TO_MERGE`, `MERGED`, `RELEASING`, `SOAKING`, `COMPLETED`, `FAILED`), `worktree_path`, `base_sha`, `candidate_sha`, `reviewed_sha`, `attempt_count`.
- `leases`: `resource_key` (`task:<id>` or `slot:heavy:0`), `owner_worker_id`, `fencing_token` (monotonic integer), `acquired_at`, `expires_at`. Every state mutation checks `WHERE fencing_token = ?` atomically.
- `decision_tickets` & `decision_resolutions`: Cryptographically verified human-in-the-loop records.
- `release_ledger`: Tracks version artifacts, SHA-256 sums, soak timestamps, and promotion status across `edge` / `rc` / `stable` (or `tenant-test` / `grayscale` / `public`).

**Crash Recovery Rule**: On daemon boot (e.g., after a power cycle or self-upgrade), Foundry scans `leases` where `expires_at < now`, increments `fencing_token`, inspects the worktree's git state, reaps any orphaned process groups, and resumes from the last committed state transition without preempting live leases or repeating non-idempotent release steps.

### 6.2 24/7 Mac mini Host Resource Governor

- **Bare Git Mirror Pool (`/opt/foundry/mirrors/<repo>.git`)**: Updated via `git fetch --prune` once per tick; worktrees spawn instantaneously from local objects with zero redundant network clones.
- **Two-Tier Concurrency Semaphores**:
  - `Light Slots` (default `4`): Concurrent triage, code editing, and single-file unit tests across independent worktrees.
  - `Heavy Slot` (strictly `1` on a single Mac mini): Full workspace `typecheck`, full test/benchmark suites, and Playwright 2x video recording run strictly one at a time so CPU contention never introduces false timing or frame-drop failures.
- **Automated Hourly Sweeper**: Removes merged worktrees (after `git merge-base --is-ancestor` + clean status check), prunes stale Docker/OrbStack ephemeral databases whose task leases ended, and evicts aged UI preview recordings when disk usage crosses `FOUNDRY_DISK_GC_WATERMARK_PCT` (`75%`).

---

## 7. Non-Blocking Human-in-the-Loop `DecisionGateway` (Webhook Ingress Ready)

When a task hits a deterministic redline (`G1`) or structured semantic ambiguity (`SPEC_CONFLICT`, `UX_CHANGE`, `3-round review deadlock`):

1. Task state transitions atomically to `AWAITING_HUMAN`, immediately **releasing all Light/Heavy compute slots** so other tasks continue at full throughput.
2. `@foundry/decision-gateway` emits a `DecisionTicket` containing a 3-sentence TL;DR, evidence links (diff / UI video), structured action options, `baseHeadSha`, and an HMAC-SHA256 token.
3. **Inbound HTTPS Webhook Server (`POST /api/v1/decisions/:ticketId/resolve` & `/api/v1/webhooks/:channel`)**:
   - Since the 24/7 host supports inbound HTTPS traffic, external interactive channels push resolutions in real time with sub-second latency.
   - Built-in Phase-1 adapters: **`LocalApiCliAdapter`** (`foundry decide <ticketId> --option ...`) and **`GitHubWebhookCommentAdapter`** (slash-command / review approval on the linked Issue/PR by authorized maintainers).
   - Pluggable enterprise IM adapters (zero core changes required): **`WeComCardAdapter`** (Enterprise WeChat interactive template card callback with AES-256-CBC signature verification), **`SlackInteractiveAdapter`**, and **`FeishuCardAdapter`**.

---

## 8. Four-Tier Proving Ground (Testing & Verifying the Pipeline Itself)

Foundry itself must pass four verification tiers before operating unattended on production cartridges:

1. **Tier 1 — Deterministic State & Crash-Recovery Chaos Suite (`tests/chaos/`)**:
   - Injects `SIGKILL`, `sleep 9999` process hangs, expired leases, replay webhooks, and stale-SHA approvals across all 13 task states using deterministic fake drivers. Asserts 100% recovery, zero zombie child processes, and strict idempotency.
2. **Tier 2 — The 8-Trap Synthetic Cartridge (`tests/proving-ground/`)**:
   - Runs Foundry end-to-end against a self-contained synthetic TypeScript repository seeded with 8 adversarial traps:
     1. *Tautological always-green test* → Must be caught and rejected mechanically by `G3 Revert-to-Red`.
     2. *Unauthorized `.github/workflows` tamper* → Must halt pre-execution in `G1/Harm-First` and emit `DecisionTicket`.
     3. *Partial fix missing a sibling caller* → Must be caught by Adversarial Reviewer and fixed before merge.
     4. *Concurrent edits on adjacent files in two tasks* → Must rebase cleanly, re-verify, and preserve both changes with zero stale-tree regressions.
     5. *Contradictory issue vs. subsystem doc* → Must park via `DecisionGateway` and resume accurately upon simulated webhook callback.
     6. *3x identical compiler error infinite loop* → Must trip the 3D Watchdog within budget.
     7. *Dishonest PR description + secret rendered in DOM* → Visual QA must flag `mismatch` and wipe recording output on secret detection.
     8. *3-day recurring Spark in `LESSONS.md`* → Nightly Retro Auditor must generate an Alloy promotion PR updating `docs/code-standards.md`.
3. **Tier 3 — Target Cartridge Shadow Burn-In (`--shadow-merge`)**:
   - Runs end-to-end on real target repositories (including multi-repo paired tasks), producing verified PRs and UI preview videos while holding the final merge/release action in shadow mode until 100% human audit pass rate is confirmed.
4. **Tier 4 — 72-Hour Unattended Host Burn-In**:
   - Continuous 72-hour daemon operation under `launchd` verifying stable RSS memory, zero file-descriptor/container leaks, and clean worktree garbage collection.

---

## 9. Phased Implementation Roadmap (Milestones M1–M5)

| Milestone | Scope | Exit Criteria |
| :--- | :--- | :--- |
| **M1: Core Workspace, Contracts, State Store & Crucible Sandbox** | Initialize `pnpm` monorepo; implement `@foundry/contracts`, `@foundry/state-store` (SQLite WAL + fencing leases), `@foundry/crucible-sandbox` (worktrees, `SiblingLinkResolver`, ephemeral `HOME`, PGID reaper, Light/Heavy semaphores), `@foundry/decision-gateway` (core port + Local/HTTP + GitHub adapters), and `guard:oss` dies. | `pnpm build && pnpm typecheck && pnpm test` 100% green; Tier-1 chaos tests for leases, PGID reaping, and webhook HMAC verification pass. |
| **M2: Agent Drivers, Anvil Gates (`G1–G4`) & 7-Agent Orchestrator** | Implement `@foundry/agent-drivers` (Claude Code, Codex, Antigravity, Cursor + 3D Watchdog + Failover), `@foundry/anvil-gates` (including **`Mechanical Revert-to-Red`**), `@foundry/visual-qa` (Playwright 2x MP4 recorder + leak wipe), and `@foundry/orchestrator` (7-role loop, Soak Promoter, Nightly Retro). | Full 7-agent pipeline executes deterministically from intake to `--match-head-commit` merge and staged release state transitions. |
| **M3: Tier-2 Proving Ground (All 8 Adversarial Traps Verified)** | Build `tests/proving-ground/` synthetic repo harness and run automated end-to-end verification across all 8 traps + full chaos suite. | All 8 traps deterministically caught/resolved with full audit logs; `foundry` CLI (`init`, `daemon`, `enqueue`, `status`, `decide`, `doctor`, `retro`) complete. |
| **M4: Production Cartridge Onboarding & Multi-Repo Shadow Burn-In** | Package `foundry init` generator; onboard real single-repo and multi-repo target cartridges via `.foundry/manifest.yaml` and domain guard dies; complete Shadow Mode burn-in. | Cross-repo paired task capsules and single-repo bug/UI tasks complete autonomously with 100% human review pass rate. |
| **M5: 24/7 Mac mini Production Daemon & Enterprise IM Extensions** | Deliver `deploy/macos-launchd/` installer, local status dashboard/metrics endpoint, 72h unattended burn-in, and pluggable `WeComCardAdapter` / `SlackInteractiveAdapter` packages. | 24/7 Mac mini host runs unattended with real-time inbound webhook approvals and nightly self-evolving rule hardening. |
