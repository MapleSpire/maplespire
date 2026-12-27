#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# SyncRouterReplicaDown and SyncRouterTopologyDiverged ring through the
# shipped infra/monitoring files, in a real Prometheus. Only its clock is changed:
# a scrape and an evaluation every second, and `for: 5m` (or 2m) becomes 10 s.
#   sh qa/routerEdge/alerts.sh <output directory>        (from server/)
# The routers are stand-ins that answer /metrics; that a real router exports the
# fingerprint is routerMain.process.integration.test.ts's to say. The witness is
# the file as it was with a single target: there, neither alert can ring. The
# last step kills both, and the page rings in both forms.
# Publishes no port, uses no volume, and removes only what it created.
set -eu
OUT=${1:?output directory}
IMAGE=${IMAGE:-node:22-alpine}
PROM=${PROM:-prom/prometheus:v3.1.0}
RUN=${RUN_PREFIX:-rc38p}-$$
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
shipped=$(cd ../infra/monitoring && pwd)
sed -E 's/^(  (scrape|evaluation)_interval:) 30s/\1 1s/; s/scrape_timeout: .*/scrape_timeout: 1s/' "$shipped/prometheus.yml" >"$OUT/two.yml"
sed "s/, 'sync-ws-router-b:9464'//" "$OUT/two.yml" >"$OUT/one.yml"
if cmp -s "$OUT/one.yml" "$OUT/two.yml"; then echo 'the second target is not in prometheus.yml'; exit 1; fi
sed 's/for: [25]m/for: 10s/; s/interval: 30s/interval: 1s/' "$shipped/alerts.yml" >"$OUT/alerts.yml"
echo not-a-secret >"$OUT/token"
cat >"$OUT/metrics.mjs" <<'JS'
import http from 'node:http'
let fingerprint = 7
http.createServer((req, res) => {
  if (req.url === '/diverge') fingerprint = 8
  res.setHeader('content-type', 'text/plain; version=0.0.4')
  res.end(`maplespire_sync_router_topology_fingerprint ${fingerprint}\n`)
}).listen(9464)
JS
cleanup() {
  docker rm -f -v "$RUN-a" "$RUN-b" "$RUN-one" "$RUN-two" >/dev/null 2>&1 || true
  docker network rm "$RUN" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM
docker network create "$RUN" >/dev/null
docker run -d --pull=never --name "$RUN-a" --network "$RUN" --network-alias sync-ws-router -v "$OUT/metrics.mjs:/m.mjs:ro" "$IMAGE" node /m.mjs >/dev/null
docker run -d --pull=never --name "$RUN-b" --network "$RUN" --network-alias sync-ws-router-b -v "$OUT/metrics.mjs:/m.mjs:ro" "$IMAGE" node /m.mjs >/dev/null
for form in one two; do
  docker run -d --pull=never --name "$RUN-$form" --network "$RUN" --tmpfs /prometheus:uid=65534 -v "$OUT/$form.yml:/etc/prometheus/prometheus.yml:ro" \
    -v "$OUT/alerts.yml:/etc/prometheus/alerts.yml:ro" -v "$OUT/token:/etc/prometheus/metrics-token:ro" "$PROM" >/dev/null
done
firing() {
  docker exec "$RUN-$1" wget -qO- http://127.0.0.1:9090/api/v1/alerts | tr '{' '\n' | grep -B2 '"state":"firing"' \
    | grep -oE '"alertname":"SyncRouter(Down|ReplicaDown|TopologyDiverged)"|"instance":"sync-ws-router[^"]*"' | tr -d '"' | sort | tr '\n' ' ' || true
}
failed=0
expect() {
  got=$(firing "$2")
  if [ "$got" = "$3" ]; then echo "ok   $1: ${got:-silent}"; else echo "FAIL $1: got '$got', wanted '$3'"; failed=1; fi
}
sleep 18
# Silent AND scraped: SyncRouterDown would ring if Prometheus read neither.
expect 'both routers well' two ''
docker exec "$RUN-b" wget -qO- http://127.0.0.1:9464/diverge >/dev/null
sleep 18
expect 'the second router describes another installation' two 'alertname:SyncRouterTopologyDiverged '
expect '  the same, with one target (witness)' one ''
docker kill "$RUN-b" >/dev/null
sleep 18
expect 'the second router is dead' two 'alertname:SyncRouterReplicaDown instance:sync-ws-router-b:9464 '
expect '  the same, with one target (witness)' one ''
docker kill "$RUN-a" >/dev/null
sleep 18
expect 'both are dead' two 'alertname:SyncRouterDown alertname:SyncRouterDown instance:sync-ws-router-b:9464 instance:sync-ws-router:9464 '
expect '  the same, with one target' one 'alertname:SyncRouterDown instance:sync-ws-router:9464 '
exit $failed
