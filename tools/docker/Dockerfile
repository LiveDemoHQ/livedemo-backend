# syntax=docker/dockerfile:1.7
# story-api image. The monq image (Dockerfile_monq / Dockerfile_monq_base) is built separately and unchanged.

FROM node:22-slim AS base
ENV CI=true \
    PNPM_HOME=/pnpm \
    PUPPETEER_CACHE_DIR=/home/app/.cache/puppeteer
# tini as PID 1: forwards SIGTERM to node and reaps zombie child processes (Chrome)
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/* \
 && corepack enable && corepack prepare pnpm@10.27.0 --activate
WORKDIR /home/app

# Dependencies: this layer is cached until package.json / the lockfile change.
# --prod: devDependencies (cjs-loader, webpack-dev-server) are not needed at runtime.
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --prod
# Puppeteer's Chrome download (its postinstall) is skipped when pnpm restores the package from the cached
# store, so run it explicitly. Lands in PUPPETEER_CACHE_DIR; only re-runs when this layer rebuilds.
RUN cd node_modules/puppeteer && node install.mjs && ls "$PUPPETEER_CACHE_DIR"

FROM base AS api
COPY --from=deps /home/app/node_modules ./node_modules
COPY --from=deps /home/app/.cache/puppeteer ./.cache/puppeteer
COPY . .
# Commit SHA, reported as the OpenTelemetry service.version (src/otel.js)
ARG SERVICE_VERSION=unknown
ENV SERVICE_VERSION=${SERVICE_VERSION}
ENTRYPOINT ["/usr/bin/tini", "--", "./start-api.sh"]
