#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Run names.ts, both arms at once, each on a network of its own.
#   sh qa/routerRest/names.sh <output directory>      (from server/)
# Publishes no port, uses no volume, and removes only what it created. The
# routers keep libuv's 4 threads, as the shipped ones do.
# DNS=<address that never answers> makes a stopped container's name slow to fail:
# Docker asks its upstream server for a name it no longer has.
set -eu
OUT=${1:?output directory}
IMAGE=${IMAGE:-node:22-alpine}
RUN=${RUN_PREFIX:-rc36n}-$$
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)

./node_modules/.bin/esbuild qa/routerRest/names.ts --bundle --platform=node --format=esm --target=node22 \
  --packages=external --outfile="$OUT/names.mjs" --log-level=warning

cleanup() {
  for arm in pool control; do
    docker rm -f "$RUN-$arm-router" "$RUN-$arm-a" "$RUN-$arm-b" >/dev/null 2>&1 || true
    docker network rm "$RUN-$arm" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT INT TERM

run() {
  arm=$1; prefix="$RUN-$arm"
  docker network create "$prefix" >/dev/null
  for role in a b router; do
    docker run -d --pull=never --name "$prefix-$role" --network "$prefix" ${DNS:+--dns "$DNS"} -e ROLE="$role" -e ARM="$arm" -e PREFIX="$prefix" \
      -v "$OUT/names.mjs:/bench/names.mjs:ro" -v "$PWD/node_modules:/bench/node_modules:ro" "$IMAGE" node /bench/names.mjs >/dev/null
  done
  sleep 5
  docker stop -t 1 "$prefix-a" >/dev/null
  sleep 25
  docker start "$prefix-a" >/dev/null
  sleep 5
  docker stop -t 5 "$prefix-router" >/dev/null
  docker logs "$prefix-router" >"$OUT/names-$arm.json" 2>"$OUT/names-$arm.err"
}
run pool & first=$!
run control & second=$!
wait $first
wait $second
cat "$OUT/names-pool.json" "$OUT/names-control.json"
