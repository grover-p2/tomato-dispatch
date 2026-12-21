# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS base
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates tini && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
ENTRYPOINT ["/usr/bin/tini","--"]

FROM base AS dependencies
COPY package*.json tsconfig.json ./
RUN npm ci --include=dev --no-audit --no-fund

FROM dependencies AS migrate
COPY prisma prisma
USER node
CMD ["node","node_modules/prisma/build/index.js","migrate","deploy"]

FROM dependencies AS build
COPY src src
COPY test test
RUN npm run build && npm test && npm prune --omit=dev --no-audit --no-fund

FROM base AS runtime
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist/src ./dist/src
COPY package.json ./
USER node
EXPOSE 3000
CMD ["node","dist/src/api.js"]

# Single web-service target for evaluation. Includes the migration CLI.
FROM migrate AS evaluation
COPY --from=build /app/dist/src ./dist/src
COPY scripts/boot.mjs scripts/smoke-public.mjs ./scripts/
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=45s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/ready').then(r=>process.exit(r.ok?0:1))"]
CMD ["node","scripts/boot.mjs"]
