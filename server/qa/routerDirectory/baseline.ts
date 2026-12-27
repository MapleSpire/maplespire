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

/**
 * what the WebSocket router's admission costs in PostgreSQL, and how
 * often a directory projected from the catalogue would not hold the key.
 *
 * The real upgrade handler runs behind a real HTTP server, with a real
 * PostgreSQL, a real Redis partition lease and a stub cell that answers 101.
 * The stub does none of the cell's own work (authentication, RBAC,
 * `summaryBirthPending`), so a latency here is the ROUTER's part only.
 *
 * Arms, per storm profile, in an order reversed at every repetition:
 *   shipped   the resolver the router built before the router workspace directory (single flight + TTL cache)
 *   uncached  CONTROL: no cache and no coalescing. SQL must equal upgrades, or
 *             the counter cannot count.
 *   memory    the floor: a Map lookup, what a directory hit would cost.
 *   directory the product since the router workspace directory: `WorkspaceDirectory` and the resident
 *             owner map. `rc2-1-baseline.json` predates this arm. Its
 *             maintenance SQL (full read, heartbeats) is counted apart.
 *
 * SQL is counted twice: attempts on the pool object, and
 * `pg_stat_statements.calls`, read before and after each arm.
 *
 * Absence: a throwaway projection (LISTEN + re-read of one landscape) classifies
 * each key at the instant a tab would ask for it. This is NOT the product
 * directory; it exists so that the number is known before that code is written.
 *
 *   DATABASE_URL=... REDIS_URL=... npx tsx qa/routerDirectory/baseline.ts
 *
 * The database must be disposable: the script drops its tables.
 */

import { randomBytes } from 'node:crypto'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { performance } from 'node:perf_hooks'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { envNumber } from '../../src/envNumber.js'
import { redisRuntime } from '../../src/runtime/redis.js'
import { FencedPartitionLeaseStore, ensureSyncCellOwnershipSchema } from '../../src/syncCells/ownership.js'
import { createOwnerAwareWsUpgradeHandler } from '../../src/syncCells/ownerAwareWsRouter.js'
import { OwnerRouteMap } from '../../src/syncCells/ownerRouteMap.js'
import { WorkspaceDirectory } from '../../src/syncCells/workspaceDirectory.js'
import { createSingleFlightWorkspaceRouteResolver, resolveWorkspaceRoute } from '../../src/syncCells/workspaceRoute.js'

const url = process.env.DATABASE_URL
if (!url || process.env.ROUTER_BASELINE_DISPOSABLE !== 'yes') {
  throw new Error('DATABASE_URL and ROUTER_BASELINE_DISPOSABLE=yes are required: this script drops its tables')
}
const quick = process.env.ROUTER_BASELINE_QUICK === 'yes'
const landscapes = quick ? 500 : 10_000
const repetitions = quick ? 1 : 4
const waves = envNumber('ROUTER_BASELINE_WAVES', { fallback: quick ? 2 : 10, minimum: 1, maximum: 1_000, integer: true })
const tabsPerWave = envNumber('ROUTER_BASELINE_TABS', { fallback: quick ? 200 : 300, minimum: 1, maximum: 10_000, integer: true })
const channel = 'workspace_route_changed'

/** Fixed before the first timed run. They answer the two stop conditions of
 * the task; changing one after reading a result needs a dated note. */
const thresholds = {
  // Above this share of upgrades in a steady storm, (a1) is per-connection SQL
  // under another name and (a2) has to be put to the owner.
  absentRateHigh: 0.05,
  // Below this many queries per upgrade in EVERY profile, with no p99 gain
  // above the next line, the gain is called negligible.
  sqlPerUpgradeNegligible: 0.01,
  p99GainNegligibleMs: 1,
}

const landscapeId = (index: number) => `rc2-l-${String(index).padStart(6, '0')}`
const versionId = (index: number, version: number) => `${landscapeId(index)}-v${version}`
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const percentile = (values: number[], q: number): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] * 1_000) / 1_000
}

const admin = new pg.Pool({ connectionString: url, max: 20 })
// The router's own pool, at the product's default size (`DB_POOL_MAX`).
const routerPool = new pg.Pool({ connectionString: url, max: 10 })
let sqlAttempts = 0
const countedPool = {
  query: (...args: unknown[]) => {
    sqlAttempts += 1
    return (routerPool.query as (...values: unknown[]) => unknown)(...args)
  },
} as unknown as pg.Pool

