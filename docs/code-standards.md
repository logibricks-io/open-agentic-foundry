# Code & Verification Standards (The Alloy Ledger)

These rules govern every human and agent contribution to `open-agentic-foundry`. Reviewers enforce every row; rules repeatedly tested by reality are compiled into automated guard tests under `tests/guards/`.

---

## 1. Scope, Correctness & Failure Semantics

| Rule | What Reviewers & Guards Verify |
| :--- | :--- |
| **One commit, one goal.** | Unrelated refactors, formatting sweeps, and secondary bug fixes go in separate commits so any change can be reverted cleanly without collateral loss. |
| **A fix reaches every sibling.** | Grep for identical patterns across all drivers, adapters, CLI commands, and error classifiers; fix all siblings in the same commit. |
| **Re-derive everything built on a changed contract.** | Changing a schema, state enum, timeout, or path layout requires updating and running every downstream caller, serializer, doc reference, and test. |
| **Failed read, parse, or signature check means `UNKNOWN` (fail closed).** | Never coerce an unreadable file, malformed JSON/YAML, or unverifiable signature into `[]`, `{}`, or `false`. Preserve existing state, back up corrupted files before recovery, and fail closed on security/lease boundaries. |
| **Zero internal or personal leakage in public OSS.** | Zero private company project names, internal URLs/IPs, local OS usernames, raw binary documents, or real credentials anywhere in git history. |

---

## 2. Deterministic Testing & Mechanical Verification

| Rule | What Reviewers & Guards Verify |
| :--- | :--- |
| **Every fix ships with a test proven Red without it.** | Reverting production code while keeping the new test must produce a real test `FAIL` (`Anvil Gate G3`). Compilation failures on bug fixes or skipped tests do not count. |
| **Tests stay inside `testenv` and never touch the network.** | Redirect `HOME`, `USERPROFILE`, `XDG_*`, and `APPDATA` to temporary directories; clear proxy variables; stub external CLIs/HTTP endpoints locally with literal recorded payloads. |
| **Whatever a test starts ends before the test returns.** | Child processes (spawned in dedicated `PGID`s), HTTP listeners, SQLite handles, timers, and background promises must close cleanly in teardown before temp directories are removed. |
| **Hold every clock; inject delays instead of sleeping.** | Inject deterministic `Clock` instances pinned away from midnight (`12:00:00Z`) plus explicit boundary cases. Reproduce races by deterministic hook injection, never fixed `setTimeout` sleeps or blind reruns. |
| **Run whole affected packages, never `-t` filters alone.** | Filtering by a new test's name skips package-level architectural guards (`Twin-Dies`). Always run the full package suite plus `tests/guards`. |
| **A red test on `main` is a P0 bug now.** | Never ship past a failing test claiming `"fails the same on origin/main"`. Fix the root cause first or file a dedicated root-cause issue in its own commit before building on top. |

---

## 3. Acceptance Criteria & Commit Audit Ledger

A change merges only when all checks below succeed on the rebased head and are recorded in the commit body (full logs saved to scratch files first, never truncated via `| tail`):

1. `pnpm guard:oss` & `tests/guards` pass (`0` violations).
2. `pnpm typecheck` and `pnpm build` succeed cleanly across all workspace packages.
3. `pnpm test` passes in an isolated temporary `HOME` with network egress blocked.
4. `Revert-to-Red` check recorded: exact test name and failure message observed against pre-fix implementation.
5. Owning `docs/subsystems/*.md` updated if any contract, state transition, or failure behavior changed.
6. Merge executed with `--match-head-commit <reviewed-sha>`.

### Standard Commit Body Template

```text
<type>(<scope>): <concise user- or caller-observable behavior change>

<1-3 sentences explaining root cause and semantic before/after behavior.>

Before-fix reproduction (base <sha>):
- <test name>: FAIL — <exact failure summary>

Verified (<host>, isolated temp HOME):
- guard:oss & tests/guards: ok
- pnpm typecheck && pnpm build: ok
- vitest (<packages run whole>): ok (<duration>)
- Revert-to-Red check: <what was reverted/mutated and how the new test failed>

Not run: <explicitly name unexercised surfaces, e.g. live WeCom webhook / 72h daemon soak>
```
