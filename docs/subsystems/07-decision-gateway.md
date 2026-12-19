# Subsystem 7: Human Decision Gateway & Webhooks (`@foundry/decision-gateway`)

## 1. Responsibility & Architectural Boundary

`packages/decision-gateway` (`@foundry/decision-gateway`) provides non-blocking human-in-the-loop escalation when autonomous execution hits an Anvil Gate `G1` redline, specification conflict, visual UX discrepancy, or 3-round review deadlock. Parked tasks transition atomically to `AWAITING_HUMAN`, release all `Light`/`Heavy` compute slots immediately, and resume only upon cryptographically verified callbacks bound to `(ticketId, selectedOptionId, reviewedHeadSha)`.

- **Package**: `@foundry/decision-gateway` (`packages/decision-gateway/src/index.ts`)
- **Allowed `@foundry/*` Dependencies**: `["@foundry/contracts", "@foundry/state-store"]`

## 2. Owned Modules & Exported Symbols

| Module | Primary Symbols | Security & Failure Semantics |
| :--- | :--- | :--- |
| `packages/decision-gateway/src/crypto.ts` | `DecisionHmacSigner`, `timingSafeHexEqual`, `sha256Hex` | Rejects short (`< 16` byte) or placeholder `FOUNDRY_DECISION_HMAC_SECRET` values; signs `DecisionTicket`, direct resolution envelopes, 15-minute SHA-bound dashboard option action tokens (`signDashboardOptionToken` / `verifyDashboardOptionToken`), and 15-minute Workbench operator session tokens (`signWorkbenchSessionToken` / `verifyWorkbenchSessionToken`) with HMAC-SHA256, enforcing constant-time `crypto.timingSafeEqual` (`SIGNATURE_INVALID`). |
| `packages/decision-gateway/src/ports.ts` | `DecisionChannelAdapter`, `InboundWebhookRequest`, `ParsedWebhookOutcome`, `WorkbenchControllerPort` | Hexagonal channel adapter contract separating cryptographic envelope verification (`challenge` / `ignored` / `decision`) from state-store mutation, plus an optional hexagonal `WorkbenchControllerPort` decoupling local Git onboarding, task dispatch, unified diff inspection, and branch export from `@foundry/cli`. |
| `packages/decision-gateway/src/gateway-service.ts` | `DecisionGatewayService` | Emits signed `DecisionTicket` records, invokes `FoundryStateStore.parkTaskForDecision`, triggers synchronous `onSlotsReleased` callbacks before outbound notifications, re-verifies stored ticket HMAC integrity on callback, and delegates atomic resolution to `FoundryStateStore.resolveDecisionTicket`. |
| `packages/decision-gateway/src/webhook-server.ts` | `DecisionWebhookServer` | Native `node:http` / `node:https` server supporting direct TLS ingress, bounded raw body reading (`maxBodyBytes`, HTTP `413`), deterministic socket teardown, `/healthz`, `/metrics` (Prometheus OpenMetrics), `/api/v1/status` (token-free JSON telemetry), `/api/v1/dashboard/state` & `POST /api/v1/dashboard/decide`, `/api/v1/tasks/:taskId/audit`, `/api/v1/tasks/:taskId/diff`, `POST /api/v1/workbench/projects`, `POST /api/v1/workbench/tasks`, `POST /api/v1/workbench/tasks/:taskId/deliver`, `/dashboard` (bilingual `中文 / EN` 3-step Swiss-Industrial Workbench Cockpit), `/api/v1/decisions/:ticketId`, `/api/v1/decisions/:ticketId/resolve`, and `/api/v1/webhooks/:channel`. |
| `packages/decision-gateway/src/observability.ts` | `buildControlPlaneStatusSnapshot`, `renderPrometheusMetrics`, `renderDashboardHtml` | Exposes 13-state task counts, Light/Heavy slot utilization, open `DecisionTicket`s, registered projects, audit hash-chain status, memory RSS, uptime, a bilingual (`中文 / EN`, defaulting to `中文`) 3-step Workbench Cockpit (`1. Onboard Repo` → `2. Dispatch Task` → `3. Inspect Highlighted Git Diff & One-Click Export Branch`), and an inline clickable **Task Audit Ledger Inspector** across Prometheus OpenMetrics and offline Swiss-Industrial HTML (`--foundry-obsidian`, `--foundry-ember`, `--foundry-tempered-teal`, `tabular-nums`, zero emojis). |
| `packages/decision-gateway/src/adapters/local-api-cli.ts` | `LocalApiCliAdapter`, `LocalDecisionCliClient` | Signs and verifies `foundry decide` operator requests using `X-Foundry-Signature`, `X-Foundry-Timestamp`, and `X-Foundry-Delivery-Id`. |
| `packages/decision-gateway/src/adapters/github-comment.ts` | `GitHubWebhookCommentAdapter` | Verifies `X-Hub-Signature-256` over raw bytes and `X-GitHub-Delivery`, enforces maintainer allowlist / `OWNER`/`MEMBER`/`COLLABORATOR` association (`UNAUTHORIZED_ACTOR`), and parses `/foundry decide <ticketId> <optionId> --sha <sha>`. |
| `packages/decision-gateway/src/adapters/wecom-card.ts` | `WeComCardAdapter` | Implements Enterprise WeChat (`WeCom`) sorted SHA-1 `msg_signature` verification, 32-byte PKCS#7 `AES-256-CBC` encryption/decryption with `CorpID` framing checks, `GET` `echostr` URL verification, and `template_card` (`button_interaction`) callback resolution. |
| `packages/decision-gateway/src/adapters/slack-interactive.ts` | `SlackInteractiveAdapter` | Verifies `X-Slack-Signature` (`v0=<hmac_sha256>`) and `X-Slack-Request-Timestamp` `±300s` replay window over form-encoded or JSON Block Kit `block_actions` payloads (`slack-webhook`). |
| `packages/decision-gateway/src/adapters/feishu-card.ts` | `FeishuCardAdapter` | Verifies `X-Lark-Signature` (`SHA-256(timestamp + nonce + encryptKey + rawBody)`), `±300s` `X-Lark-Request-Timestamp`, `url_verification` token handshakes, and interactive card button `foundry_action` callbacks (`feishu-card`). |

