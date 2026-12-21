FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json tsconfig.json ./
RUN npm ci

FROM dependencies AS migrate
COPY prisma prisma
USER node
CMD ["npm","run","migrate"]

FROM dependencies AS build
COPY src src
COPY test test
RUN npm run build && npm test && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
EXPOSE 3000
CMD ["node","dist/src/api.js"]

