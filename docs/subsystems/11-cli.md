# Subsystem 11: Control-Plane CLI & Daemon Entrypoint (`@foundry/cli`)

## 1. Responsibility & Architectural Boundary

`packages/cli` (`@foundry/cli`) delivers the `foundry` executable binary and `FoundryDaemonRuntime` composition root—connecting all control-plane subsystems into operator subcommands (`init`, `doctor`, `enqueue`, `status`, `decide`, `retro`, `daemon`) with Swiss-Industrial tabular output (zero decorative emojis per `brand/BRAND_GUIDELINES.md`) and `--json` machine-readable modes.

- **Package**: `@foundry/cli` (`packages/cli/src/index.ts`, binary `packages/cli/src/bin.ts`)
- **Allowed `@foundry/*` Dependencies**: `["@foundry/contracts", "@foundry/state-store", "@foundry/crucible-sandbox", "@foundry/anvil-gates", "@foundry/agent-drivers", "@foundry/visual-qa", "@foundry/decision-gateway", "@foundry/orchestrator"]`

## 2. Subcommands & Owned Symbols

| Module | Primary Symbols | Command & Runtime Guarantees |
| :--- | :--- | :--- |
| `packages/cli/src/init-generator.ts` | `initializeTargetCartridge`, `detectRepositoryStack` | `foundry init`: auto-detects TypeScript/JavaScript (`pnpm`/`yarn`/`npm`), Go, Rust, Python, and Java target stacks; supports `--sibling-link <alias>:<upstreamProjectId>` and `--with-guard-die` (`.foundry/guards.mjs` scaffolding); generates and self-validates `.foundry/manifest.yaml` via `parseCartridgeManifestYaml`; scaffolds missing Turn-0 governance files (`CLAUDE.md`, `AGENTS.md`, `LESSONS.md`, `docs/code-standards.md`) without overwriting existing files unless `--force` is specified. |
| `packages/cli/src/daemon-runtime.ts` | `FoundryDaemonRuntime` | `foundry daemon <recover\|run-once\|start>`: composes `FoundryStateStore`, `CrucibleSandboxManager`, `HourlyResourceSweeper` (`runHourlySweep`), `HostSlotGovernor`, `HeterogeneousRoleDispatcher`, `VisualQaPipeline`, `DecisionGatewayService` (`LocalApiCli`, `GitHubComment`, `WeComCard`, `SlackInteractive`, `FeishuCard`), `DecisionWebhookServer` (with live slot telemetry `/metrics` and bilingual 3-step Workbench Cockpit `/dashboard`), and `FoundryOrchestrator` with non-overlapping poll ticks, throttled `soakEvalIntervalMs` (`60s`) idle soak evaluation (immediate on newly merged `SOAKING` tasks), `WorkbenchControllerPort` methods (`listWorkbenchProjects`, `onboardLocalRepository`, `enqueueWorkbenchTask`, `inspectTaskDiff`, `deliverTaskBranch` exporting `refs/heads/foundry/<taskId>` via `git fetch` and pinning `refs/foundry/tasks/<taskId>` in the bare mirror), and clean `SIGINT`/`SIGTERM` teardown. |
| `packages/cli/src/cli-runner.ts` | `runFoundryCli`, `normalizeLoopbackConnectHost` | Implements `init`, `doctor` (Node/Git, `WorktreePathPolicy`, SQLite WAL + audit hash-chain check, `PATH` agent CLI discovery, and `areDriversOrthogonal` validation), `enqueue`, `status`, `decide` (live signed HTTP webhook normalizing wildcard `0.0.0.0`/`::` listen hosts to `127.0.0.1`, or `--direct-store` HMAC-verified resolution), `retro` (`NightlyRetroAuditor` with `--dry-run`), and `daemon` (wiring Slack, Feishu, WeCom, GitHub, slot, and disk-watermark env settings into `FoundryDaemonRuntime`). |
| `deploy/docker/seed-demo-cartridge.mjs` & `deploy/docker/sandbox-clis/*` | Container Trial Seeder & Stand-In Shims | Seeds `acme-billing-service` (`demo-bugfix-001` + `demo-redline-002`) inside `open-agentic-foundry:local` containers; `sandbox-clis/claude` matches task intent strictly against the `Task <id>: <title>` header line so orchestrator redline-warning boilerplate never cross-contaminates non-redline tasks. |

## 3. Verification

```bash
pnpm guard:oss
pnpm typecheck
pnpm vitest run packages/cli
```
