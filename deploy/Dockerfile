# syntax=docker/dockerfile:1.7
# AgentSwarm — Multi-stage production image (Node 22+ LTS with built-in node:sqlite, zero native C++ deps)
# Build from repository root:
#   docker build -f deploy/Dockerfile -t agentswarm:latest .

ARG NODE_VERSION=22-alpine

# ---------------------------------------------------------------------------
# Stage 1: Install workspace deps and build all packages (core, packs, server, cli, web)
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION} AS builder

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PNPM_HOME="/pnpm" \
    PATH="/pnpm:$PATH"

RUN (corepack enable && corepack prepare pnpm@12.14.0 --activate) || npm install -g pnpm@12.14.0

WORKDIR /app

# Copy workspace manifests first for better layer caching
COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY pnpm-lock.yaml* ./
COPY packages ./packages
COPY skills ./skills

# Install dependencies (frozen lockfile when present), compile TS + Web SPA, then prune devDependencies
RUN if [ -f pnpm-lock.yaml ]; then \
      pnpm install --frozen-lockfile; \
    else \
      pnpm install; \
    fi \
 && pnpm build \
 && pnpm prune --prod \
 && rm -rf packages/*/test

# ---------------------------------------------------------------------------
# Stage 2: Minimal non-root production runtime
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION} AS runner

ENV NODE_ENV=production \
    AGENTSWARM_HOST=0.0.0.0 \
    AGENTSWARM_PORT=8765 \
    AGENTSWARM_DATA_DIR=/data \
    AGENTSWARM_DEFAULT_PROJECT=default \
    AGENTSWARM_DEFAULT_PACK=ctf

# Create dedicated non-root user and persistent data directory (SQLite WAL + content-addressed blobs)
RUN addgroup -S agentswarm \
 && adduser -S -G agentswarm -h /app -s /sbin/nologin agentswarm \
 && mkdir -p /data/blobs \
 && chown -R agentswarm:agentswarm /data

WORKDIR /app

# Copy built monorepo artifacts, pruned prod node_modules, and bundled SKILL.md templates
COPY --from=builder --chown=agentswarm:agentswarm /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=agentswarm:agentswarm /app/node_modules ./node_modules
COPY --from=builder --chown=agentswarm:agentswarm /app/packages ./packages
COPY --from=builder --chown=agentswarm:agentswarm /app/skills ./skills

# Expose `agentswarm` CLI directly on PATH so `agentswarm serve`, `agentswarm token`, `agentswarm kb` work everywhere
RUN printf '#!/bin/sh\nexec node /app/packages/cli/dist/bin.js "$@"\n' > /usr/local/bin/agentswarm \
 && chmod 0755 /usr/local/bin/agentswarm

VOLUME ["/data"]
EXPOSE 8765

USER agentswarm

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.AGENTSWARM_PORT || 8765) + '/api/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["agentswarm", "serve"]
