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

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import net, { type AddressInfo, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { createClient } from 'redis'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RedisRuntime } from '../runtime/redis.js'
import { SIGNAL_ARGS, SIGNAL_STDIO, signalChild } from '../testing/childSignal.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { installPlacementGroupSchema } from '../testing/placementGroupSchema.js'
import { createTcpProxy, type TcpProxy } from '../testing/tcpProxy.js'
import { syncCellPartitionConfig } from './assignment.js'
import { ensureSyncCellOwnershipSchema, FencedPartitionLeaseStore } from './ownership.js'
import { topologyFingerprint } from './routerHttpMetrics.js'

const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url))
const ROUTE_SQL = 'FROM landscapes'

/** The real router process (`routerMain.ts`), in placed mode with the pool size
 * its deployment sets, and PostgreSQL behind a proxy that starts closed. The
 * cell is a stub that answers 101 and records what it was asked. */
describe.skipIf(!TEST_DATABASE_URL || !TEST_REDIS_URL)('the router process and PostgreSQL (router directory)', () => {
  const prefix = `test:router-process:${randomBytes(8).toString('hex')}`
  const token = 'router-process-test'
  const topology = {
    SYNC_CELL_PARTITION_COUNT: '2', SYNC_CELL_MULTI_PARTITION: 'on', SYNC_CELL_PLACEMENT_MODE: 'placed',
    SYNC_CELL_TOPOLOGY_GENERATION: 'router-process',
  }
  const asked: string[] = []
  const relayed: Array<{ url: string; marked: boolean }> = []
  const cleanups: Array<() => unknown> = []
  let db: IsolatedSchemaDb
  /** Gives partition 0 and 1 to the second cell. */
  let moveOwners: () => Promise<void>
  let moveBack: () => Promise<void>
  let moveUnlisted: () => Promise<void>
  let proxy: TcpProxy
  let cells: Array<{ id: string; url: string }>
  let redisProxy: TcpProxy
  /** What answers on the address of the standby, which holds no lease. */
  const standby = { frozen: false, asked: [] as string[] }
  let child: ChildProcess
  let output = ''
  let port = 0
  let metricsPort = 0

  const listen = async (server: http.Server) => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return (server.address() as AddressInfo).port
  }
  const freePort = async () => {
    const server = http.createServer()
    const free = await listen(server)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    return free
  }
  const ready = async () => {
    // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request -- the router under test listens on loopback only
    const response = await fetch(`http://127.0.0.1:${port}/api/ready`)
    return { status: response.status, body: await response.json() as { checks: unknown; directory: { state: string; misses: unknown } } }
  }
  const upgrade = (versionId: string, landscapeId = 'L1') => new Promise<{ status: number; retryAfter?: string }>((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, agent: false, path: `/automerge?landscapeId=${landscapeId}&versionId=${versionId}`,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') } })
    request.on('upgrade', (_response, socket) => { socket.on('error', () => {}); socket.destroy(); resolve({ status: 101 }) })
    request.on('response', (response) => {
      response.resume()
      resolve({ status: response.statusCode ?? 0, retryAfter: response.headers['retry-after'] })
    })
    request.on('error', reject)
    request.end()
  })

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'router_process')
    cleanups.push(() => db.teardown())
    await db.pool.query(`
      CREATE TABLE landscapes (id TEXT PRIMARY KEY, default_version_id TEXT, name TEXT);
      CREATE TABLE versions (id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
        parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB);`)
    await ensureSyncCellOwnershipSchema(db.pool)
    await installPlacementGroupSchema(db.pool)
    await db.pool.query("INSERT INTO landscapes(id, default_version_id) VALUES ('L1', 'V1')")
    await db.pool.query("INSERT INTO versions(id, landscape_id) VALUES ('V1', 'L1'), ('V2', 'L1')")

    // REST: what the relay sent, and an answer per path.
    const probed = (id: string, request: http.IncomingMessage, response: http.ServerResponse) => {
      if (request.url !== '/api/ready' && request.url !== '/api/health') return false
      response.end(JSON.stringify({ status: 'ok', cellId: id }))
      return true
    }
    const cell = http.createServer((request, response) => {
      if (probed('stub-cell', request, response)) return
      if (request.url?.endsWith('versionId=V2&move')) {
        // It lost its lease: the next owner is already in Redis, not in the map.
        void moveOwners().then(() => response.writeHead(503, { 'x-maplespire-sync-route': 'refused' }).end())
        return
      }
      relayed.push({ url: request.url ?? '', marked: request.headers['x-maplespire-sync-http-routed'] !== undefined })
      request.resume()
      if (request.url?.startsWith('/api/model/cache/events')) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.flushHeaders()
      } else if (request.url === '/api/landscapes/L1/versions') setTimeout(() => response.end('written'), 2_500)
      else response.end('cell')
    })
    cell.on('upgrade', (request, stream) => {
      const socket = stream as Socket
      socket.on('error', () => socket.destroy())
      asked.push(new URL(request.url ?? '', 'http://cell.invalid').searchParams.get('versionId') ?? '')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    })
    const cellPort = await listen(cell)
    cleanups.push(() => { cell.closeAllConnections(); cell.close() })
    const second = http.createServer((request, response) => {
      if (standby.frozen) return
      if (probed('second-cell', request, response)) return
      standby.asked.push(request.url ?? '')
      if (request.url?.includes('hold')) { standby.frozen = true; return }
      response.end('second')
    })
    const secondPort = await listen(second)
    cleanups.push(() => { second.closeAllConnections(); second.close() })

    const client = createClient({ url: TEST_REDIS_URL })
    await client.connect()
    cleanups.push(async () => {
      for await (const batch of client.scanIterator({ MATCH: `${prefix}:*`, COUNT: 100 })) {
        for (const key of Array.isArray(batch) ? batch : [batch]) await client.sendCommand(['DEL', key])
      }
      await client.close()
    })
    const runtime = { configured: true, ready: true, prefix, send: (args: string[]) => client.sendCommand(args) } as unknown as RedisRuntime
    const partition = syncCellPartitionConfig(topology)
    const leases = new FencedPartitionLeaseStore(runtime, partition.topologyGeneration, partition.placementMode, partition.reservedPartitions)
    const own = async (cellId: string, at: number, host = '127.0.0.1') => {
      const held = await Promise.all([0, 1].map((index) => leases.acquire(index, cellId, 600_000, `http://${host}:${at}`)))
      expect(held).not.toContain(null)
      return () => Promise.all(held.map((lease, index) => leases.release(index, lease!)))
    }
    let leave = await own('stub-cell', cellPort)
    moveOwners = async () => { await leave(); leave = await own('second-cell', secondPort) }
    moveBack = async () => { await leave(); leave = await own('stub-cell', cellPort) }
    moveUnlisted = async () => { await leave(); leave = await own('stub-cell', cellPort, 'localhost') }

    cells = [{ id: 'stub-cell', url: `http://127.0.0.1:${cellPort}` }, { id: 'second-cell', url: `http://127.0.0.1:${secondPort}` }]
    proxy = await createTcpProxy(TEST_DATABASE_URL!)
    cleanups.push(() => proxy.stop())
    proxy.refuse()
    redisProxy = await createTcpProxy(TEST_REDIS_URL!)
    cleanups.push(() => redisProxy.stop())
    const url = new URL(proxy.url)
    url.searchParams.set('options', `-c search_path=${db.schema}`)
    port = await freePort()
    metricsPort = await freePort()
    child = spawn(process.execPath, [...SIGNAL_ARGS, '--import', 'tsx', 'src/syncCells/routerMain.ts'], {
      cwd: SERVER_DIR,
      env: {
        ...process.env, ...topology, NODE_ENV: 'development', PORT: String(port), DATABASE_URL: url.toString(),
        DB_POOL_MAX: '4', REDIS_URL: redisProxy.url, REDIS_REQUIRED: 'on', REDIS_KEY_PREFIX: prefix,
        METRICS_TOKEN: token, SYNC_ROUTER_METRICS_PORT: String(metricsPort), SYNC_ROUTER_DRAIN_DELAY_MS: '1000',
        SYNC_ROUTER_CELLS: cells.map(({ id, url }) => `${id}=${url}`).join(','),
      },
      stdio: SIGNAL_STDIO,
    })
    child.stdout!.on('data', (chunk) => { output += String(chunk) })
    child.stderr!.on('data', (chunk) => { output += String(chunk) })
    cleanups.push(() => { if (child.exitCode === null) child.kill('SIGKILL') })
  }, 60_000)

  afterAll(async () => {
    const errors: unknown[] = []
    for (const cleanup of cleanups.reverse()) { try { await cleanup() } catch (error) { errors.push(error) } }
    if (errors.length) throw new AggregateError(errors, 'Router process fixture cleanup failed')
  })

  it('boots without PostgreSQL, admits from memory, follows a repoint, survives an outage and stops', async () => {
    // --- cold start, PostgreSQL closed: up, not ready, refusing with a delay
    await vi.waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`router exited ${child.exitCode}:\n${output.slice(-4_000)}`)
      expect(await ready()).toMatchObject({ status: 503, body: { checks: { redis: true, routingLoaded: false }, directory: { state: 'loading' } } })
    }, { timeout: 40_000, interval: 200 })
    expect(await upgrade('current')).toEqual({ status: 503, retryAfter: '1' })
    expect(asked).toEqual([])

    // --- PostgreSQL accepts the login and goes silent on the first statement a
    // pool sends on a new connection, before any caller's own timeout exists
    proxy.silenceOn('SET maplespire.read_model_protocol')
    proxy.allow()
    await vi.waitFor(() => expect(proxy.sent('SET maplespire.read_model_protocol')).toBeGreaterThan(0), { timeout: 15_000, interval: 20 })
    expect((await ready()).status).toBe(503)

    // --- it answers again: ready without a restart
    proxy.silenceOn(null)
    await vi.waitFor(async () => expect(await ready()).toMatchObject({ status: 200, body: { directory: { state: 'confirmed' } } }),
      { timeout: 20_000, interval: 100 })

    // --- admission from memory, counted on the wire outside the process
    const before = proxy.sent(ROUTE_SQL)
    const statements = () => proxy.sent('SELECT') - proxy.sent('pg_notify')
    const allBefore = statements()
    expect(before).toBeGreaterThan(0)
    for (let batch = 0; batch < 10; batch += 1) {
      const answers = await Promise.all(Array.from({ length: 20 }, () => upgrade('current')))
      expect(answers.every((answer) => answer.status === 101)).toBe(true)
    }
    expect(asked).toEqual(Array(200).fill('V1'))
    expect(proxy.sent(ROUTE_SQL)).toBe(before)
    // Whatever its table: the periodic refreshes may read, 200 upgrades may not.
    expect(statements() - allBefore).toBeLessThan(10)
    // CONTROL: one absent key, one statement.
    expect((await upgrade('current', 'absent')).status).toBe(404)
    expect(proxy.sent(ROUTE_SQL)).toBe(before + 1)

    // --- a repoint and a merge, through the real triggers
    await db.pool.query("UPDATE landscapes SET default_version_id = 'V2' WHERE id = 'L1'")
    await db.pool.query("UPDATE versions SET status = 'merged' WHERE id = 'V1'")
    await vi.waitFor(async () => expect((await upgrade('V1')).status).toBe(404), { timeout: 3_000, interval: 10 })
    expect((await upgrade('current')).status).toBe(101)
    expect(asked.at(-1)).toBe('V2')

    // --- the exposition names what happened
    const metrics = await fetch(`http://127.0.0.1:${metricsPort}/metrics`, { headers: { authorization: `Bearer ${token}` } }).then((response) => response.text())
    expect(metrics).toContain('maplespire_sync_router_directory_state 1\n')
    // Two routers with two lists must not look alike (SyncRouterTopologyDiverged).
    expect(metrics).toContain(`maplespire_sync_router_topology_fingerprint ${topologyFingerprint({ ...syncCellPartitionConfig(topology), cells })}\n`)
    expect(metrics).toMatch(/maplespire_sync_router_directory_misses_total\{reason="absent"\} [1-9]/)
    expect(metrics).toMatch(/maplespire_sync_router_owner_refresh_age_seconds 0(\.\d+)?\n/)

    // --- HTTP: placed and marked, global, unknown; a draft's parent from
    // memory, then from SQL once merged; what was closed stays closed
    const rest = async (path: string, method = 'GET') => {
      // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request -- the router under test listens on loopback only
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method })
      return { status: response.status, body: await response.text() }
    }
    await db.pool.query("INSERT INTO versions(id, landscape_id, kind, parent_version_id) VALUES ('D1', 'L1', 'draft', 'V2')")
    await vi.waitFor(async () => expect((await upgrade('D1')).status).toBe(101), { timeout: 3_000, interval: 10 })
    expect(await rest('/api/model/lookup?landscapeId=L1&versionId=current')).toEqual({ status: 200, body: 'cell' })
    // Global, and unknown: any healthy cell, the standby without a lease included.
    const turns: string[] = []
    for (let count = 0; count < 2; count += 1) {
      for (const path of ['/api/themes', '/api/themes', '/api/model/lookup?landscapeId=L1&versionId=gone', '/api/model/lookup?landscapeId=L1&versionId=gone']) {
        turns.push((await rest(path)).body)
      }
    }
    expect(turns.sort()).toEqual([...Array<string>(4).fill('cell'), ...Array<string>(4).fill('second')])
    expect(new Set(relayed.map((request) => request.url)).size).toBe(3)
    relayed.splice(3)
    // One process: the first of the list, or the one named.
    const PROCESS = '/api/platform/sync-cell'
    expect([(await rest(PROCESS)).body, (await rest(PROCESS)).body, (await rest(`${PROCESS}?cell=second-cell`)).body]).toEqual(['cell', 'cell', 'second'])
    expect((await rest(`${PROCESS}?cell=nobody`)).status).toBe(400)
    relayed.splice(3)
    const now = await fetch(`http://127.0.0.1:${metricsPort}/metrics`, { headers: { authorization: `Bearer ${token}` } }).then((response) => response.text())
    expect(now).toContain('maplespire_sync_router_cell_ready{cell="second-cell"} 1\n')
    expect(now).toMatch(/maplespire_sync_router_http_requests_total\{kind="per-process",outcome="answered"\} 3\n/)
    expect(now).toMatch(/maplespire_sync_router_event_loop_delay_seconds_count [1-9]/)
    expect(now).toMatch(/maplespire_sync_router_topology_fingerprint [1-9]\d+\n/)
    const parentReads = () => proxy.sent('SELECT landscape_id, parent_version_id')
    expect(await rest('/api/landscapes/L1/drafts/D1/merge', 'POST')).toEqual({ status: 200, body: 'cell' })
    expect(parentReads()).toBe(0)
    await db.pool.query("UPDATE versions SET status = 'merged' WHERE id = 'D1'")
    await vi.waitFor(async () => expect((await upgrade('D1')).status).toBe(404), { timeout: 3_000, interval: 10 })
    expect(await rest('/api/landscapes/L1/drafts/D1/merge', 'POST')).toEqual({ status: 200, body: 'cell' })
    expect(parentReads()).toBe(1)
    expect(relayed.map((request) => request.marked)).toEqual([true, false, false, true, true])
    for (const path of ['/automerge', '/metrics', '/api/health/pools', '/api/ready/']) expect(await rest(path)).toEqual({ status: 404, body: '' })
    expect(relayed).toHaveLength(5)

    // --- the cell refuses: placement and the landscape read again, the owner
    // asked of Redis (the map is up to 100 ms behind), one second try
    const placementReads = () => proxy.sent('FROM workspace_placement')
    const readsBefore = [placementReads(), proxy.sent(ROUTE_SQL)]
    expect(await rest('/api/model/lookup?landscapeId=L1&versionId=V2&move')).toEqual({ status: 200, body: 'second' })
    expect(placementReads()).toBeGreaterThan(readsBefore[0]!)
    expect(proxy.sent(ROUTE_SQL)).toBeGreaterThan(readsBefore[1]!)

    // --- the owner freezes with a read in progress, its lease alive: three
    // probes without an answer give the read back, and take it out of the pool
    await vi.waitFor(async () => expect((await rest('/api/model/lookup?landscapeId=L1&versionId=V2')).body).toBe('second'), { timeout: 3_000, interval: 20 })
    const heldAt = performance.now()
    const held = rest('/api/model/lookup?landscapeId=L1&versionId=V2&hold')
    await vi.waitFor(() => expect(standby.frozen).toBe(true), { timeout: 3_000, interval: 5 })
    // Redis goes too, so the map grows old: that says nothing about the owner,
    // and asking Redis to confirm it would fail, and be logged, at every pass.
    redisProxy.refuse()
    expect((await held).status).toBe(503)
    expect(output).not.toContain('[sync-router] HTTP relay')
    redisProxy.allow()
    expect(performance.now() - heldAt).toBeGreaterThan(1_500)
    expect(performance.now() - heldAt).toBeLessThan(8_000)
    await vi.waitFor(() => expect(output).toContain('"event":"sync.router.cell_out","cell":"second-cell"'), { timeout: 5_000, interval: 20 })
    expect((await Promise.all([1, 2, 3, 4].map(() => rest('/api/themes')))).map((answer) => answer.body)).toEqual(Array(4).fill('cell'))
    standby.frozen = false
    await vi.waitFor(() => expect(output).toContain('"event":"sync.router.cell_back","cell":"second-cell"'), { timeout: 5_000, interval: 20 })
    await moveBack()
    await vi.waitFor(async () => expect((await rest('/api/model/lookup?landscapeId=L1&versionId=V2')).body).toBe('cell'), { timeout: 3_000, interval: 20 })

    // --- a pool of 4 lends one connection to parent lookups, never two
    const locker = await db.pool.connect()
    try {
      await locker.query('BEGIN')
      await locker.query('LOCK TABLE versions IN ACCESS EXCLUSIVE MODE')
      const waiting = rest('/api/landscapes/L1/drafts/X1/merge', 'POST')
      await vi.waitFor(() => expect(parentReads()).toBe(2), { timeout: 3_000, interval: 5 })
      expect((await rest('/api/landscapes/L1/drafts/X2/merge', 'POST')).status).toBe(503)
      expect(parentReads()).toBe(2)
      await locker.query('ROLLBACK')
      expect((await waiting).status).toBe(200)
    } finally { locker.release(true) }

    // --- PostgreSQL goes away: still ready, still admitting a held version
    proxy.refuse()
    expect((await upgrade('V2')).status).toBe(101)
    await vi.waitFor(async () => expect(await ready()).toMatchObject({ status: 200, body: { directory: { state: 'unconfirmed' } } }),
      { timeout: 10_000, interval: 100 })
    expect((await upgrade('V2')).status).toBe(101)
    proxy.allow()
    await vi.waitFor(async () => expect((await ready()).body.directory.state).toBe('confirmed'), { timeout: 15_000, interval: 100 })

    // --- an owner at an address that is not in the list is routed to, and said;
    // only upgrades have asked for it: they share the relay's addresses
    expect(output).not.toContain('cell_unlisted')
    await moveUnlisted()
    await vi.waitFor(async () => {
      expect((await upgrade('V2')).status).toBe(101)
      expect(output).toContain('"event":"sync.router.cell_unlisted","url":"http://localhost:')
    }, { timeout: 3_000, interval: 20 })
    await moveBack()

    // --- Redis goes away: an owner it can no longer confirm is not served
    redisProxy.refuse()
    await vi.waitFor(async () => expect((await upgrade('V2')).status).toBe(503), { timeout: 5_000, interval: 50 })
    const relayErrors = () => output.split('[sync-router] HTTP relay').length - 1
    const errorsBefore = relayErrors()
    for (let count = 0; count < 5; count += 1) expect((await rest('/api/model/lookup?landscapeId=L1&versionId=V2')).status).toBe(503)
    await vi.waitFor(() => expect(relayErrors()).toBeGreaterThan(0), { timeout: 2_000, interval: 10 })
    expect(relayErrors() - errorsBefore, 'one line per outage, not per request').toBeLessThanOrEqual(1)
    redisProxy.allow()
    await vi.waitFor(async () => expect((await upgrade('V2')).status).toBe(101), { timeout: 15_000, interval: 100 })

    // --- and it leaves by itself: the stream ended, the write finished
    // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request -- the router under test listens on loopback only
    const stream = await fetch(`http://127.0.0.1:${port}/api/model/cache/events?landscapeId=L1&versionId=V2`)
    expect(stream.status).toBe(200)
    // An upload that never ends, already answered: Node does not hold that
    // connection for idle, so `server.close` alone would wait for it.
    const unfinished = net.connect(port, '127.0.0.1')
    unfinished.on('error', () => {})
    unfinished.write('POST /api/themes HTTP/1.1\r\nHost: h\r\nContent-Length: 100\r\n\r\nx')
    expect(String((await once(unfinished, 'data'))[0])).toContain('200 OK')
    const unanswered = rest('/api/landscapes/L1/versions', 'POST')
    await vi.waitFor(() => expect(relayed.at(-1)?.url).toBe('/api/landscapes/L1/versions'), { timeout: 3_000, interval: 5 })
    // Its body is not whole: neither its workspace nor its owner is known yet.
    const unplaced = http.request({ host: '127.0.0.1', port, agent: false, method: 'POST', path: '/api/ai/tools/get_object', headers: { 'content-type': 'application/json' } })
    const placedLate = new Promise<string>((resolve, reject) => {
      unplaced.on('error', reject)
      unplaced.on('response', (response) => { let body = ''; response.on('data', (chunk) => { body += String(chunk) }); response.on('end', () => resolve(`${response.statusCode} ${body}`)) })
    })
    unplaced.write('{"landscapeId":"L1",')
    const exited = once(child, 'exit')
    const signalledAt = performance.now()
    signalChild(child, 'SIGTERM')
    // Announced, port open: whoever routes by readiness goes elsewhere first.
    await vi.waitFor(async () => expect(await ready()).toMatchObject({ status: 503, body: { checks: { redis: true, routingLoaded: true }, draining: true } }),
      { timeout: 800, interval: 20 })
    expect((await upgrade('V2')).status).toBe(101)
    await vi.waitFor(() => expect(ready()).rejects.toThrow(), { timeout: 1_500, interval: 20 })
    // Asked again, as an impatient operator does: the same stop goes on.
    signalChild(child, 'SIGTERM')
    // The port is closed; the directory, the owner map and Redis still place it.
    unplaced.end('"versionId":"current","input":{}}')
    expect(await placedLate).toBe('200 cell')
    expect(relayed.at(-1)).toEqual({ url: '/api/ai/tools/get_object', marked: true })
    expect(await unanswered).toEqual({ status: 200, body: 'written' })
    const [code] = await exited
    expect(code, output.slice(-4_000)).toBe(0)
    // The announcement, the write, a second without a request, the cut of the
    // upload that never ends.
    expect(performance.now() - signalledAt).toBeGreaterThan(2_400)
    expect(performance.now() - signalledAt).toBeLessThan(9_000)
    expect(await stream.text()).toBe('')
  }, 120_000)

  it('refuses to start placed with a pool its two LISTEN connections would fill', async () => {
    const refused = spawn(process.execPath, ['--import', 'tsx', 'src/syncCells/routerMain.ts'], {
      cwd: SERVER_DIR,
      env: {
        ...process.env, ...topology, NODE_ENV: 'development', PORT: String(await freePort()), DATABASE_URL: TEST_DATABASE_URL,
        DB_POOL_MAX: '2', REDIS_URL: TEST_REDIS_URL, REDIS_REQUIRED: 'on', REDIS_KEY_PREFIX: prefix,
        METRICS_TOKEN: token, SYNC_ROUTER_METRICS_PORT: String(await freePort()),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    cleanups.push(() => { if (refused.exitCode === null) refused.kill('SIGKILL') })
    let said = ''
    refused.stderr!.on('data', (chunk) => { said += String(chunk) })
    const [code] = await once(refused, 'exit')
    expect(code).toBe(1)
    expect(said).toContain('DB_POOL_MAX of at least 3')
  }, 30_000)
})
