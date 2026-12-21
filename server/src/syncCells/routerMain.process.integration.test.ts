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
import type { AddressInfo, Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { createClient } from 'redis'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RedisRuntime } from '../runtime/redis.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { createTcpProxy, type TcpProxy } from '../testing/tcpProxy.js'
import { syncCellPartitionConfig } from './assignment.js'
import { ensureSyncCellOwnershipSchema, FencedPartitionLeaseStore } from './ownership.js'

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
  const cleanups: Array<() => unknown> = []
  let db: IsolatedSchemaDb
  let proxy: TcpProxy
  let redisProxy: TcpProxy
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
        status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB);`)
    await ensureSyncCellOwnershipSchema(db.pool)
    await db.pool.query("INSERT INTO landscapes(id, default_version_id) VALUES ('L1', 'V1')")
    await db.pool.query("INSERT INTO versions(id, landscape_id) VALUES ('V1', 'L1'), ('V2', 'L1')")

    const cell = http.createServer()
    cell.on('upgrade', (request, stream) => {
      const socket = stream as Socket
      socket.on('error', () => socket.destroy())
      asked.push(new URL(request.url ?? '', 'http://cell.invalid').searchParams.get('versionId') ?? '')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    })
    const cellPort = await listen(cell)
    cleanups.push(() => { cell.closeAllConnections(); cell.close() })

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
    for (const index of [0, 1]) {
      expect(await leases.acquire(index, 'stub-cell', 600_000, `http://127.0.0.1:${cellPort}`)).not.toBeNull()
    }

    proxy = await createTcpProxy(TEST_DATABASE_URL!)
    cleanups.push(() => proxy.stop())
    proxy.refuse()
    redisProxy = await createTcpProxy(TEST_REDIS_URL!)
    cleanups.push(() => redisProxy.stop())
    const url = new URL(proxy.url)
    url.searchParams.set('options', `-c search_path=${db.schema}`)
    port = await freePort()
    metricsPort = await freePort()
    child = spawn(process.execPath, ['--import', 'tsx', 'src/syncCells/routerMain.ts'], {
      cwd: SERVER_DIR,
      env: {
        ...process.env, ...topology, NODE_ENV: 'development', PORT: String(port), DATABASE_URL: url.toString(),
        DB_POOL_MAX: '4', REDIS_URL: redisProxy.url, REDIS_REQUIRED: 'on', REDIS_KEY_PREFIX: prefix,
        METRICS_TOKEN: token, SYNC_ROUTER_METRICS_PORT: String(metricsPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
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
    expect(metrics).toMatch(/maplespire_sync_router_directory_misses_total\{reason="absent"\} [1-9]/)
    expect(metrics).toMatch(/maplespire_sync_router_owner_refresh_age_seconds 0(\.\d+)?\n/)

    // --- PostgreSQL goes away: still ready, still admitting a held version
    proxy.refuse()
    expect((await upgrade('V2')).status).toBe(101)
    await vi.waitFor(async () => expect(await ready()).toMatchObject({ status: 200, body: { directory: { state: 'unconfirmed' } } }),
      { timeout: 10_000, interval: 100 })
    expect((await upgrade('V2')).status).toBe(101)
    proxy.allow()
    await vi.waitFor(async () => expect((await ready()).body.directory.state).toBe('confirmed'), { timeout: 15_000, interval: 100 })

    // --- Redis goes away: an owner it can no longer confirm is not served
    redisProxy.refuse()
    await vi.waitFor(async () => expect((await upgrade('V2')).status).toBe(503), { timeout: 5_000, interval: 50 })
    redisProxy.allow()
    await vi.waitFor(async () => expect((await upgrade('V2')).status).toBe(101), { timeout: 15_000, interval: 100 })

    // --- and it leaves by itself
    const exited = once(child, 'exit')
    const signalledAt = performance.now()
    child.kill('SIGTERM')
    const [code] = await exited
    expect(code, output.slice(-4_000)).toBe(0)
    expect(performance.now() - signalledAt).toBeLessThan(5_000)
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
