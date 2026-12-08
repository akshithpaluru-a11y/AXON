# AXON on a cloud server (Fly.io), so the paper bot keeps trading while the Mac is asleep or offline.
# Build:  fly deploy   (Fly builds this remotely; no local Docker needed)
FROM oven/bun:1.3 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1.3-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/web/dist ./web/dist
COPY package.json tsconfig.json ./
COPY server ./server
COPY shared ./shared
COPY deploy ./deploy
COPY scripts/cloud-start.sh ./scripts/cloud-start.sh
# The database lives on the Fly volume mounted at /app/data (see fly.toml).
ENV AXON_SERVE_WEB=1 \
    AXON_HOST=0.0.0.0 \
    AXON_PORT=7340 \
    AXON_DB=/app/data/axon.db \
    AXON_KRAKEN_BOOKS=0
EXPOSE 7340
CMD ["sh", "scripts/cloud-start.sh"]
