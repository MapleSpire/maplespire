// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Olivier Albertini
//
// This file is part of MapleSpire.
// MapleSpire is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published
// by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// MapleSpire is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.

import { createServer, type Server } from 'node:http'
import { pool } from '../db.js'
import { envNumber } from '../envNumber.js'
import { redisRuntime } from '../runtime/redis.js'
import { routerReadinessReport } from '../runtime/readiness.js'
import { startMetricsListener, type MetricsListener } from '../runtime/metricsListener.js'
import { syncCellPartitionConfig } from './assignment.js'
import { FencedPartitionLeaseStore } from './ownership.js'
import { startRouterTopologyGuard, SyncCellRouterTopologyMismatchError } from './routerTopology.js'
import { createFreshOwnerResolver, createOwnerAwareWsUpgradeHandler, type OwnerAwareWsUpgradeHandler } from './ownerAwareWsRouter.js'
import { OwnerRouteMap } from './ownerRouteMap.js'
import { DraftParentLookup, draftParentLookupLimit } from './draftParentLookup.js'
import { drainRouter, ROUTER_DRAIN } from './routerDrain.js'
import { CellPool, parseRouterCells } from './routerCellPool.js'
import { LoopDelay, syncRouterHttpMetricSamples, topologyFingerprint } from './routerHttpMetrics.js'
import { createRouterHttpHandler, ROUTER_HTTP_LIMITS, type RouterHttpHandler } from './routerHttpProxy.js'
import { RouterPlacementRefresh } from './routerPlacement.js'
import { syncRouterMetricSamples } from './routerMetrics.js'
import { WorkspaceDirectory } from './workspaceDirectory.js'

const port = Number(process.env.PORT ?? 3010)
if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
  throw new Error('PORT must be an integer between 1 and 65535')
}
/** Between `/api/ready` saying 503 and the close of the port. Zero where nothing
 * routes by readiness (Compose): it would only make every stop longer. */
const DRAIN_ANNOUNCE_MS = envNumber('SYNC_ROUTER_DRAIN_DELAY_MS', { fallback: 0, minimum: 0, maximum: 30_000, integer: true })
const RELAY_ERROR_LOG_MS = 5_000
/** One MGET at this cadence, whatever the connection rate. A route older
 * than three of them is not served: admission then asks Redis itself. */
const OWNER_MAP_REFRESH_MS = 100
const partition = syncCellPartitionConfig()
const routerCells = parseRouterCells(process.env.SYNC_ROUTER_CELLS)
/** Every statement of this process that names no timeout of its own, before the
 * first connection exists. `connectionTimeoutMillis` ends with the handshake, and
 * the pool then awaits `poolErrorGuard`'s SET before handing the client over: a
 * PostgreSQL that goes silent there would hold that checkout, and the directory
 * behind it, for ever. Set here and not in the guard: a cell's event loop can
 * stall for seconds, and this timer would then fail a healthy connection. */
const ROUTER_QUERY_TIMEOUT_MS = 5_000
Object.assign(pool.options, { query_timeout: ROUTER_QUERY_TIMEOUT_MS })
// Two LISTEN connections in placed mode: with fewer than three the directory
// would wait for a connection that only its own failure gives back.
if (partition.placementMode === 'placed' && (pool.options?.max ?? 10) < 3) {
  throw new Error('A placed router requires DB_POOL_MAX of at least 3')
}
const ownerStore = new FencedPartitionLeaseStore(redisRuntime, partition.topologyGeneration,
  partition.placementMode, partition.reservedPartitions)

