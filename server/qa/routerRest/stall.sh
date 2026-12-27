#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# stall.ts in one Linux container, nginx in another that shares its network.
#   sh qa/routerRest/stall.sh <output directory>      (from server/)
# Publishes no port, uses no volume, and removes only what it created.
set -eu
OUT=${1:?output directory}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
RUN=${RUN_PREFIX:-rc37}-stall-$$
./node_modules/.bin/esbuild qa/routerRest/stall.ts --bundle --platform=node --format=esm --target=node22 \
  --packages=external --outfile="$OUT/stall.mjs" --log-level=warning

cleanup() { docker ps -aq --filter "name=^$RUN-" | xargs docker rm -f >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

one() { # name, stall in ms, requests per 20 ms, through nginx or '', directives of its location
  n=$RUN-$1
  cat >"$OUT/$1.conf" <<EOF
upstream router { server 127.0.0.1:3010 max_fails=0; }
log_format up '\$status \$upstream_status \$request_method';
error_log /var/log/nginx/err.log;
server { listen 8080; access_log /var/log/nginx/up.log up;
  location / { proxy_pass http://router; proxy_http_version 1.1; proxy_set_header Connection ''; $5 } }
EOF
  docker run -d --pull=never --name "$n" -v "$OUT/stall.mjs:/b/stall.mjs:ro" -v "$PWD/node_modules:/b/node_modules:ro" \
    -e BLOCK_MS="$2" -e PER_TICK="$3" -e ROUTER_PORT=3010 ${4:+-e VIA=8080} node:22-alpine sh -c 'sleep 1; exec node /b/stall.mjs' >/dev/null
  [ -z "$4" ] || docker run -d --pull=never --name "$n-ng" --network "container:$n" \
    -v "$OUT/$1.conf:/etc/nginx/conf.d/default.conf:ro" nginx:1.27-alpine >/dev/null
  docker wait "$n" >/dev/null
  docker logs "$n" >"$OUT/$1.json" 2>&1
  if [ -n "$4" ]; then
    docker exec "$n-ng" sh -c 'sort /var/log/nginx/up.log | uniq -c; grep -o "([0-9]*: [^)]*) [^,]*" /var/log/nginx/err.log | sort | uniq -c' >"$OUT/$1.nginx.txt" || true
    docker rm -f "$n-ng" >/dev/null
  fi
  docker rm -f "$n" >/dev/null
}
one control 0 12 '' '' &
one direct200 2500 4 '' '' &
wait
one direct600 2500 12 '' '' &
one nginx200 2500 4 y '' &
wait
# The directives of the shipped nginx (its default 60 s to connect), then those of
# the cell bench (infra/compose/sync-cell-router.nginx.conf).
one nginx600 2500 12 y '' &
one nginx600-connect2s 2500 12 y 'proxy_connect_timeout 2s; proxy_next_upstream error timeout http_502 http_503; proxy_next_upstream_timeout 5s;' &
wait
# `wait` hides a leg that failed: each must have left its table.
for leg in control direct200 direct600 nginx200 nginx600 nginx600-connect2s; do
  grep -q '"failedSentAfterStallStartMs"' "$OUT/$leg.json" || { echo "no result: $leg" >&2; exit 1; }
done
