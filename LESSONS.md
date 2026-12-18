<!-- reviewed-through: bootstrap (2026-12-18T00:00:00Z) -->
# Lessons from Merged Work (The Spark Ledger)

`open-agentic-foundry` uses a four-stage rule-hardening flywheel to prevent recurring agent regressions:

1. **Spark (`LESSONS.md`)**: Every post-merge regression, thin verification, or rework pattern caught during development or the nightly audit is logged here as **Rule + Why + Evidence + `Seen N× (dates)`**.
2. **Alloy ([docs/code-standards.md](docs/code-standards.md))**: Any lesson observed across **3 or more separate days (`Seen >= 3×`)** is promoted permanently into `docs/code-standards.md` as a mandatory review gate.
3. **Die (`tests/guards/*.guard.test.ts`)**: Rules that guard architecture, security, public OSS hygiene, or determinism are compiled into sub-second AST/contract guard tests run on every commit.
4. **Twin-Die (Package Guard Twins)**: When a package-scoped test run could bypass a root guard, a lightweight twin check is wired into the shared test harness (`testenv`) so single-package runs fail immediately on violations.

Read this file at Turn 0 before changing code.

---

## Foundational Seed Lessons (Pre-Loaded for Milestone 1)

### 1. Verification & Red-Before-Green

**A test that stays green when the production change is reverted proves nothing.**
- Why: Coding agents frequently write tautological tests (mocking the unit under test or asserting on constants) that pass regardless of whether the bug is fixed.
- Rule: Every bug fix and behavioral guard must fail deterministically (`FAIL`, not compile error or skip) when non-test files are reverted to `merge-base`, and pass once restored. Foundry enforces this mechanically via the `RevertToRedVerifier`.
- Seen: Seed baseline.

**Never pipe verification test runs through `| tail` without saving the full log file first.**
- Why: When a long suite fails midway, `| tail -n 20` discards the failing test name and stack trace, forcing blind reruns or shipping unnamed failures.
- Rule: Always write verification output to an isolated scratch log file (`>| "$SCRATCH_DIR/test.log"`) first, then inspect or grep the saved file.
- Seen: Seed baseline.

### 2. Isolation, Concurrency & Determinism

**Tests stay completely out of the host machine's real `$HOME`, keychains, and public network.**
- Why: Unisolated tests corrupt developer agent configs, hang on external network challenges or macOS Keychain prompts, and leak environment state across runs.
- Rule: Every test package runs through Foundry's `testenv` setup, redirecting `HOME`, `USERPROFILE`, `XDG_*`, and `APPDATA` to an ephemeral directory, clearing proxy env vars, placing inert stand-in binaries ahead on `PATH`, and rejecting unmocked outbound sockets.
- Seen: Seed baseline.

**Every child process, timer, server, and background promise started by a test or worker turn ends before it returns.**
- Why: Orphaned headless browsers, database containers, or debounce timers write into subsequent tests' temp directories (`ENOTEMPTY`) or lock a 24/7 runner machine for hours.
- Rule: Spawn external commands in dedicated process groups (`detached: true` / `setpgid`) and kill the entire `-pgid` on timeout or teardown. Await all in-flight background tasks in `afterEach` / `t.Cleanup` before restoring environment variables.
- Seen: Seed baseline.

**Tests that compute dates, TTLs, or soak windows hold every clock they read.**
- Why: Fixtures stamped relative to real `Date.now()` cross midnight in UTC CI runs and fail intermittently around `00:00 UTC`.
- Rule: Inject a `Clock` interface into state machines, lease managers, and soak-window calculators; pin tests to noon UTC (`12:00:00Z`) and explicitly test midnight boundary transitions.
- Seen: Seed baseline.

**Never run two heavy full-suite verification or video-recording jobs concurrently on one physical host.**
- Why: Parallel full test suites saturate CPU/IO, starve browser frame timers, cause false timeout flakes, and thrash shared build caches.
- Rule: Many light coding workers may edit in parallel worktrees, but full verification suites and 2x Playwright recordings must acquire the host's exclusive `HeavySlot` lease.
- Seen: Seed baseline.