// These lifetimes exist before any awaited boot step or fatal callback. Stop
// prevents new admission immediately, then joins boot and the new refresh work
// before ending the pool used by them.
let httpServer: Server | null = null
let metricsListener: MetricsListener | null = null
let topologyMismatch = false
let topologyState: () => 'pending' | 'confirmed' = () => 'pending'
let handleUpgrade: OwnerAwareWsUpgradeHandler | null = null
let handleHttp: RouterHttpHandler | null = null
let placement: RouterPlacementRefresh | null = null
let directory: WorkspaceDirectory | null = null
let owners: OwnerRouteMap | null = null
let cells: CellPool | null = null
const loopDelay = new LoopDelay()
const fingerprint = topologyFingerprint({ ...partition, cells: routerCells })
let stopTopology = () => {}
let stopping = false
/** The port is open: from here a signal drains before it stops anything. */
let serving = false
/** Ends the waits of a drain that must not go on. */
const drainCut = new AbortController()
let stopFlight: Promise<void> | null = null
let startupFlight: Promise<void> | null = null

async function start(): Promise<void> {
  loopDelay.start()
  metricsListener = await startMetricsListener({
    port: envNumber('SYNC_ROUTER_METRICS_PORT', { fallback: 9464, minimum: 1, maximum: 65_535, integer: true }),
    token: process.env.METRICS_TOKEN,
    collect: () => [
      ...syncRouterMetricSamples(
        topologyMismatch ? 'mismatch' : topologyState(), handleUpgrade?.metricsSnapshot(),
        directory?.snapshot(), owners?.readSnapshot().sampleAgeMs,
      ),
      ...syncRouterHttpMetricSamples({
        loop: loopDelay.snapshot(), fingerprint, http: handleHttp?.metrics(), waiting: handleHttp?.snapshot().waitingHeaders,
        waitingLimit: ROUTER_HTTP_LIMITS.waitingPerCell, pool: cells?.metrics(),
      }),
    ],
    log: (event, fields) => console.error(JSON.stringify({ event: `sync.router.${event}`, ...fields })),
  })
  if (stopping) return
  // PostgreSQL is not a condition of boot: a router starts without it, answers
  // 503 and loads its directory when it comes back.
  await redisRuntime.start()
  if (stopping) return
  if (!redisRuntime.ready) throw new Error('Owner-aware WebSocket router requires a ready Redis connection')

  // G6.3 remains before upgrade construction/listen: topology pending is an
  // explicit state, whereas disagreement at boot or later is still fatal.
  const topologyGuard = await startRouterTopologyGuard({
    store: ownerStore,
    partitionCount: partition.partitionCount,
    db: pool,
    onFatal: (error) => {
      topologyMismatch = true
      drainCut.abort()
      console.error(JSON.stringify({ event: 'sync.router.topology_mismatch_after_boot', detail: error.message }))
      void stop('topology-mismatch').then(() => process.exit(1), (cleanupError) => {
        console.error('[sync-router] fatal shutdown failed:', cleanupError)
        process.exit(1)
      })
    },
  })
  topologyState = () => topologyGuard.snapshot().state
  stopTopology = () => topologyGuard.stop()
  if (stopping) { topologyGuard.stop(); return }

  placement = new RouterPlacementRefresh({
    db: pool,
    partition,
    intervalMs: envNumber('SYNC_CELL_RECONCILE_INTERVAL_MS', {
      fallback: 5_000, minimum: 1_000, maximum: 300_000, integer: true,
    }),
    onPublished: () => handleUpgrade?.reconcileOwners() ?? Promise.resolve(),
    onError: (error) => console.error('[sync-router] placement refresh failed:', error),
  })
  const routerPlacement = placement
  const resolver = routerPlacement.resolver
  const workspaces = new WorkspaceDirectory({
    db: pool,
    onError: (error) => console.error('[sync-router] workspace directory failed:', error),
    log: (event, fields) => console.warn(JSON.stringify({ event: `sync.router.${event}`, ...fields })),
  })
  directory = workspaces
  let ownerMapFailing = false
  const residentOwners = new OwnerRouteMap(async () => {
    const routes = await ownerStore.resolveAll(partition.partitionCount)
    ownerMapFailing = false
    return routes
  }, { enabled: true, refreshMs: OWNER_MAP_REFRESH_MS, maxAgeMs: OWNER_MAP_REFRESH_MS * 3 }, (error) => {
    // Ten reads a second: one line per outage.
    if (!ownerMapFailing) console.error('[sync-router] owner map refresh failed:', error)
    ownerMapFailing = true
  })
  owners = residentOwners
  const cellPool = new CellPool(routerCells, {
    log: (event, fields) => console.warn(JSON.stringify({ event: `sync.router.${event}`, ...fields })),
  })
  cells = cellPool
  handleUpgrade = createOwnerAwareWsUpgradeHandler({
    partitionCount: partition.partitionCount,
    partitionOf: (workspace, count) => resolver.partitionOf(workspace, count),
    resolveWorkspace: (requested) => workspaces.resolve(requested),
    residentOwner: (partitionIndex) => residentOwners.resolve(partitionIndex),
    resolveOwner: (partitionIndex) => ownerStore.resolve(partitionIndex),
    refreshPlacement: () => routerPlacement.refreshAfterRefusal(),
    addresses: cellPool,
  })
  let relayErrorLoggedAt = -Infinity
  let relayErrorsUnlogged = 0
  // HTTP: what the shipped nginx relays to the routers (`docker/nginx/nginx.conf`).
  const relay = createRouterHttpHandler({
    directory: workspaces,
    draftParents: new DraftParentLookup({ db: pool, limit: draftParentLookupLimit(pool.options?.max ?? 10) }),
    partitionOf: (workspace) => resolver.partitionOf(workspace, partition.partitionCount),
    sampleOwner: (partitionIndex) => residentOwners.sample(partitionIndex),
    freshOwner: createFreshOwnerResolver((partitionIndex) => ownerStore.resolve(partitionIndex)),
    refreshPlacement: () => routerPlacement.refreshAfterRefusal(),
    pool: cellPool,
    liveness: cellPool,
    log: (event, fields) => console.warn(JSON.stringify({ event: `sync.router.${event}`, ...fields })),
    // One per request while PostgreSQL or Redis is down, and anyone can send requests.
    onError: (error) => {
      if (performance.now() - relayErrorLoggedAt < RELAY_ERROR_LOG_MS) { relayErrorsUnlogged += 1; return }
      relayErrorLoggedAt = performance.now()
      console.error(`[sync-router] HTTP relay (${relayErrorsUnlogged} more since the last line):`, error)
      relayErrorsUnlogged = 0
    },
  })
  handleHttp = relay
  cellPool.start()
  // PostgreSQL is read by these refreshes, not by an upgrade whose key is held
  // (a cell's refusal does ask for one shared placement read). They are not
  // awaited: a PostgreSQL that accepts and never answers must leave the port
  // open, with /api/ready saying why. `stop` joins each of them. (The topology
  // guard above does wait for one count while the cells have published nothing,
  // at most the checkout's and the statement's timeouts.)
  void Promise.all([placement.start(), workspaces.start(), residentOwners.start()])
    .catch((error) => console.error('[sync-router] routing refresh failed to start:', error))

  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/ready') {
      // Ask Redis through its bounded probe, not its connection flag: a paused
      // Redis can still complete TCP handshakes.
      // The topology payload preserves pending/confirmed without changing the
      // existing policy: pending correctly serves refusals during first boot.
      redisRuntime.probe()
        .then((reachable) => routerReadinessReport({
          reachable,
          partitionCount: partition.partitionCount,
          configuredGeneration: partition.configuredGeneration,
          effectiveGeneration: partition.effectiveGeneration,
          topologyGeneration: partition.topologyGeneration,
          topology: topologyGuard.snapshot(),
          routingLoaded: workspaces.loaded && (partition.placementMode !== 'placed' || resolver.loaded),
          directory: workspaces.snapshot(),
          draining: stopping,
        }))
        .then((report) => {
          // A prober that keeps its connection must find the port closed.
          if (stopping) response.shouldKeepAlive = false
          response.writeHead(report.status, { 'content-type': 'application/json' })
          response.end(JSON.stringify(report.body))
        })
        .catch(() => {
          if (!response.headersSent) response.writeHead(503, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ready: false, checks: { redis: false }, role: 'owner-aware-ws-router', error: 'readiness_failed' }))
        })
      return
    }
    relay(request, response)
  })
  httpServer = server
  const upgrade = handleUpgrade
  server.on('upgrade', (request, socket, head) => { void upgrade(request, socket, head) })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '0.0.0.0', () => {
      server.removeListener('error', reject)
      serving = true
      resolve()
    })
  })
  if (stopping) return
  console.log(JSON.stringify({
    // The port is open; `/api/ready` says whether routing data is loaded.
    event: 'sync.router.ready', cells: routerCells.map((cell) => cell.id), routingLoaded: workspaces.loaded, port, partitionCount: partition.partitionCount,
    placementMode: partition.placementMode, configuredGeneration: partition.configuredGeneration,
    reservedPartitions: partition.reservedPartitions,
    effectiveGeneration: partition.effectiveGeneration, topologyGeneration: partition.topologyGeneration,
  }))
}

