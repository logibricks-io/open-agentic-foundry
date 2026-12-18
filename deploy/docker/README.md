# Local Docker Trial Run & Interactive Debugging Guide

`open-agentic-foundry` ships a zero-leakage multi-stage `Dockerfile` (`node:24-slim` + `git` + `tini` PID-1 process reaper) and `docker-compose.yml` bound strictly to `127.0.0.1:4310`.

By default, `docker-compose.yml` prepends `/opt/foundry-sandbox-clis` (`claude` and `codex` deterministic NDJSON stand-in CLIs) so you can trial-run and debug the entire **7-Role Autonomous Loop + Mechanical `Revert-to-Red` + Harm-First `AWAITING_HUMAN` Decision Gateway + Live Web Dashboard** locally with **zero external API keys**.

## 1. Start the Local Control Plane

```bash
docker compose up -d --build
docker compose ps
```

Open the live endpoints on your host:

- **Dashboard Console**: `http://127.0.0.1:4310/dashboard`
- **JSON Control-Plane Snapshot**: `http://127.0.0.1:4310/api/v1/status`
- **Prometheus Metrics**: `http://127.0.0.1:4310/metrics`
- **Healthcheck**: `http://127.0.0.1:4310/healthz`

## 2. Run Host/Container Diagnostics (`foundry doctor`)

```bash
docker compose exec foundry foundry doctor
```

## 3. Seed the Interactive Demo Cartridge (2 Tasks: Bugfix + Redline Halt)

```bash
docker compose exec foundry node /app/deploy/docker/seed-demo-cartridge.mjs
```

Within ~2–4 seconds:
1. **`demo-bugfix-001` (`P0`)** runs autonomously through `TRIAGING -> IMPLEMENTING -> ANVIL_GATING (G1..G4 Revert-to-Red) -> REVIEWING (Codex orthogonal review) -> READY_TO_MERGE -> SOAKING (rc)` and reaps its temporary worktree cleanly.
2. **`demo-redline-002` (`P1`)** touches `.github/workflows/nightly-audit.yml`, causing **Gate `G1` (`HarmFirstScanner`)** to halt pre-review, release all compute slots, and park the task in **`AWAITING_HUMAN`** with a signed HMAC-SHA256 `DecisionTicket`.

Inspect both tasks and the open ticket:

```bash
docker compose exec foundry foundry status
docker compose exec foundry foundry status --task demo-redline-002 --json
```

## 4. Approve the Redline Ticket Live & Watch Autonomous Resume

Extract the ticket ID and `base_head_sha` from `foundry status --task demo-redline-002 --json` (or view them on `http://127.0.0.1:4310/dashboard`), then unlock the redline over the live signed HTTP webhook:

```bash
docker compose exec foundry foundry decide <TICKET_ID> \
  --option unlock-redline \
  --sha <REVIEWED_HEAD_SHA> \
  --note "Approved workflow edit in local Docker debug session"
```

Within one daemon poll tick (`2s`), `demo-redline-002` resumes from `ANVIL_GATING`, passes physical `Revert-to-Red` + orthogonal Codex review, fast-forward merges into the bare mirror `main`, and enters `SOAKING`.

## 5. Teardown

```bash
docker compose down -v
```