async function statementCalls(): Promise<number> {
  // Both statements of `resolveWorkspaceRoute`, and only those: the throwaway
  // projection's own re-read selects `array_agg`.
  const { rows } = await admin.query<{ calls: string | null }>(`
    SELECT SUM(calls) AS calls FROM pg_stat_statements
     WHERE query LIKE '%version_id%' AND query LIKE '%versions%' AND query LIKE '%status%'
       AND query NOT LIKE '%array_agg%' AND query NOT LIKE '%pg_stat_statements%'
       AND query LIKE 'SELECT%'`)
  return Number(rows[0]?.calls ?? 0)
}

async function seed(): Promise<void> {
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements')
  await admin.query('DROP TABLE IF EXISTS workspace_placement, versions, landscapes CASCADE')
  await admin.query(`
    CREATE TABLE landscapes (id TEXT PRIMARY KEY, default_version_id TEXT, name TEXT);
    CREATE TABLE versions (
      id TEXT PRIMARY KEY,
      landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
      parent_version_id TEXT,
      kind TEXT NOT NULL DEFAULT 'version',
      status TEXT NOT NULL DEFAULT 'active',
      base_manifest JSONB
    );
    CREATE INDEX versions_landscape_idx ON versions(landscape_id);
  `)
  await admin.query(`INSERT INTO landscapes(id, default_version_id)
    SELECT 'rc2-l-' || lpad(n::text, 6, '0'), 'rc2-l-' || lpad(n::text, 6, '0') || '-v0' FROM generate_series(0, $1) n`,
  [landscapes - 1])
  await admin.query(`INSERT INTO versions(id, landscape_id)
    SELECT 'rc2-l-' || lpad(n::text, 6, '0') || '-v' || v, 'rc2-l-' || lpad(n::text, 6, '0')
      FROM generate_series(0, $1) n, generate_series(0, 1) v`, [landscapes - 1])
  await ensureSyncCellOwnershipSchema(admin)
  await admin.query('ANALYZE landscapes; ANALYZE versions')
}

// ---------------------------------------------------------------- stub cell

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

const cellSockets = new Set<net.Socket>()
const cell = http.createServer()
cell.on('upgrade', (_request, stream: Duplex) => {
  const socket = stream as net.Socket
  cellSockets.add(socket)
  socket.on('close', () => cellSockets.delete(socket))
  socket.on('error', () => socket.destroy())
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
})

interface UpgradeResult { status: number; ms: number; close: () => void }

let connectRetries = 0
/** The TCP connection is opened BEFORE the storm and outside the sample. The
 * first full run died on ECONNRESET: a thousand simultaneous TCP connects overflow
 * the listen queue of this host (`kern.ipc.somaxconn` = 128), which measures
 * the host, not the router. Retries are counted and published. */
async function openSocket(path: string): Promise<net.Socket> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect({ path })
        socket.once('connect', () => { socket.removeListener('error', reject); resolve(socket) })
        socket.once('error', reject)
      })
    } catch (error) {
      if (attempt >= 20) throw error
      connectRetries += 1
      await sleep(5 + Math.random() * 20)
    }
  }
}

/** `accepted` is the server's own count: a connect completes in the kernel
 * before the server accepts it, so batches alone still fill the queue. */
async function openSockets(path: string, count: number, accepted: () => number): Promise<net.Socket[]> {
  const sockets: net.Socket[] = []
  while (sockets.length < count) {
    const before = accepted()
    const batch = Math.min(50, count - sockets.length)
    sockets.push(...await Promise.all(Array.from({ length: batch }, () => openSocket(path))))
    while (accepted() - before < batch) await sleep(1)
  }
  return sockets
}

function upgrade(client: net.Socket, landscape: string, version: string): Promise<UpgradeResult> {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now()
    const request = http.request({
      host: '127.0.0.1', createConnection: () => client,
      path: `/automerge?landscapeId=${landscape}&versionId=${version}`,
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    })
    request.on('upgrade', (_response, socket) => {
      socket.on('error', () => socket.destroy())
      resolve({ status: 101, ms: performance.now() - startedAt, close: () => socket.destroy() })
    })
    request.on('response', (response) => {
      response.resume()
      resolve({ status: response.statusCode ?? 0, ms: performance.now() - startedAt, close: () => {} })
    })
    request.on('error', reject)
    request.end()
  })
}

// ------------------------------------------------------------------- storms

interface Profile { name: string; tabs: Array<{ landscape: string; version: string }> }

