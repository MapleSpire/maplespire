# --- Build stage: install all deps (incl. dev) and compile TypeScript ---
FROM node:22-alpine3.24 AS build

WORKDIR /app

COPY package.json package-lock.json* patch-automerge-peer-sync-state.mjs patch-automerge-change-observers.mjs patch-automerge-document-saves.mjs patch-automerge-cooperative-events.mjs patch-automerge-inflight-fanout.mjs patch-automerge-sync-state-lifetime.mjs patch-automerge-compaction-latch.mjs patch-automerge-strict-decode.mjs patch-automerge-chunk-coverage.mjs patch-automerge-stored-heads.mjs ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# --- Runtime stage: production deps only + compiled output ---
# The Alpine release is written out because the drill stage below takes its
# PostgreSQL client from it, and each release keeps only some majors: 3.24 has
# postgresql16-client, 3.25 does not (2026-12-28). `node:22-alpine` moved to 3.25
# by itself, and the drill image no longer built. Before changing it, build
# `--target drill`.
FROM node:22-alpine3.24 AS runtime

WORKDIR /app

ENV NODE_ENV=production

RUN apk add --no-cache su-exec

COPY package.json package-lock.json* patch-automerge-peer-sync-state.mjs patch-automerge-change-observers.mjs patch-automerge-document-saves.mjs patch-automerge-cooperative-events.mjs patch-automerge-inflight-fanout.mjs patch-automerge-sync-state-lifetime.mjs patch-automerge-compaction-latch.mjs patch-automerge-strict-decode.mjs patch-automerge-chunk-coverage.mjs patch-automerge-stored-heads.mjs ./
RUN npm ci --omit=dev

COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh /usr/local/bin/technology-assets-entrypoint

RUN mkdir -p /var/lib/maplespire/assets/technologies \
    && chown -R node:node /var/lib/maplespire/assets \
    && chmod 0755 /usr/local/bin/technology-assets-entrypoint

ENV TECHNOLOGY_ASSET_DIR=/var/lib/maplespire/assets/technologies

# Non-root by default (uid 1000, `node`), as Kubernetes (run_as_user 1000) and
# ECS (EFS access point posixUser 1000) already run it. A fresh named volume is
# seeded from the node-owned directory above. Starting the container as root
# (`user: root`) is still supported: the entrypoint repairs the volume's
# ownership, then drops to `node` with su-exec.
USER node

ENTRYPOINT ["technology-assets-entrypoint"]

EXPOSE 3001

# The same probe the Compose files use: /api/ready on PORT. The 5 s timeout is
# above 2 x the 1500 ms Redis command ceiling the readiness check can wait on.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist/index.js"]

# --- Drill stage: the same artifact, plus a matching PostgreSQL client ---
#
# Built FROM runtime rather than as its own image so the drill exercises the
# code that is deployed, byte for byte. That matters twice over: the cold-API
# stage boots `dist/index.js` from THIS image against the restored database, so
# a drill that passed is evidence about the running build and not about a
# separately-built copy of it.
#
# PG_MAJOR must match the SERVER's major version — pg_dump refuses to talk to a
# server newer than itself, and the failure is at drill time, on the day you
# upgraded Postgres and nothing else broke. Bump it with the postgres image.
FROM runtime AS drill

# Root only for the build steps below; the stage ends as `node` again.
USER root

# The drill serves no /api/ready; it reports through its own metrics port.
HEALTHCHECK NONE

ARG PG_MAJOR=16
RUN apk add --no-cache "postgresql${PG_MAJOR}-client"

# Bundles are large and written on every run; the scheduler prunes them to a
# byte budget, and this is the path that budget applies to.
ENV BACKUP_DIRECTORY=/var/lib/maplespire/backups
RUN mkdir -p "${BACKUP_DIRECTORY}" && chown -R node:node "${BACKUP_DIRECTORY}"

# Its own entrypoint: the api's repairs ownership of the asset volume, which the
# drill mounts read-only on purpose. See docker-entrypoint-drill.sh.
COPY docker-entrypoint-drill.sh /usr/local/bin/backup-drill-entrypoint
RUN chmod 0755 /usr/local/bin/backup-drill-entrypoint
USER node
ENTRYPOINT ["backup-drill-entrypoint"]

CMD ["node", "dist/backup/drillScheduler.js"]