## 3. Task audit endpoint

`GET /api/v1/tasks/:taskId/audit` reads the same records as `foundry status --task ID --json`. URL-encode the task ID as a single path segment.

- `200 OK` returns `{ task, activeTicket, auditEvents }`. `activeTicket` contains the ticket referenced by `task.active_ticket_id`, or `null` if there is no linked ticket. `auditEvents` contains audit records keyed by the task ID in ascending sequence order.
- `404 Not Found` returns `{ "error": "Task not found" }` when the task ID is absent from the state store.

The response uses `Cache-Control: no-store`. The gateway binds to loopback by default. Deployments that expose the full audit records over a non-loopback listener should restrict access to trusted operators.

## 4. Interactive Workbench Cockpit endpoints

- `GET /api/v1/tasks/:taskId/diff` returns `{ taskId, projectId, title, state, baseSha, headSha, exportedBranch, commitMessage, diffStat, patchText, sourceRepoPath, canDeliverToSourceRepo }` (supporting both committed Crucible revisions and live uncommitted `IMPLEMENTING` worktrees, or `404` when unknown).
- `POST /api/v1/workbench/projects`, `POST /api/v1/workbench/tasks`, and `POST /api/v1/workbench/tasks/:taskId/deliver` require a valid 15-minute `X-Foundry-Workbench-Token` + `X-Foundry-Timestamp` issued solely by `GET /api/v1/dashboard/state` (never exposed on `/api/v1/status`), failing closed with `401 SIGNATURE_INVALID` when missing, expired, or forged.

## 5. Verification

```bash
pnpm guard:oss
pnpm typecheck
pnpm vitest run packages/decision-gateway
```