const profiles: Profile[] = [
  // Ten busy landscapes share all the tabs: the 500 ms `current` cache is at
  // its best here.
  { name: 'hot-10-landscapes', tabs: Array.from({ length: tabsPerWave }, (_, tab) => ({ landscape: landscapeId(tab % 10), version: 'current' })) },
  // One tab per landscape: no key is shared, so no cache can coalesce.
  { name: 'wide-one-tab-each', tabs: Array.from({ length: tabsPerWave }, (_, tab) => ({ landscape: landscapeId(tab), version: 'current' })) },
  // Tabs pinned to a concrete version: the 30 s cache spans several waves.
  { name: 'concrete-one-tab-each', tabs: Array.from({ length: tabsPerWave }, (_, tab) => ({ landscape: landscapeId(tab), version: versionId(tab, 1) })) },
]
const arms = ['shipped', 'uncached', 'memory', 'directory'] as const
type Arm = (typeof arms)[number]

type Resolver = Parameters<typeof createOwnerAwareWsUpgradeHandler>[0]['resolveWorkspace']
function resolverFor(arm: Exclude<Arm, 'directory'>): Resolver {
  if (arm === 'shipped') {
    const resolve = createSingleFlightWorkspaceRouteResolver()
    return (requested) => resolve(countedPool, requested)
  }
  if (arm === 'uncached') return (requested) => resolveWorkspaceRoute(countedPool, requested)
  const defaults = new Map(Array.from({ length: landscapes }, (_, index) => [landscapeId(index), versionId(index, 0)]))
  return async (requested) => {
    const version = requested.versionId === 'current' ? defaults.get(requested.landscapeId) : requested.versionId
    return version ? { landscapeId: requested.landscapeId, versionId: version } : null
  }
}

let routerSequence = 0
async function storm(profile: Profile, arm: Arm, store: FencedPartitionLeaseStore) {
  const directory = arm === 'directory' ? new WorkspaceDirectory({ db: routerPool, onError: (error) => { throw error } }) : null
  const owners = new OwnerRouteMap(() => store.resolveAll(1), { enabled: true, refreshMs: 100, maxAgeMs: 300 }, (error) => { throw error })
  if (directory) await Promise.all([directory.start(), owners.start()])
  const handler = createOwnerAwareWsUpgradeHandler({
    partitionCount: 1,
    resolveWorkspace: arm === 'directory' ? (requested) => directory!.resolve(requested) : resolverFor(arm),
    residentOwner: (partition) => directory ? owners.resolve(partition) : null,
    refreshPlacement: async () => {},
    resolveOwner: (partition) => store.resolve(partition),
  })
  const router = http.createServer()
  router.on('upgrade', (request, socket, head) => { void handler(request, socket, head) })
  let acceptedSockets = 0
  router.on('connection', () => { acceptedSockets += 1 })
  // A Unix socket on the client side: TCP would leave every wave in TIME_WAIT
  // twice and exhaust this host's ephemeral ports (the second attempt did).
  const path = join(tmpdir(), `rc2-${process.pid}-${++routerSequence}.sock`)
  await new Promise<void>((resolve) => router.listen(path, resolve))
  const samples: number[] = []
  let refused = 0
  sqlAttempts = 0
  const callsBefore = await statementCalls()
  for (let wave = 0; wave < waves; wave += 1) {
    // The browser's own 1012 spread: 50-200 ms after the drop
    // (`reconnectDelayMs`, adaptiveWebSocketClientAdapter.ts).
    const clients = await openSockets(path, profile.tabs.length, () => acceptedSockets)
    const results = await Promise.all(profile.tabs.map(async (tab, index) => {
      await sleep(50 + Math.random() * 150)
      return upgrade(clients[index], tab.landscape, tab.version)
    }))
    for (const result of results) {
      if (result.status === 101) samples.push(result.ms)
      else refused += 1
    }
    // Reset the router -> cell half first: an orderly close leaves one port per
    // tunnel in TIME_WAIT and the third attempt ran out of them.
    for (const socket of cellSockets) socket.resetAndDestroy()
    for (const result of results) result.close()
    // Past the 500 ms alias cache: each wave is a separate reconnect event.
    await sleep(700)
  }
  const callsAfter = await statementCalls()
  const directorySnapshot = directory?.snapshot() ?? null
  if (directorySnapshot) sqlAttempts = directorySnapshot.reads.targeted
  await handler.stop()
  await Promise.all([directory?.stop(), owners.stop()])
  router.closeAllConnections()
  await new Promise<void>((resolve) => router.close(() => resolve()))
  const upgrades = profile.tabs.length * waves
  return { upgrades, refused, sqlAttempts, statementCalls: callsAfter - callsBefore, samples, directory: directorySnapshot }
}

