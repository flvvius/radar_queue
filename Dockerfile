# syntax=docker/dockerfile:1.7
# Queue Radar · Single-Origin Node 22 Production Image (Fastify 5 + SQLite WAL + Vite 6 PWA)

FROM node:22-slim AS builder
WORKDIR /app

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

RUN corepack enable && corepack prepare pnpm@9.15.4 --activate

COPY package.json pnpm-lock.yaml* ./
RUN if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; else pnpm install; fi

COPY tsconfig.json vite.config.ts index.html ./
COPY public ./public
COPY src ./src
COPY server ./server

RUN pnpm build && pnpm prune --prod

FROM node:22-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NODE_OPTIONS="--experimental-sqlite --no-warnings"
ENV PORT=3001
ENV HOST=0.0.0.0
ENV DATA_DIR=/app/data
ENV DB_PATH=/app/data/radar.sqlite

RUN mkdir -p /app/data

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server ./server
COPY --from=builder /app/src ./src

VOLUME ["/app/data"]
EXPOSE 3001

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3001/api/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["sh", "-c", "NODE_ENV=production NODE_OPTIONS='--experimental-sqlite --no-warnings' ./node_modules/.bin/tsx server/index.ts"]
