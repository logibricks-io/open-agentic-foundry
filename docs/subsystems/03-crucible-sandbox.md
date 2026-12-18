# Subsystem 3: Crucible Worktree & Process Sandbox (`@foundry/crucible-sandbox`)

## 1. Responsibility & Architectural Boundary

`packages/crucible-sandbox` (`@foundry/crucible-sandbox`) isolates every autonomous task inside a local bare-mirror-backed detached `git worktree`, task-scoped sibling symlinks, an ephemeral `$HOME` with stripped host credentials and stand-in keychain/cloud shims, dedicated OS process groups (`-PGID`), and two-tier `Light`/`Heavy` host concurrency semaphores.

- **Package**: `@foundry/crucible-sandbox` (`packages/crucible-sandbox/src/index.ts`)
- **Allowed `@foundry/*` Dependencies**: `["@foundry/contracts"]`

## 2. Owned Modules & Exported Symbols

| Module | Primary Symbols | Mechanical Invariant |
| :--- | :--- | :--- |
| `packages/crucible-sandbox/src/path-policy.ts` | `WorktreePathPolicy`, `expandLeadingHomeTilde`, `extractRepoNameFromSlug` | Resolves worktrees strictly under `$FOUNDRY_WORKTREE_ROOT/<repo-name>/<task-slug>` via runtime `os.homedir()`; unconditionally forbids `.codex/worktrees`, path traversal, and production `/tmp` roots (`FORBIDDEN_WORKTREE_PATH`). |
| `packages/crucible-sandbox/src/sibling-links.ts` | `SiblingLinkResolver` | Mounts task-scoped relative symlinks (`manifest.project.sibling_links`) to paired upstream task worktrees or clean reference checkouts inside `$FOUNDRY_WORKTREE_ROOT` without modifying `package.json` or lockfiles, unlinking symlinks safely without traversing into upstream targets. |
| `packages/crucible-sandbox/src/env-isolation.ts` | `SandboxEnvironmentBuilder`, `expandTargetedTestArgv` | Redirects `HOME`, `USERPROFILE`, `XDG_*`, `APPDATA`, and `TMPDIR` to per-task directories (when `isolateHome: true`); strips control-plane/cloud tokens (`*_TOKEN`, `*_SECRET`, `*_API_KEY`, `SSH_AUTH_SOCK`, proxies) and pins `GIT_AUTHOR_*`/`GIT_COMMITTER_*` to `LogiBricks.AI Labs <contact@logibricks.ai>`; prepends `exit 126` shims (`security`, `secret-tool`, `gcloud`, `aws`, `kubectl`, `terraform`); expands `{{test_files}}` into shell-free argv arrays. |
| `packages/crucible-sandbox/src/process-supervisor.ts` | `ProcessGroupSupervisor`, `reapProcessGroupById`, `isProcessGroupAlive`, `isPidAlive` | Spawns external processes with `detached: true` (`pgid === pid`) and terminates `-pgid` (`SIGTERM` → grace poll → `SIGKILL` until `ESRCH`), leaving zero orphaned grandchild processes. |
| `packages/crucible-sandbox/src/semaphores.ts` | `HostSlotGovernor` | Enforces concurrent `Light` slots (default `4`) and exclusive `Heavy` verification slots (default `1`) with `P0..P3` priority queueing, abort/timeout cleanup, and idempotent `SlotPermit.release()`. |
| `packages/crucible-sandbox/src/crucible-manager.ts` | `BareMirrorPool`, `CrucibleSandboxManager` | Manages `<mirrorDir>/<projectId>.git` bare mirrors and detached worktrees (`provisionCrucible` and `reattachExistingCrucible` for re-hydrating persisted worktrees across daemon/container restarts); `reapCrucible` in `verified-merged` mode fails closed unless `git status --porcelain` is empty and `git merge-base --is-ancestor` confirms `HEAD` is merged into `targetRef`. |
| `packages/crucible-sandbox/src/resource-sweeper.ts` | `HourlyResourceSweeper`, `HourlySweepReport` | Reclaims inactive leftover worktrees only after clean `git status --porcelain` and `git merge-base --is-ancestor` verification (preserving dirty/unmerged worktrees untouched), prunes stale ephemeral backing services, and evicts aged UI preview recording directories oldest-first when disk usage crosses `FOUNDRY_DISK_GC_WATERMARK_PCT` (`75%`). |

## 3. Verification

```bash
pnpm guard:oss
pnpm typecheck
pnpm vitest run packages/crucible-sandbox
```
