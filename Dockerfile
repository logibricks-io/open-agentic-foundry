# syntax=docker/dockerfile:1

# ==============================================================================
# Stage 1: Builder — Compile TypeScript workspace & run OSS zero-leakage guard
# ==============================================================================
FROM node:24-slim AS builder

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json tsconfig.json ./
COPY CLAUDE.md AGENTS.md LESSONS.md SECURITY.md ./
COPY docs ./docs
COPY scripts ./scripts
COPY examples ./examples
COPY brand ./brand
COPY deploy ./deploy
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/state-store/package.json ./packages/state-store/package.json
COPY packages/crucible-sandbox/package.json ./packages/crucible-sandbox/package.json
COPY packages/anvil-gates/package.json ./packages/anvil-gates/package.json
COPY packages/agent-drivers/package.json ./packages/agent-drivers/package.json
COPY packages/visual-qa/package.json ./packages/visual-qa/package.json
COPY packages/decision-gateway/package.json ./packages/decision-gateway/package.json
COPY packages/orchestrator/package.json ./packages/orchestrator/package.json
COPY packages/cli/package.json ./packages/cli/package.json

RUN pnpm install --frozen-lockfile

COPY packages ./packages

RUN node ./scripts/guard-oss.mjs && pnpm clean && pnpm build && test -f ./packages/cli/dist/bin.js

# ==============================================================================
# Stage 2: Production & Local Trial Runtime (`node:24-slim` + `git` + `tini`)
# ==============================================================================
FROM node:24-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder /app/CLAUDE.md /app/AGENTS.md /app/LESSONS.md ./
COPY --from=builder /app/docs ./docs
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/examples ./examples
COPY --from=builder /app/deploy/docker ./deploy/docker

RUN chmod 0755 /app/packages/cli/bin/foundry.mjs \
  && ln -sf /app/packages/cli/bin/foundry.mjs /usr/local/bin/foundry \
  && mkdir -p /opt/foundry-sandbox-clis \
  && cp /app/deploy/docker/sandbox-clis/claude /opt/foundry-sandbox-clis/claude \
  && cp /app/deploy/docker/sandbox-clis/codex /opt/foundry-sandbox-clis/codex \
  && chmod 0755 /opt/foundry-sandbox-clis/claude /opt/foundry-sandbox-clis/codex \
  && chmod 0755 /app/deploy/docker/seed-demo-cartridge.mjs \
  && mkdir -p /var/lib/foundry/home /var/lib/foundry/data /var/lib/foundry/worktrees.repo \
  && printf "[user]\n\tname = LogiBricks.AI Labs\n\temail = contact@logibricks.ai\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n" > /var/lib/foundry/home/.gitconfig \
  && chown -R node:node /var/lib/foundry /app

ENV NODE_ENV=production \
    HOME=/var/lib/foundry/home \
    FOUNDRY_HOST=0.0.0.0 \
    FOUNDRY_PORT=4310 \
    FOUNDRY_DATA_DIR=/var/lib/foundry/data \
    FOUNDRY_WORKTREE_ROOT=/var/lib/foundry/worktrees.repo \
    FOUNDRY_LIGHT_SLOTS=4 \
    FOUNDRY_HEAVY_VERIFY_SLOTS=1 \
    FOUNDRY_DISK_GC_WATERMARK_PCT=75

USER node

EXPOSE 4310

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.FOUNDRY_PORT || '4310') + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "foundry"]
CMD ["daemon", "start"]
