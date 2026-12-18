# Subsystem 7: Human Decision Gateway & Webhooks (`@foundry/decision-gateway`)

## 1. Responsibility & Architectural Boundary

`packages/decision-gateway` (`@foundry/decision-gateway`) provides non-blocking human-in-the-loop escalation when autonomous execution hits an Anvil Gate `G1` redline, specification conflict, visual UX discrepancy, or 3-round review deadlock. Parked tasks transition atomically to `AWAITING_HUMAN`, release all `Light`/`Heavy` compute slots immediately, and resume only upon cryptographically verified callbacks bound to `(ticketId, selectedOptionId, reviewedHeadSha)`.

- **Package**: `@foundry/decision-gateway` (`packages/decision-gateway/src/index.ts`)
- **Allowed `@foundry/*` Dependencies**: `["@foundry/contracts", "@foundry/state-store"]`

## 2. Owned Modules & Exported Symbols

| Module | Primary Symbols | Security & Failure Semantics |
| :--- | :--- | :--- |
| `packages/decision-gateway/src/crypto.ts` | `DecisionHmacSigner`, `timingSafeHexEqual`, `sha256Hex` | Rejects short (`< 16` byte) or placeholder `FOUNDRY_DECISION_HMAC_SECRET` values; signs `DecisionTicket` and direct resolution envelopes with HMAC-SHA256, enforcing constant-time `crypto.timingSafeEqual` and `±300s` timestamp skew bounds (`SIGNATURE_INVALID`). |
| `packages/decision-gateway/src/ports.ts` | `DecisionChannelAdapter`, `InboundWebhookRequest`, `ParsedWebhookOutcome` | Hexagonal channel adapter contract separating cryptographic envelope verification (`challenge` / `ignored` / `decision`) from state-store mutation. |
| `packages/decision-gateway/src/gateway-service.ts` | `DecisionGatewayService` | Emits signed `DecisionTicket` records, invokes `FoundryStateStore.parkTaskForDecision`, triggers synchronous `onSlotsReleased` callbacks before outbound notifications, re-verifies stored ticket HMAC integrity on callback, and delegates atomic resolution to `FoundryStateStore.resolveDecisionTicket`. |
| `packages/decision-gateway/src/webhook-server.ts` | `DecisionWebhookServer` | Native `node:http` / `node:https` server supporting direct TLS ingress, bounded raw body reading (`maxBodyBytes`, HTTP `413`), deterministic socket teardown, `/healthz`, `/api/v1/decisions/:ticketId`, `/api/v1/decisions/:ticketId/resolve`, and `/api/v1/webhooks/:channel`. |
| `packages/decision-gateway/src/adapters/local-api-cli.ts` | `LocalApiCliAdapter`, `LocalDecisionCliClient` | Signs and verifies `foundry decide` operator requests using `X-Foundry-Signature`, `X-Foundry-Timestamp`, and `X-Foundry-Delivery-Id`. |
| `packages/decision-gateway/src/adapters/github-comment.ts` | `GitHubWebhookCommentAdapter` | Verifies `X-Hub-Signature-256` over raw bytes and `X-GitHub-Delivery`, enforces maintainer allowlist / `OWNER`/`MEMBER`/`COLLABORATOR` association (`UNAUTHORIZED_ACTOR`), and parses `/foundry decide <ticketId> <optionId> --sha <sha>`. |
| `packages/decision-gateway/src/adapters/wecom-card.ts` | `WeComCardAdapter` | Implements Enterprise WeChat (`WeCom`) sorted SHA-1 `msg_signature` verification, 32-byte PKCS#7 `AES-256-CBC` encryption/decryption with `CorpID` framing checks, `GET` `echostr` URL verification, and `template_card` (`button_interaction`) callback resolution. |

## 3. Verification

```bash
pnpm guard:oss
pnpm typecheck
pnpm vitest run packages/decision-gateway
```
