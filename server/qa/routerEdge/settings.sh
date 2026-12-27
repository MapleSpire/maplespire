#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Run settings.ts, the arms at once, each on a network of its own.
#   sh qa/routerEdge/settings.sh <output directory> "<connect>/<max_fails>/<fail_timeout> ..."     (from server/)
# EDGE_IMAGE is an nginx with the shipped template and script (docker/nginx).
# Publishes no port, uses no volume, and removes only what it created.
set -eu
OUT=${1:?output directory}; ARMS=${2:?arms}
IMAGE=${IMAGE:-node:22-alpine}
EDGE_IMAGE=${EDGE_IMAGE:?an image with docker/nginx in it}
RUN=${RUN_PREFIX:-rc38s}-$$
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
template=$(cd ../docker/nginx && pwd)

./node_modules/.bin/esbuild qa/routerEdge/settings.ts --bundle --platform=node --format=esm --target=node22 \
  --packages=external --outfile="$OUT/settings.mjs" --log-level=warning

names() { for arm in $ARMS; do echo "$RUN-$(echo "$arm" | tr / -)"; done; }
cleanup() {
  for name in $(names); do
    docker rm -f "$name-driver" "$name-edge" "$name-a" "$name-b" >/dev/null 2>&1 || true
    docker network rm "$name" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT INT TERM

arm() {
  name=$RUN-$(echo "$1" | tr / -); file=$OUT/$(echo "$1" | tr / -)
  connect=${1%%/*}; rest=${1#*/}; fails=${rest%/*}; timeout=${rest#*/}
  # The shipped files, with this arm's three numbers.
  sed "s/proxy_connect_timeout [^;]*;/proxy_connect_timeout $connect;/" "$template/nginx.conf" >"$file.conf"
  sed "s/max_fails=[0-9]* fail_timeout=[0-9]*s/max_fails=$fails fail_timeout=$timeout/" "$template/16-edge-upstreams.envsh" >"$file.envsh"
  # KEEPALIVE=32: what a connection per request costs, against keeping them.
  if [ -n "${KEEPALIVE:-}" ]; then
    sed -i.bak "s/keepalive 0;/keepalive $KEEPALIVE;/; s/proxy_set_header Connection close;/proxy_set_header Connection \"\";/" "$file.conf"
    grep -q "keepalive $KEEPALIVE;" "$file.conf" && grep -q 'Connection "";' "$file.conf"
  fi
  grep -q "proxy_connect_timeout $connect;" "$file.conf" && grep -q "max_fails=$fails fail_timeout=$timeout" "$file.envsh"
  chmod 755 "$file.envsh"
  docker network create "$name" >/dev/null
  for role in a b; do
    docker run -d --pull=never --name "$name-$role" --network "$name" -e ROLE=router -v "$OUT/settings.mjs:/bench/settings.mjs:ro" "$IMAGE" node /bench/settings.mjs >/dev/null
  done
  sleep 1
  docker run -d --pull=never --name "$name-edge" --network "$name" --ulimit nofile=65536:65536 -e SYNC_ROUTER_UPSTREAMS="$name-a:3010 $name-b:3010" \
    -v "$file.conf:/etc/nginx/templates/default.conf.template:ro" -v "$file.envsh:/docker-entrypoint.d/16-edge-upstreams.envsh:ro" "$EDGE_IMAGE" >/dev/null
  sleep 2
  docker run -d --pull=never --name "$name-driver" --network "$name" --ulimit nofile=65536:65536 -e ROLE=driver -e ARM="$1" -e RATE="${RATE:-600}" -e SCENARIOS="${SCENARIOS:-calm,block,reset,kill,stop}" \
    -e EDGE="$name-edge" -e ROUTER_A="$name-a" -e ROUTER_B="$name-b" -v "$OUT/settings.mjs:/bench/settings.mjs:ro" "$IMAGE" node /bench/settings.mjs >/dev/null
  docker logs -f "$name-driver" 2>&1 >/dev/null | while read -r _ scenario; do
    case "$scenario" in
      kill) docker kill "$name-a" >/dev/null; (sleep 10; docker start "$name-a" >/dev/null) & ;;
      stop) docker stop -t 5 "$name-a" >/dev/null; (sleep 6; docker start "$name-a" >/dev/null) & ;;
    esac
  done
  docker logs "$name-driver" >"$file.json" 2>"$file.err"
  docker logs "$name-edge" >"$file.access.log" 2>"$file.nginx.log"
}
for one in $ARMS; do arm "$one" & done
wait
for one in $ARMS; do cat "$OUT/$(echo "$one" | tr / -).json"; done
