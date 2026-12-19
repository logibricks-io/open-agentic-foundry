> **English** · [简体中文](README.zh-CN.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./brand/svg/foundry-banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./brand/svg/foundry-banner-light.svg" />
    <img alt="Open Agentic Foundry — Autonomous Agents. Mechanical Laws. Tempered Software." src="./brand/svg/foundry-banner-dark.svg" width="100%" />
  </picture>
</p>

# Open Agentic Foundry

A standalone, polyglot-agnostic autonomous software R&D control plane for engineering teams—turning probabilistic coding agents into a deterministic, self-evolving delivery factory from requirement triage to staged release.

---

## Status

**v0.1.0-alpha (Milestones 1–5 Complete — Full Control Plane, Bilingual 3-Step Web Workbench Cockpit, `foundry` CLI, Docker Trial Stack, 8-Trap Proving Ground & 24/7 `launchd` Daemon Verified).**  
All nine workspace packages (`@foundry/contracts`, `@foundry/state-store`, `@foundry/crucible-sandbox`, `@foundry/anvil-gates`, `@foundry/agent-drivers`, `@foundry/visual-qa`, `@foundry/decision-gateway`, `@foundry/orchestrator`, and `@foundry/cli`), subsystem specifications ([docs/subsystems/README.md](docs/subsystems/README.md)), enterprise webhook adapters (`CLI`, `GitHub`, `WeCom`, `Slack`, `Feishu`), bilingual (`中文 / EN`) 3-step Web Workbench Cockpit & Prometheus metrics (`/dashboard` & `/metrics`), Docker local trial stack ([deploy/docker/README.md](deploy/docker/README.md)), macOS 24/7 daemon installer ([deploy/macos-launchd/README.md](deploy/macos-launchd/README.md)), Tier-1/Tier-4 chaos & 72h burn-in suites (`tests/chaos/`), and Tier-2/Tier-3 single-repo & multi-repo proving ground suites (`tests/proving-ground/`) are implemented and verified.

---

## Why Open Agentic Foundry?

Most multi-agent coding pipelines collapse after a few hundred commits because they rely on **conversational prompt promises** rather than **mechanical system invariants**, and because they couple workflow scripts inside a single repository.

`open-agentic-foundry` enforces strict separation and deterministic verification:

- **Control Plane vs. Cartridge Plane**: Target repositories (TypeScript, Go, Rust, Java, Python—single-repo or multi-repo ecosystems) take **zero runtime dependencies** on Foundry. Any repo plugs in via a declarative `.foundry/manifest.yaml` cartridge.
- **7 Specialized Roles + Orthogonal Model Pairing**: Pairs distinct model families across implementation (e.g., `Claude Code`) and adversarial review (e.g., `Codex` / `Antigravity`) so no model family ever grades its own blind spots.
- **4 Non-LLM Anvil Gates (`G1–G4`)**:
  - `G1` **Scope & Redline Fence** — blocks unauthorized edits to workflows, migrations, permissions, or dirty-tree accidental deletions.
  - `G2` **Zero-Leakage & Die Guard** — scans for secrets, binary blobs, personal paths, and runs `< 5s` architectural guard dies.
  - `G3` **Mechanical Revert-to-Red** — physically reverts non-test production files in an isolated Crucible worktree and runs the new test to *prove* it fails (`Red`) before the fix and passes (`Green`) after, rejecting tautological tests at zero reviewer token cost.
  - `G4` **Commit Audit Ledger** — enforces structured before/after reproduction, verification evidence, and explicit `Not run:` boundaries.
- **Multi-Repo `RepoGraph` & Paired Task Capsules**: Native `SiblingLinkResolver` and cross-repo DAG scheduling for coupled upstream/downstream repositories inside isolated worktrees.
- **Non-Blocking `DecisionGateway`**: Parks ambiguous or redline-touching tasks in SQLite WAL (`AWAITING_HUMAN`), frees compute slots immediately, and resumes via HMAC-verified inbound HTTPS webhooks (`CLI`, `GitHub`, `WeCom`, `Slack`).
- **4-Stage Self-Evolving Rule Flywheel**: Nightly retrospectives harden escaped defects from **Spark** (`LESSONS.md`) → **Alloy** (`docs/code-standards.md` at `>= 3` occurrences) → **Die** (`tests/guards/*`) → **Twin-Die** (package-level guard hooks).

---

## Requirements

- **Node.js** `>= 22.0.0`
- **pnpm** `>= 10.0.0`
- **Git** `>= 2.40` (with `git worktree` support)
- **Host OS**: macOS (`launchd` 24/7 host supported), Linux (`systemd`), or Docker (`node:24-slim`)
- At least two headless coding agent CLIs installed on `PATH` from distinct model families for orthogonal pairing (e.g., `codex`, `grok`, `kimi`, `claude`, `agy`, `cursor-agent`)

---

## Quick start

### 1. Install & Launch the Web Workbench Cockpit

```bash
git clone https://github.com/logibricks-io/open-agentic-foundry.git
cd open-agentic-foundry

pnpm install
pnpm build

# Verify host toolchain, orthogonal agent CLIs, worktree root, and SQLite WAL store
pnpm foundry doctor

# Start the control plane in safe Shadow Delivery mode (never mutates your checked-out branch)
export FOUNDRY_WORKTREE_ROOT="$HOME/Documents/GitHub/worktrees.repo"
export FOUNDRY_DECISION_HMAC_SECRET="$(openssl rand -hex 32)"
export FOUNDRY_DRIVER_IMPLEMENTER="codex"
export FOUNDRY_DRIVER_REVIEWER="grok"
pnpm foundry daemon start --shadow-merge
```

Open **`http://127.0.0.1:4310/dashboard`** (supports one-click **`中文 / EN`** switching) to run the complete 3-step loop in your browser:

1. **Step 1 — Connect Local Git Repository**: Paste any local Git directory path (e.g. `~/workspace/my-service`) and click **Connect / Sync Repo**. Foundry auto-detects the language/test stack, scaffolds `.foundry/manifest.yaml`, and creates an isolated bare mirror without touching your active working tree.
2. **Step 2 — Dispatch Engineering Task**: Choose priority (`P0–P3`), enter your requirement, and click **Dispatch Task Now**. Foundry provisions an isolated `git worktree` Crucible, runs the Implementer, enforces Anvil Gates `G1–G4` (including physical `Revert-to-Red` proof and non-blocking `AWAITING_HUMAN` redline approval cards right in the browser), and runs an orthogonal Adversarial Reviewer.
3. **Step 3 — Inspect Highlighted Diff & One-Click Deliver Branch**: Open **DIFF & DELIVER** on any `READY_TO_MERGE` task to review the syntax-highlighted unified Git diff, Gate `G4` Commit Audit Ledger, and SHA-256 hash-chained audit trail, then click **Deliver Branch to Local Repo** to export `foundry/<taskId>` cleanly into your source repository and reap the temporary worktree.

### 2. Headless CLI Commands

```bash
# Scaffold `.foundry/manifest.yaml` and optional `.foundry/guards.mjs` die in a target repository
pnpm foundry init --target /path/to/target-repo --with-guard-die

# Enqueue a task directly from the terminal or CI
pnpm foundry enqueue \
  --register-manifest /path/to/target-repo/.foundry/manifest.yaml \
  --source-repo /path/to/target-repo \
  --title "Clamp negative coupon discounts in src/pricing.ts" \
  --priority 1

# Inspect queue state, open DecisionTickets, or a single task's SHA-256 audit chain
pnpm foundry status
pnpm foundry status --task <task-id> --json

# Resolve an open DecisionTicket from the terminal
pnpm foundry decide <ticket-id> --option unlock-redline --sha <candidate-sha>
```

---

## Configuration

| Variable | Required | Description |
|---|---|---|
| `FOUNDRY_PORT` | no | Local daemon & inbound webhook HTTP port (default `4310`). |
| `FOUNDRY_DATA_DIR` | no | Directory for SQLite WAL database and audit artifacts (default `./.foundry-state`). |
| `FOUNDRY_WORKTREE_ROOT` | yes | Unified directory where isolated per-task git worktrees (`Crucibles`) are created and reaped. |
| `FOUNDRY_LIGHT_SLOTS` | no | Max concurrent light tasks (triage, coding, single-file tests; default `4`). |
| `FOUNDRY_HEAVY_VERIFY_SLOTS` | no | Max concurrent full builds, benchmark runs, or Playwright 2x recordings (default `1`). |
| `GITHUB_TOKEN` | no | Scoped token for reading remote GitHub issues/PRs and publishing releases (not needed for local Git Workbench delivery). |
| `FOUNDRY_DRIVER_IMPLEMENTER` | yes | Primary coding agent CLI driver (`claude-code`, `codex`, `grok`, `kimi`, `antigravity`, `cursor`, `zcode`). |
| `FOUNDRY_DRIVER_REVIEWER` | yes | Orthogonal adversarial reviewer CLI driver from a distinct model family (e.g., `grok` or `kimi` when implementer is `codex`). |
| `FOUNDRY_DRIVER_ARCHITECT_VQA` | no | Multimodal agent driver for UI Playwright 2x scene planning and nightly retro audits. |
| `FOUNDRY_DECISION_CHANNELS` | no | Enabled human-in-the-loop channels (`local-api,github-comment,wecom-card,slack-webhook,feishu-card`). |
| `FOUNDRY_DECISION_HMAC_SECRET` | yes | 32-byte hex secret signing outbound `DecisionTicket` tokens and inbound callbacks. |

Secrets come from the environment. Never commit them. See [.env.example](.env.example) for the complete template.

---

## Project layout

```text
open-agentic-foundry/
├── CLAUDE.md                           # Turn-0 forced agent context (@AGENTS.md + @LESSONS.md)
├── AGENTS.md                           # Progressive routing table & public OSS zero-leakage redlines
├── LESSONS.md                          # Spark ledger for self-evolving rule hardening
├── SECURITY.md                         # Harm-First security boundary & disclosure policy
├── brand/                              # "The Orthogonal Anvil" SVG marks, banners & brand guidelines
├── docs/
│   ├── architecture/
│   │   └── 00-master-blueprint.md      # Full system architecture & M1-M5 implementation specification
│   ├── code-standards.md               # Alloy ledger: verification & commit audit rules
│   └── subsystems/                     # Owning design contracts per subsystem
├── examples/
│   └── cartridge-manifest.example.yaml # Reference `.foundry/manifest.yaml` for target repos
├── packages/                           # Modular TypeScript workspace packages (M1-M3)
└── tests/                              # Architectural guards, SIGKILL chaos suite & 8-trap proving ground
```

---

## Development & Local Docker Trial

```bash
pnpm guard:oss           # Zero-leakage, secret, binary, and architectural boundary dies (< 5s)
pnpm guard:commit        # Gate G4 CommitAuditLedger verification on HEAD before git push
pnpm typecheck           # Workspace-wide TypeScript project references check
pnpm test                # Full deterministic guard, unit, chaos & 8-trap proving-ground suite
pnpm test:chaos          # Tier-1 SIGKILL crash-recovery, lease-fencing & 72h burn-in chaos suite
pnpm test:proving-ground # Tier-2 8-trap & Tier-3 multi-repo PairedCapsule proving ground
pnpm build               # Build all 9 workspace packages
```

To trial-run and debug the full control plane locally in Docker (with zero external API keys, live `/dashboard` on `http://127.0.0.1:4310/dashboard`, and interactive `AWAITING_HUMAN` approval):

```bash
docker compose up -d --build
docker compose exec foundry foundry doctor
docker compose exec foundry node /app/deploy/docker/seed-demo-cartridge.mjs
docker compose exec foundry foundry status
```

See [deploy/docker/README.md](deploy/docker/README.md) for the step-by-step live webhook approval and container restart debugging guide.

---

## Contributing

1. Read [AGENTS.md](AGENTS.md), [docs/code-standards.md](docs/code-standards.md), and [docs/architecture/00-master-blueprint.md](docs/architecture/00-master-blueprint.md) before opening a change.
2. Every bug fix or behavioral guard must demonstrate **Red before the fix** and **Green after** (`Mechanical Revert-to-Red`) and update its owning `docs/subsystems/*.md` contract in the same commit.
3. Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) and are written in **English**.

---

## License

[MIT License](LICENSE) — Copyright (c) 2026 LogiBricks.AI Labs.