// ------------------------------------------------------------------ absence

/** Throwaway projection: LISTEN, full read, then one re-read per notification. */
async function startProjection() {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  const entries = new Map<string, { current: string | null; active: Set<string> }>()
  const publishedAt = new Map<string, number>()
  const refreshes = new Set<Promise<void>>()
  const read = async (id: string) => {
    const { rows } = await admin.query<{ current: string | null; active: string[] | null }>(`
      SELECT l.default_version_id AS current,
             (SELECT array_agg(v.id) FROM versions v WHERE v.landscape_id = l.id AND v.status = 'active') AS active
        FROM landscapes l WHERE l.id = $1`, [id])
    const row = rows[0]
    if (!row) entries.delete(id)
    else {
      const active = new Set(row.active ?? [])
      entries.set(id, { current: row.current && active.has(row.current) ? row.current : null, active })
    }
    publishedAt.set(id, performance.now())
  }
  client.on('notification', (message) => {
    const { landscapeId: id } = JSON.parse(message.payload ?? '{}') as { landscapeId?: string }
    if (!id) return
    const flight = read(id).finally(() => refreshes.delete(flight))
    refreshes.add(flight)
  })
  await client.query(`LISTEN ${channel}`)
  const startedAt = performance.now()
  const { rows } = await admin.query<{ id: string; current: string | null; active: string[] }>(`
    SELECT l.id, l.default_version_id AS current, array_agg(v.id) AS active
      FROM landscapes l JOIN versions v ON v.landscape_id = l.id AND v.status = 'active' GROUP BY l.id`)
  for (const row of rows) {
    const active = new Set(row.active)
    entries.set(row.id, { current: row.current && active.has(row.current) ? row.current : null, active })
  }
  return {
    fullLoadMs: performance.now() - startedAt,
    entries,
    publishedAt,
    has: (landscape: string, version: string) => {
      const entry = entries.get(landscape)
      return version === 'current' ? Boolean(entry?.current) : Boolean(entry?.active.has(version))
    },
    stop: async () => { await Promise.all(refreshes); await client.end() },
  }
}

async function absence() {
  const projection = await startProjection()
  let steadyAbsent = 0
  let steadyAsked = 0
  for (const profile of profiles) {
    for (const tab of profile.tabs) {
      steadyAsked += 1
      if (!projection.has(tab.landscape, tab.version)) steadyAbsent += 1
    }
  }
  // CONTROL: a key that cannot be there must be reported absent.
  const controlAbsent = !projection.has('rc2-never-created', 'current')

  // A landscape opened D ms after its creation COMMITTED.
  const births = quick ? 40 : 300
  const openAfter: Array<{ delayMs: number; opened: number; absent: number }> = []
  const publishLatency: number[] = []
  let born = landscapes
  for (const delayMs of [0, 1, 2, 5, 10, 25, 50]) {
    let absent = 0
    for (let index = 0; index < births; index += 1) {
      const id = landscapeId(born)
      const version = versionId(born, 0)
      born += 1
      const client = await admin.connect()
      try {
        await client.query('BEGIN')
        await client.query('INSERT INTO landscapes(id, default_version_id) VALUES ($1, $2)', [id, version])
        await client.query('INSERT INTO versions(id, landscape_id) VALUES ($1, $2)', [version, id])
        await client.query('COMMIT')
      } finally {
        client.release()
      }
      const committedAt = performance.now()
      if (delayMs > 0) await sleep(delayMs)
      if (!projection.has(id, 'current')) absent += 1
      while (!projection.has(id, 'current')) await sleep(1)
      // Reads 0 when the publication beat the COMMIT acknowledgement.
      publishLatency.push(Math.max(0, (projection.publishedAt.get(id) ?? committedAt) - committedAt))
    }
    openAfter.push({ delayMs, opened: births, absent })
  }

  // A tab left open on a version that is no longer active: the browser never
  // learns that the refusal is final, so it retries on the outage backoff
  // (500 ms doubling to 5 s, +/- 25 %) for as long as it stays open.
  const retriesInOneHour = (() => {
    let elapsed = 0
    let attempts = 0
    while (elapsed < 3_600_000) {
      elapsed += Math.min(5_000, 500 * 2 ** Math.min(attempts, 8))
      attempts += 1
    }
    return attempts
  })()
  const heapBefore = process.memoryUsage().heapUsed
  await projection.stop()
  return {
    steady: { asked: steadyAsked, absent: steadyAbsent, rate: steadyAbsent / steadyAsked },
    controlAbsent,
    openAfter,
    commitToPublishMs: { p50: percentile(publishLatency, 0.5), p99: percentile(publishLatency, 0.99), max: percentile(publishLatency, 1), samples: publishLatency.length },
    deadTab: { retriesInOneHour, perSecond: Math.round(retriesInOneHour / 3.6) / 1_000, source: 'computed from reconnectDelayMs without jitter, not measured' },
    fullLoad: { landscapes, activeVersions: landscapes * 2, ms: Math.round(projection.fullLoadMs * 10) / 10 },
    heapUsedMb: Math.round(heapBefore / 1_048_576),
  }
}

