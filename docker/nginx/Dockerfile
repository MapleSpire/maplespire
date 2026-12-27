FROM node:22-alpine AS web-build

WORKDIR /app
COPY package.json package-lock.json ./
COPY server/patch-automerge-peer-sync-state.mjs server/patch-automerge-change-observers.mjs server/patch-automerge-document-saves.mjs server/patch-automerge-cooperative-events.mjs server/patch-automerge-inflight-fanout.mjs server/patch-automerge-sync-state-lifetime.mjs server/patch-automerge-compaction-latch.mjs server/patch-automerge-strict-decode.mjs server/patch-automerge-chunk-coverage.mjs server/patch-automerge-stored-heads.mjs ./server/
RUN npm ci

COPY index.html vite.config.ts tsconfig.json tsconfig.app.json tsconfig.node.json tsconfig.image.json ./
COPY public ./public
COPY scripts/normalize-icon-catalog-assets.mjs ./scripts/normalize-icon-catalog-assets.mjs
COPY docker/icons ./docker/icons
COPY src ./src

# Empty public endpoints intentionally compile the browser clients to same-
# origin HTTP and a runtime-derived same-origin WebSocket URL.
ARG VITE_SYNC_API_URL=""
ARG VITE_AUTOMERGE_URL=""
ARG VITE_BOOT_FROM_SERVER="false"
ARG VITE_MODEL_SHARDING="false"
ARG VITE_SERVER_READ_MODEL="false"
ARG VITE_CLIENT_PERF_DIAGNOSTICS="false"
ENV VITE_SYNC_API_URL=${VITE_SYNC_API_URL}
ENV VITE_AUTOMERGE_URL=${VITE_AUTOMERGE_URL}
ENV VITE_BOOT_FROM_SERVER=${VITE_BOOT_FROM_SERVER}
ENV VITE_MODEL_SHARDING=${VITE_MODEL_SHARDING}
ENV VITE_SERVER_READ_MODEL=${VITE_SERVER_READ_MODEL}
ENV VITE_CLIENT_PERF_DIAGNOSTICS=${VITE_CLIENT_PERF_DIAGNOSTICS}
# `build:image`, NOT `build`. It exists because this build context has no
# `server/` in it by design (.dockerignore, ~584 MB), while the conformance
# tests in `src/lib/automerge/` import the server's copy of a shared module on
# purpose. See tsconfig.image.json for the full account; the gate those imports
# form still runs, at the repository root, in CI.
#
# TWO differences from `build`, not one, and the second is easy to miss.
# `tsconfig.image.json` excludes test files — that is the one this exists for.
# But `build` is `tsc -b`, which builds BOTH projects tsconfig.json references,
# and `build:image` is `tsc -p tsconfig.image.json`, which extends the app
# project alone: `vite.config.ts` (tsconfig.node.json) is not typechecked here.
# It is typechecked at the repository root by `npm run build`, in
# .github/workflows/ci.yml and in scripts/ci-local.mjs --static.
#
# `src/webImageBuild.test.ts` fails if a NON-test file ever gains such an
# import, which is the case this exclusion could not save.
#
# THIS LINE IS A MERGE RESOLUTION (2026-09-04), and the branch it replaced is
# the reason to say so. Task B0a-0a fixed the same four-day-old breakage by
# DROPPING the typecheck from this stage — `RUN npm run prebuild && npx vite
# build` — which works and checks less. `build:image` keeps a typecheck over the
# files the image actually ships and keeps the two `prebuild` verifications
# through `prebuild:image`, so it strictly contains the abandoned form. The gate
# B0a-0a left behind in `scripts/maplespire-compose.test.mjs` was rewritten to
# this mechanism in the same commit rather than deleted.
RUN npm run build:image
RUN if grep -R -E "(http|ws)://localhost:3001" dist; then exit 1; fi

# The latest, on purpose (owner, 2026-12-23): nginx.conf relies on no default.
# An old image left in a local cache must not pass for it. 1.27.3 brought
# `resolve`; `keepalive 0` is refused by 1.27.5, and it is from 1.29.7 on, where
# connections are kept by default, that it is needed.
FROM nginx:alpine
RUN nginx -v 2>&1 | awk -F/ '/nginx\// { split($2, v, "."); ok = v[1] * 1000000 + v[2] * 1000 + v[3] >= 1029007 } END { if (!ok) print "nginx 1.29.7 or later is required: docker pull nginx:alpine"; exit !ok }'

# The official nginx entrypoint renders /etc/nginx/templates/*.template with
# envsubst. This keeps the same image usable in Compose (`backend`) and in a
# cloud sidecar (`127.0.0.1`) without baking an environment hostname into it.
# The four defaults below are independent literal values. A single-cell
# manifest overriding BACKEND_* must also set SYNC_WS_* to that API endpoint;
# changing BACKEND_* does not update SYNC_WS_*. A manifest running owner-aware
# routers sets SYNC_ROUTER_UPSTREAMS to all of them, and neither pair is read
# (16-edge-upstreams.envsh).
ENV BACKEND_HOST=backend \
    BACKEND_PORT=3001 \
    SYNC_WS_HOST=backend \
    SYNC_WS_PORT=3001 \
    NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1
COPY --chmod=755 docker/nginx/16-edge-upstreams.envsh /docker-entrypoint.d/
COPY docker/nginx/nginx.conf /etc/nginx/templates/default.conf.template
# Off unless MS_IDENTITY_ASSOCIATION_APP_ID is set; see the script.
COPY --chmod=755 docker/nginx/40-microsoft-identity-association.sh /docker-entrypoint.d/40-microsoft-identity-association.sh
# nginx reads both forms of the file here, so that one it would refuse is never
# an image. No text gate knows its grammar.
RUN SYNC_ROUTER_UPSTREAMS="router-a:3010 router-b:3010" /docker-entrypoint.sh nginx -t \
    && BACKEND_HOST=127.0.0.1 SYNC_WS_HOST=127.0.0.1 /docker-entrypoint.sh nginx -t
COPY --from=web-build /app/dist /usr/share/nginx/html
COPY docker/icons /usr/share/nginx/html/icons
# Non-root (uid 101, `nginx`), as Kubernetes already runs it (run_as_user 101,
# NET_BIND_SERVICE). Port 80 still binds under Docker, which sets
# net.ipv4.ip_unprivileged_port_start=0 in the container's network namespace.
# The entrypoint renders templates into conf.d, and the association script
# writes .well-known, so both are owned by nginx; so are the cache and pid file.
# The cells write the icons on this volume (uid 1000); while it is empty, Docker
# gives it the owner this directory has HERE, and a cell cannot start on root's.
RUN mkdir -p /var/lib/maplespire/assets/technologies /usr/share/nginx/html/.well-known \
    && chown 1000:1000 /var/lib/maplespire/assets/technologies \
    && touch /var/run/nginx.pid \
    && chown -R nginx:nginx /var/cache/nginx /etc/nginx/conf.d /var/run/nginx.pid /usr/share/nginx/html/.well-known
USER nginx

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["wget", "-q", "--spider", "http://127.0.0.1/"]
