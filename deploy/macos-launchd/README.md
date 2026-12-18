# 24/7 Mac mini `launchd` Production Deployment

This directory provides unattended macOS `launchd` service templates and a fail-closed installer for running `open-agentic-foundry` 24/7 on a dedicated Mac mini host.

## Services Installed

1. **`io.logibricks.foundry.daemon`** (`io.logibricks.foundry.daemon.plist.template`):
   - Runs `foundry daemon start` continuously with crash-recovery `KeepAlive`, `65,536` file-descriptor soft limit, SQLite WAL state persistence, `/dashboard` console, `/metrics` Prometheus exposition, and inbound HTTP/HTTPS `DecisionGateway` webhooks.
2. **`io.logibricks.foundry.retro`** (`io.logibricks.foundry.retro.plist.template`):
   - Runs `foundry retro` nightly at `02:30` local time (`StartCalendarInterval`), advancing `LESSONS.md` (`Spark`) and promoting `Seen >= 3×` recurring patterns into `docs/code-standards.md` (`Alloy`).

## Installation

```bash
pnpm install --frozen-lockfile
pnpm build

# Render and validate plists with `plutil -lint` without mutating host data/worktree directories or loading into launchctl:
FOUNDRY_DECISION_HMAC_SECRET="$(openssl rand -hex 32)" \
FOUNDRY_WORKTREE_ROOT="${HOME}/Documents/GitHub/worktrees.repo" \
bash ./deploy/macos-launchd/install-launchd.sh --render-only ./.scratch/launchd-preview

# Install and bootstrap into ~/Library/LaunchAgents (mode 0600):
FOUNDRY_DECISION_HMAC_SECRET="$(openssl rand -hex 32)" \
FOUNDRY_WORKTREE_ROOT="${HOME}/Documents/GitHub/worktrees.repo" \
bash ./deploy/macos-launchd/install-launchd.sh --install
```

## Observability & Uninstallation

- **Healthcheck**: `curl -fsS http://127.0.0.1:4310/healthz`
- **Status Console**: `http://127.0.0.1:4310/dashboard`
- **Prometheus Metrics**: `http://127.0.0.1:4310/metrics`
- **Uninstall**: `bash ./deploy/macos-launchd/install-launchd.sh --uninstall`