// --------------------------------------------------------------------- main

// One JSON line per upgrade goes to stdout from the router; keep the report alone.
const report = console.log.bind(console)
console.log = () => {}
const startedAt = new Date().toISOString()
await redisRuntime.start()
await seed()
const cellPort = await listen(cell)
const store = new FencedPartitionLeaseStore(redisRuntime, `rc2-baseline-${process.pid}`)
if (!await store.acquire(0, 'stub-cell', 3_600_000, `http://127.0.0.1:${cellPort}`)) throw new Error('lease refused')

// Warm the JIT, the sockets and the pools outside every sample.
await storm({ name: 'warm', tabs: profiles[1].tabs.slice(0, 200) }, 'uncached', store)

const measured = new Map<string, Awaited<ReturnType<typeof storm>>[]>()
for (let repetition = 0; repetition < repetitions; repetition += 1) {
  for (const profile of profiles) {
    for (const arm of repetition % 2 === 0 ? arms : [...arms].reverse()) {
      const key = `${profile.name}/${arm}`
      const runs = measured.get(key) ?? []
      runs.push(await storm(profile, arm, store))
      measured.set(key, runs)
    }
  }
}
const storms = Object.fromEntries([...measured].map(([key, runs]) => {
  const sum = (pick: (run: (typeof runs)[number]) => number) => runs.reduce((total, run) => total + pick(run), 0)
  const upgrades = sum((run) => run.upgrades)
  const samples = runs.flatMap((run) => run.samples)
  return [key, {
    upgrades,
    refused: sum((run) => run.refused),
    sqlAttempts: sum((run) => run.sqlAttempts),
    statementCalls: sum((run) => run.statementCalls),
    sqlPerUpgrade: sum((run) => run.sqlAttempts) / upgrades,
    ms: { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95), p99: percentile(samples, 0.99) },
    p99PerRun: runs.map((run) => percentile(run.samples, 0.99)),
    directory: runs.map((run) => run.directory).filter(Boolean),
  }]
}))
const absent = await absence()

const instrumentValid = absent.controlAbsent && Object.values(storms).every((run) => run.refused === 0) && profiles.every((profile) => {
  const uncached = storms[`${profile.name}/uncached`]
  const memory = storms[`${profile.name}/memory`]
  const directory = storms[`${profile.name}/directory`]
  return directory.directory.every((run) => run?.state === 'confirmed') && uncached.sqlAttempts === uncached.upgrades && uncached.statementCalls === uncached.upgrades
    && memory.sqlAttempts === 0 && memory.statementCalls === 0
})
const gains = Object.fromEntries(profiles.map((profile) => {
  const shipped = storms[`${profile.name}/shipped`]
  const memory = storms[`${profile.name}/memory`]
  return [profile.name, {
    sqlPerUpgradeRemoved: shipped.sqlPerUpgrade,
    p50GainMs: (shipped.ms.p50 ?? 0) - (memory.ms.p50 ?? 0),
    p99GainMs: (shipped.ms.p99 ?? 0) - (memory.ms.p99 ?? 0),
  }]
}))
const negligible = Object.values(gains).every((gain) => (
  gain.sqlPerUpgradeRemoved < thresholds.sqlPerUpgradeNegligible && gain.p99GainMs < thresholds.p99GainNegligibleMs))
report(JSON.stringify({
  schema: 'maplespire/rc2-1/baseline/v1', startedAt, finishedAt: new Date().toISOString(), quick,
  thresholds, landscapes, repetitions, waves, tabsPerWave,
  instrumentValid, connectRetries,
  verdict: {
    absentRateHigh: absent.steady.rate > thresholds.absentRateHigh,
    gainNegligible: negligible,
  },
  gains, storms, absent,
}, null, 2))

cell.closeAllConnections()
for (const socket of cellSockets) socket.destroy()
await new Promise<void>((resolve) => cell.close(() => resolve()))
await redisRuntime.stop()
await routerPool.end()
await admin.end()
process.exit(instrumentValid ? 0 : 1)
