#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Run contract.ts against the shipped docker/nginx, in both its forms, and
# against the exact match it replaces.
#   sh qa/routerEdge/contract.sh <output directory>      (from server/)
# One router of the list does not exist: nginx must start, and serve, without it.
# Publishes no port, uses no volume, and removes only what it created.
set -eu
OUT=${1:?output directory}
IMAGE=${IMAGE:-node:22-alpine}
EDGE_IMAGE=${EDGE_IMAGE:?an image with docker/nginx in it}
RUN=${RUN_PREFIX:-rc38c}-$$
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
template=$(cd ../docker/nginx && pwd)
./node_modules/.bin/esbuild qa/routerEdge/contract.ts --bundle --platform=node --format=esm --target=node22 \
  --packages=external --outfile="$OUT/contract.mjs" --log-level=warning
sed 's|location ~\* ^/api/health\[^a-z\]pools {|location = /api/health/pools {|' "$template/nginx.conf" >"$OUT/old.conf"
grep -q 'location = /api/health/pools {' "$OUT/old.conf"

# The two mistakes: a policy that repeats every write, and no way out for PUT.
sed 's/proxy_next_upstream error timeout;/proxy_next_upstream error timeout non_idempotent;/; s/return 418;/set $unused 1;/' "$template/nginx.conf" >"$OUT/replay.conf"
# Every request of this part breaks a connection: here no router is put out for it.
sed 's/max_fails=3/max_fails=0/' "$template/16-edge-upstreams.envsh" >"$OUT/cut.envsh"
grep -q 'max_fails=0' "$OUT/cut.envsh"; chmod 755 "$OUT/cut.envsh"
grep -q 'timeout non_idempotent;' "$OUT/replay.conf"

cleanup() {
  docker rm -f "$RUN-a" "$RUN-b" "$RUN-routers" "$RUN-single" "$RUN-old" "$RUN-replay" "$RUN-cut" "$RUN-driver" >/dev/null 2>&1 || true
  docker network rm "$RUN" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM
docker network create "$RUN" >/dev/null
node() {
  name=$1; shift
  docker run --pull=never --name "$RUN-$name" --network "$RUN" -v "$OUT/contract.mjs:/bench/contract.mjs:ro" -v "$PWD/node_modules:/bench/node_modules:ro" "$@" "$IMAGE" node /bench/contract.mjs
}
edge() { name=$1; shift; docker run -d --pull=never --name "$RUN-$name" --network "$RUN" "$@" "$EDGE_IMAGE" >/dev/null; }
for name in a b; do node "$name" -d -e ROLE=upstream -e NAME="$name" >/dev/null; done
sleep 1
edge routers -e SYNC_ROUTER_UPSTREAMS="$RUN-a:3010 $RUN-b:3010 $RUN-absent:3010"
edge cut -e SYNC_ROUTER_UPSTREAMS="$RUN-a:3010 $RUN-b:3010" -v "$OUT/cut.envsh:/docker-entrypoint.d/16-edge-upstreams.envsh:ro"
edge replay -e SYNC_ROUTER_UPSTREAMS="$RUN-a:3010 $RUN-b:3010" -v "$OUT/cut.envsh:/docker-entrypoint.d/16-edge-upstreams.envsh:ro" -v "$OUT/replay.conf:/etc/nginx/templates/default.conf.template:ro"
single="-e BACKEND_HOST=$RUN-a -e BACKEND_PORT=3010 -e SYNC_WS_HOST=$RUN-a -e SYNC_WS_PORT=3010"
# shellcheck disable=SC2086
edge single $single
# shellcheck disable=SC2086
edge old $single -v "$OUT/old.conf:/etc/nginx/templates/default.conf.template:ro"
sleep 2
status=0
node driver -e ROLE=driver -e UPSTREAM="$RUN-a" -e UPSTREAM_B="$RUN-b" -e CUT_EDGE="$RUN-cut" -e REPLAY_EDGE="$RUN-replay" -e EDGES="$RUN-routers,$RUN-single" -e OLD_EDGE="$RUN-old" >"$OUT/contract.log" 2>&1 || status=$?
cat "$OUT/contract.log"
exit $status
