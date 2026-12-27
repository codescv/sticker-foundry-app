# syntax=docker/dockerfile:1.7
# Sticker Foundry Cloud Run Relay (pure API + WSS, zero SPA static hosting).
# Build from the REPO ROOT:
#   docker build -f apps/relay/Dockerfile -t sticker-foundry-relay .

# ───────────── build stage ─────────────
FROM node:22-slim AS build
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true
RUN npm install -g "pnpm@^10.34.5"
WORKDIR /repo

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages/protocol ./packages/protocol
COPY apps/relay ./apps/relay
RUN pnpm install --frozen-lockfile --filter @sticker-foundry/relay...
RUN pnpm --filter @sticker-foundry/relay run build
RUN pnpm --filter @sticker-foundry/relay deploy --prod --legacy /out

# ───────────── runtime stage ─────────────
FROM gcr.io/distroless/nodejs22-debian12:nonroot
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080
COPY --from=build --chown=nonroot:nonroot /out/package.json ./package.json
COPY --from=build --chown=nonroot:nonroot /out/node_modules ./node_modules
COPY --from=build --chown=nonroot:nonroot /repo/apps/relay/dist ./dist
USER nonroot
EXPOSE 8080
CMD ["dist/index.js"]