### 3. Git Worktrees, State & Public Open-Source Safety

**A failed file read, JSON/YAML parse, or signature check means `UNKNOWN` (fail closed), never `EMPTY`.**
- Why: Treating an unreadable allowlist, lease table, or migration state file as `[]` silently disables security boundaries or double-spends one-shot side effects.
- Rule: Distinguish `ENOENT` (when documented as initial empty state) from read/parse errors; on any parse or IO failure, abort writes, preserve the last known good file aside, and fail closed.
- Seen: Seed baseline.

**Check `git diff merge-base..HEAD --name-status` against the task's goal before every commit and merge.**
- Why: Using `git reset --soft` onto a moved `main` or sharing a dirty checkout sweeps unrelated file deletions and reverts recent commits silently.
- Rule: One session owns one detached worktree. Rebase onto `origin/main` (never `reset --soft`), write commit messages to a fresh scratch file, and abort immediately if `--name-status` lists any file outside the change's scope.
- Seen: Seed baseline.

**Fix every sibling of a bug in the same change.**
- Why: Fixing only the single CLI flag, adapter, or UI row shown in a bug report leaves identical predicates in sibling drivers broken, causing immediate follow-up releases.
- Rule: Before committing a fix, grep the codebase for sibling call sites, drivers, and error handlers sharing the same assumption, and cover them together.
- Seen: Seed baseline.

**Public open-source commits never contain private domain vocabulary or machine-specific paths.**
- Why: Once pushed to a public GitHub repository, git history is scraped within seconds by public mirrors; even a "harmless" internal hostname or local username in a test fixture leaks infrastructure metadata.
- Rule: Construct all fixtures from synthetic `acme-org` domains and run `guard:oss` automatically in pre-commit and CI.
- Seen: Seed baseline.

### 4. Container Builds & Long-Running Daemon Lifecycles

**Exclude `*.tsbuildinfo` alongside `dist/` in `.dockerignore` and run `tsc -b --clean` inside image builds.**
- Why: When `.dockerignore` strips `packages/*/dist` while allowing host `tsconfig.tsbuildinfo` files into the Docker build context, `tsc -b` treats incremental caches as fresh and emits zero JavaScript files (`ERR_MODULE_NOT_FOUND` on container boot).
- Rule: Always ignore `*.tsbuildinfo` in `.dockerignore`, run `pnpm clean && pnpm build` inside container builder stages, and assert critical entrypoint artifacts (`test -f ./packages/cli/dist/bin.js`) at build time.
- Evidence: Dockerfile, .dockerignore
- Seen: 1× (2026-12-18)

**Daemon poll loops must claim unleased resumed in-flight tasks and reattach persisted worktrees across container restarts.**
- Why: External HTTP webhooks transition `AWAITING_HUMAN` tasks directly into `ANVIL_GATING` or `IMPLEMENTING` without an active lease; a poll loop querying only `state = 'QUEUED'` or assuming an in-memory `Map` of active worktrees stalls resumed tasks after a daemon restart.
- Rule: Poll unleased resumable in-flight states (`claimNextResumableTask`) before `QUEUED`, and re-hydrate existing `.git` worktrees (`reattachExistingCrucible`) when `task.attempt_count > 0`.
- Evidence: packages/orchestrator/src/pipeline-orchestrator.ts
- Seen: 1× (2026-12-18)

**Active orchestrator turns must heartbeat task leases periodically across multi-minute LLM runs.**
- Why: Real coding and orthogonal review turns (`codex` + `Anvil G1-G4` + `grok`) can legitimately exceed a single 5-minute `leaseTtlMs` window (`3m00s + 3m38s`), causing `STALE_FENCING_TOKEN` rejection on the post-review state write if the lease is never heartbeated.
- Rule: Start an unref'd periodic `heartbeatLease` timer (`leaseTtlMs / 3`) for the duration of `processNextOrResumedTask` and always clear it in `finally`.
- Evidence: packages/orchestrator/src/pipeline-orchestrator.ts, dogfood-task-audit-api
- Seen: 1× (2026-12-18)
