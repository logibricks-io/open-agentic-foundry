# Subsystem 5: Heterogeneous Agent Drivers & 3D Watchdog (`@foundry/agent-drivers`)

## 1. Responsibility & Architectural Boundary

`packages/agent-drivers` (`@foundry/agent-drivers`) wraps heterogeneous headless coding agent CLIs and OpenAI-compatible HTTP endpoints behind a deterministic, process-group-isolated driver port, enforcing orthogonal model-family pairing across roles, quota-exhaustion failover, and the 3D Stall/Spin-Loop Watchdog.

- **Package**: `@foundry/agent-drivers` (`packages/agent-drivers/src/index.ts`)
- **Allowed `@foundry/*` Dependencies**: `["@foundry/contracts", "@foundry/crucible-sandbox"]`

## 2. Owned Modules & Target CLI Allocation Matrix

| Module | Primary Symbols | Mechanical Guarantee |
| :--- | :--- | :--- |
| `packages/agent-drivers/src/ports.ts` | `AgentDriver`, `classifyDriverFailure` | Uniform failure taxonomy (`QUOTA_OR_RATE_LIMIT`, `BINARY_UNAVAILABLE`, `STREAM_HEARTBEAT_STALL`, `SPIN_LOOP_DEADLOCK`, `EXECUTION_ERROR`) shared across every sibling driver. |
| `packages/agent-drivers/src/cli-drivers.ts` | `HeadlessCliAgentDriver`, `createClaudeCodeDriver`, `createCodexDriver`, `createAntigravityDriver`, `createCursorDriver`, `createZCodeDriver`, `createKimiDriver`, `createGrokDriver`, `createCopilotDriver` | Spawns headless CLIs (`codex exec --json --ephemeral` with `-s read-only` for reviewers, `kimi --output-format stream-json -p`, `grok --always-approve --no-memory --no-subagents --disable-web-search` with `--max-turns 8` for reviewers, `claude`, `agy`, `cursor-agent`, `zcode`, `copilot`) with `detached: true` inside Crucible `sandboxEnv`, parsing Codex `item.completed` (`agent_message`), Kimi `assistant` (filtering `role: "meta"`), and Grok `result` (filtering `thinking` deltas) NDJSON streams and reaping `-pgid` immediately on stream heartbeat silence. |
| `packages/agent-drivers/src/openai-and-scripted.ts` | `OpenAICompatDriver`, `ScriptedFakeAgentDriver` | Supports `POST /chat/completions` for Role 1 fast triage/release notes (failing closed on malformed JSON) and deterministic scripted drivers for Proving Ground verification. |
| `packages/agent-drivers/src/watchdog.ts` | `ThreeDimensionalWatchdog`, `computeErrorSignatureHash`, `computeWorkspaceProgressDigest` | Tracks (1) stream heartbeat silence, (2) git/worktree SHA-256 progress digest, and (3) normalized compiler/test stack-trace signature hash (stripping timestamps, durations, `/tmp` paths, PIDs, and hex addresses), tripping after `3` consecutive identical error signatures with zero workspace progress. |
| `packages/agent-drivers/src/role-dispatcher.ts` | `HeterogeneousRoleDispatcher` | Enforces `areDriversOrthogonal` for Role 4 (`reviewer`), transparently fails over across `primary -> fallback -> secondaryFallback` on `429`/quota/missing binary/heartbeat stalls, resets context for one fallback-driver attempt on a 3x spin-loop, and signals `escalateToHumanDecision: true` (`SPIN_LOOP_DEADLOCK`) if deadlocked across fallback. |

## 3. Verification

```bash
pnpm guard:oss
pnpm typecheck
pnpm vitest run packages/agent-drivers
```