/** The port and the tunnels first, then the requests in
 * progress, and only then what they were using. */
function stop(signal: string): Promise<void> {
  if (stopFlight) return stopFlight
  stopping = true
  console.log(JSON.stringify({ event: 'sync.router.stopping', signal }))
  setTimeout(() => {
    console.error(JSON.stringify({ event: 'sync.router.forced_exit', signal }))
    process.exit(1)
  }, DRAIN_ANNOUNCE_MS + ROUTER_DRAIN.forcedExitMs).unref()
  stopFlight = (async () => {
    const drained = httpServer && handleHttp && handleUpgrade && serving
      ? await Promise.allSettled([drainRouter({
        server: httpServer, http: handleHttp, upgrades: handleUpgrade, announceMs: DRAIN_ANNOUNCE_MS, signal: drainCut.signal,
        log: (event, fields) => console.log(JSON.stringify({ event: `sync.router.${event}`, ...fields })),
      })])
      : []
    await release(drained)
  })()
  return stopFlight
}

/** Everything at once: nobody uses any of it any more, or boot was interrupted. */
async function release(drained: PromiseSettledResult<unknown>[]): Promise<void> {
  // Calling these before joining startup also breaks a LISTEN blocked during
  // boot and aborts upgrades already pending on the target cell.
  const results = [...drained, ...await Promise.allSettled([
    ...[
      () => stopTopology(), () => placement?.stop(), () => directory?.stop(), () => owners?.stop(), () => cells?.stop(),
      () => handleUpgrade?.stop(), () => handleHttp?.stop(),
    ].map((end) => Promise.resolve().then(end)),
    // Startup's primary error is reported by the top-level catch below.
    startupFlight?.catch(() => undefined),
  ])]
  // Re-read after joining startup: stop may have arrived while bind was in
  // flight, before metricsListener had received its handle.
  results.push(...await Promise.allSettled([metricsListener?.stop()]))
  const server = httpServer
  if (server?.listening) {
    // Not drained: the port opened after the signal, or the drain failed.
    results.push(...await Promise.allSettled([new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })]))
  }
  results.push(...await Promise.allSettled([redisRuntime.stop(), pool.end()]))
  const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (errors.length) throw new AggregateError(errors.map((result) => result.reason), 'Router shutdown failed')
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  // Not `once`: a second signal would then find no handler, and kill the drain.
  process.on(signal, () => {
    void stop(signal).then(() => process.exit(0), (error) => {
      console.error('[sync-router] shutdown failed:', error)
      process.exit(1)
    })
  })
}
startupFlight = start()
try {
  await startupFlight
} catch (error) {
  if (error instanceof SyncCellRouterTopologyMismatchError) topologyMismatch = true
  console.error('[sync-router] startup failed:', error)
  await stop('startup-failed').catch((cleanupError) => console.error('[sync-router] startup cleanup failed:', cleanupError))
  process.exit(1)
}
