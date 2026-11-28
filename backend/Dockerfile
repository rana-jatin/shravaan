# The voice server. There is no build step — Node runs the TypeScript sources
# directly (--experimental-strip-types) — so this image is the sources plus
# their runtime dependencies. Build context is the REPO ROOT, because the
# server imports `protocol`, `shared`, `safety` and `ai` through workspace
# links. A package left out of the COPY lines below still installs (npm ci
# links a workspace whose folder is missing without complaint) and then the
# server dies at boot with ERR_MODULE_NOT_FOUND, so add both lines for a new one.
FROM node:22-bookworm-slim
WORKDIR /app

# `npm ci` needs every workspace's package.json to agree with the lockfile,
# including the two browser apps this image never runs.
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY protocol/package.json protocol/package.json
COPY shared/package.json shared/package.json
COPY safety/package.json safety/package.json
COPY ai/package.json ai/package.json
COPY backend/package.json backend/package.json
COPY frontend/package.json frontend/package.json
COPY mobile/package.json mobile/package.json
RUN npm ci --omit=dev

COPY protocol protocol
COPY shared shared
COPY safety safety
COPY ai ai
COPY backend backend

# From backend/, because HOLDING_AUDIO_DIR defaults to ../ai/assets/holding
# relative to where the server starts — the same place `npm run dev` starts it.
WORKDIR /app/backend

# Liveness, on the same port as everything else (src/transport/health.ts).
# node rather than curl, which the slim image does not have. Railway ignores
# HEALTHCHECK and uses its own setting; point that at /readyz.
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e","fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# NOT `npm run start`. That passes --env-file=../.env, and Node refuses to start
# at all when the file is missing, which in a container it always is: this
# image could never boot, under compose or anywhere else. The environment
# comes from the platform (compose's env_file, Railway's variables) instead.
CMD ["node", "--experimental-strip-types", "src/server.ts"]
