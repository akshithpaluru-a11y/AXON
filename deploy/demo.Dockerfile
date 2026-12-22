# AXON's public read-only demo, run as a Hugging Face Docker Space. scripts/hf-space.sh copies this file into the
# Space as its Dockerfile. AXON_DEMO=1 makes the API refuse every change and stops every signal short of a trade, even
# a paper one. The demo has its own fresh database, no broker keys (AXON_ALPACA=off; the server refuses to start in demo
# mode without it) and no long-history download.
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
# A frozen copy of the SPX options test (scripts/options-test.ts) so the demo's SPX page has results to show.
COPY deploy/options-test.json ./deploy/options-test.json
# Spaces run the container as uid 1000 (the image's bun user). The database lives in /app/data and resets whenever
# the Space restarts.
RUN mkdir -p /app/data && chown -R 1000:1000 /app/data
USER 1000
ENV AXON_DEMO=1 \
    AXON_ALPACA=off \
    AXON_DEEP_REFRESH=off \
    AXON_SERVE_WEB=1 \
    AXON_HOST=0.0.0.0 \
    AXON_PORT=7860 \
    AXON_DB=/app/data/axon.db \
    AXON_KRAKEN_BOOKS=0 \
    AXON_OPTIONS_TEST=/app/deploy/options-test.json
EXPOSE 7860
CMD ["bun", "run", "server/index.ts"]
