#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# run departure.ts as three containers on a network of their own.
#   sh qa/routerRest/run.sh <output directory>      (from server/)
# RELAY=product runs the shipped relay instead of the prototype.
# Publishes no port, uses no volume, and removes only what it created.
set -eu
OUT=${1:?output directory}
IMAGE=${IMAGE:-node:22-alpine}
RUN=${RUN_PREFIX:-rc32}-$$
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)

./node_modules/.bin/esbuild qa/routerRest/departure.ts --bundle --platform=node --format=esm --target=node22 \
  --packages=external --outfile="$OUT/departure.mjs" --log-level=warning

cleanup() {
  docker rm -f "$RUN-driver" "$RUN-router" "$RUN-cell" >/dev/null 2>&1 || true
  docker network rm "$RUN" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM
docker network create "$RUN" >/dev/null

start() {
  role=$1; shift
  docker run --pull=never --name "$RUN-$role" --network "$RUN" --ulimit nofile=65536:65536 \
    -v "$OUT/departure.mjs:/bench/departure.mjs:ro" -v "$PWD/node_modules:/bench/node_modules:ro" -e ROLE="$role" "$@" "$IMAGE" node /bench/departure.mjs
}
start cell -d >/dev/null
start router -d -e RELAY="${RELAY:-}" -e CELL_HOST="$RUN-cell" -e UV_THREADPOOL_SIZE=64 >/dev/null
sleep 2
# The frozen cell must have left the pool (3 probes): before that, a global route
# goes to it in turn, and is held.
if [ "${RELAY:-}" = product ]; then
  tries=0
  until docker logs "$RUN-router" 2>&1 | grep -q '"cell_out","cell":"bench-1"'; do
    tries=$((tries + 1))
    [ "$tries" -le 20 ] || { echo 'the frozen cell never left the pool' >&2; exit 1; }
    sleep 0.5
  done
fi
status=0
start driver -e RELAY="${RELAY:-}" -e CELL_HOST="$RUN-cell" -e ROUTER_HOST="$RUN-router" \
  -e SECONDS_PER_ARM="${SECONDS_PER_ARM:-20}" -e ROUNDS="${ROUNDS:-3}" -e PAIR_SCALE="${PAIR_SCALE:-1}" \
  >"$OUT/result.json" 2>"$OUT/arms.jsonl" || status=$?
# Expected: one `sync.router.route_result` line per WebSocket, and nothing else.
docker logs "$RUN-router" 2>&1 | grep -v route_result >"$OUT/router.log" || true
docker logs "$RUN-cell" >"$OUT/cell.log" 2>&1
exit $status
