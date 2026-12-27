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

import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { createClient } from 'redis'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { RedisRuntime } from '../runtime/redis.js'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { installPlacementGroupSchema } from '../testing/placementGroupSchema.js'
import { syncCellPartitionConfig, workspacePartition } from './assignment.js'
import { createOwnerAwareWsUpgradeHandler, type OwnerAwareWsUpgradeHandler } from './ownerAwareWsRouter.js'
import { OwnerRouteMap } from './ownerRouteMap.js'
import { ensureSyncCellOwnershipSchema, FencedPartitionLeaseStore, SyncCellOwnershipCoordinator, syncCellOwnershipConfig } from './ownership.js'
import { RouterPlacementRefresh } from './routerPlacement.js'
import { WorkspaceDirectory } from './workspaceDirectory.js'

const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env

/**
 * a stale router never makes the wrong cell accept. Two real
 * coordinators on real PostgreSQL and Redis; each cell's door is an HTTP server
 * whose ONLY judge is that coordinator's `owns()`. The router side is the
 * product's handler, directory, owner map and placement refresh, with the
 * placement NOTIFY disconnected so that the router is stale by construction.
 *
 * The doors do no authentication and hold no document: this is not a test of
 * the cell's admission.
 */
describe.skipIf(!TEST_DATABASE_URL || !TEST_REDIS_URL)('a stale router and two cells', () => {
  const prefix = `test:router-stale:${randomBytes(8).toString('hex')}`
  const cleanups: Array<() => unknown> = []
  const coordinators: SyncCellOwnershipCoordinator[] = []
  const asked = new Map<string, Array<{ owns: boolean }>>()
  const landscapeId = 'router-stale-landscape'
  const workspaces: WorkspaceKey[] = []
  for (let index = 0; workspaces.length < 2; index += 1) {
    const workspace = { landscapeId, versionId: `router-stale-version-${index}` }
    if (workspacePartition(workspace, 2) === workspaces.length) workspaces.push(workspace)
  }
  const moved = workspaces[0]!
  const env = {
    SYNC_CELL_PARTITION_COUNT: '2', SYNC_CELL_MULTI_PARTITION: 'on', SYNC_CELL_PLACEMENT_MODE: 'placed',
    SYNC_CELL_TOPOLOGY_GENERATION: 'router-stale',
  }
  const partition = syncCellPartitionConfig(env)
  let db: IsolatedSchemaDb
  let runtime: RedisRuntime

  const listen = async (server: http.Server) => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())) })
    return (server.address() as AddressInfo).port
  }

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'router_stale')
    cleanups.push(() => db.teardown())
    const client = createClient({ url: TEST_REDIS_URL })
    await client.connect()
    cleanups.push(async () => {
      for await (const batch of client.scanIterator({ MATCH: `${prefix}:*`, COUNT: 100 })) {
        for (const key of Array.isArray(batch) ? batch : [batch]) await client.sendCommand(['DEL', key])
      }
      await client.close()
    })
    runtime = {
      configured: true, get ready() { return client.isReady }, prefix,
      send<T>(args: string[]) { return client.sendCommand(args) as Promise<T> },
    } as unknown as RedisRuntime
    await db.pool.query(`
      CREATE TABLE landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT);
      CREATE TABLE versions (
        id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
        label TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB
      );`)
    await db.pool.query('INSERT INTO landscapes(id, name, default_version_id) VALUES ($1, $1, $2)', [landscapeId, moved.versionId])
    await ensureSyncCellOwnershipSchema(db.pool)
    await installPlacementGroupSchema(db.pool)
    for (const workspace of workspaces) {
      await db.pool.query("INSERT INTO versions(id, landscape_id, label, root_url) VALUES ($1, $2, 'Main', $3)",
        [workspace.versionId, landscapeId, `unused-${workspace.versionId}`])
      await db.pool.query('INSERT INTO workspace_placement(landscape_id, version_id, partition, topology_generation) VALUES ($1, $2, $3, $4)',
        [landscapeId, workspace.versionId, workspacePartition(workspace, 2), partition.topologyGeneration])
    }
    for (const cellId of ['cell-a', 'cell-b']) {
      const door = http.createServer()
      const port = await listen(door)
      const coordinator = new SyncCellOwnershipCoordinator(db.pool, runtime, syncCellOwnershipConfig({
        ...env, SYNC_CELL_OWNERSHIP: 'on', SYNC_CELL_ID: cellId, SYNC_CELL_ADVERTISE_URL: `http://127.0.0.1:${port}`,
        SYNC_CELL_PARTITION_WORKER: 'off', SYNC_CELL_LEASE_TTL_MS: '60000', SYNC_CELL_RENEW_INTERVAL_MS: '25000',
        SYNC_CELL_PARTITION_LEASE_TTL_MS: '30000', SYNC_CELL_PARTITION_RENEW_INTERVAL_MS: '10000',
        SYNC_CELL_RECONCILE_INTERVAL_MS: '300000', SYNC_CELL_TELEMETRY_INTERVAL_MS: '300000',
      }))
      asked.set(cellId, [])
      door.on('upgrade', (request, stream) => {
        const socket = stream as Socket
        socket.on('error', () => socket.destroy())
        // A real cell closes when the browser leaves; a door that did not read
        // would keep the tunnel half-open and `server.close()` waiting.
        socket.on('end', () => socket.end())
        socket.resume()
        const url = new URL(request.url ?? '', 'http://door.invalid')
        const owns = coordinator.owns({ landscapeId: url.searchParams.get('landscapeId')!, versionId: url.searchParams.get('versionId')! })
        asked.get(cellId)!.push({ owns })
        if (owns) socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
        else socket.end('HTTP/1.1 503 No\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      })
      coordinators.push(coordinator)
      cleanups.push(() => coordinator.stop())
      await coordinator.start()
    }
  }, 120_000)

  afterAll(async () => {
    const errors: unknown[] = []
    for (const cleanup of cleanups.reverse()) { try { await cleanup() } catch (error) { errors.push(error) } }
    vi.restoreAllMocks()
    if (errors.length) throw new AggregateError(errors, 'Stale router fixture cleanup failed')
  })

  /** Same product parts as `routerMain`; `retries: false` takes the re-read of
   * placement away, which is the arm that shows what it is for. */
  async function startRouter(retries: boolean): Promise<{ port: number; handler: OwnerAwareWsUpgradeHandler; placement: RouterPlacementRefresh }> {
    const store = new FencedPartitionLeaseStore(runtime, partition.topologyGeneration, partition.placementMode, partition.reservedPartitions)
    const onError = (error: unknown) => { throw error }
    const directory = new WorkspaceDirectory({ db: db.pool, onError })
    const owners = new OwnerRouteMap(() => store.resolveAll(2), { enabled: true, refreshMs: 100, maxAgeMs: 300 }, onError)
    const placement = new RouterPlacementRefresh({
      db: db.pool, partition, intervalMs: 300_000, onError,
      onPublished: async () => {}, listenerFactory: () => ({ connect: async () => {}, stop: async () => {} }),
    })
    const handler = createOwnerAwareWsUpgradeHandler({
      partitionCount: 2, partitionOf: (workspace, count) => placement.resolver.partitionOf(workspace, count),
      resolveWorkspace: (requested) => directory.resolve(requested),
      residentOwner: (index) => owners.resolve(index), resolveOwner: (index) => store.resolve(index),
      refreshPlacement: retries ? () => placement.refreshAfterRefusal() : async () => {},
    })
    cleanups.push(() => directory.stop(), () => owners.stop(), () => placement.stop(), () => handler.stop())
    await Promise.all([directory.start(), owners.start(), placement.start()])
    const server = http.createServer()
    server.on('upgrade', (request, socket, head) => { void handler(request, socket, head) })
    return { port: await listen(server), handler, placement }
  }

  const upgrade = (port: number) => new Promise<number>((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, agent: false, path: `/automerge?landscapeId=${landscapeId}&versionId=current`,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') } })
    request.on('upgrade', (_response, socket) => { socket.on('error', () => {}); socket.destroy(); resolve(101) })
    request.on('response', (response) => { response.resume(); resolve(response.statusCode ?? 0) })
    request.on('error', reject)
    request.end()
  })

  it('the old owner refuses on its own owns(), and the router reaches the new one on the same connection', async () => {
    const source = coordinators.find((cell) => cell.owns(moved))!
    const destination = coordinators.find((cell) => cell !== source)!
    const [sourceId, destinationId] = [source.snapshot().cellId, destination.snapshot().cellId]
    const router = await startRouter(true)
    const withoutRetry = await startRouter(false)
    for (const { port } of [router, withoutRetry]) expect(await upgrade(port)).toBe(101)
    expect(asked.get(sourceId)).toEqual([{ owns: true }, { owns: true }])
    expect(asked.get(destinationId)).toEqual([])

    const k = 1 - workspacePartition(moved, 2)
    await db.pool.query('UPDATE workspace_placement SET partition = $1 WHERE landscape_id = $2 AND version_id = $3',
      [k, landscapeId, moved.versionId])
    await source.reconcileNow()
    await destination.reconcileNow()
    expect([source.owns(moved), destination.owns(moved)]).toEqual([false, true])
    // PRECONDITION: both routers still route to the old owner's partition.
    for (const { placement } of [router, withoutRetry]) expect(placement.resolver.partitionOf(moved, 2)).toBe(1 - k)
    for (const requests of asked.values()) requests.length = 0

    // CONTROL: without the re-read, refused, and accepted by nobody.
    expect(await upgrade(withoutRetry.port)).toBe(503)
    expect(asked.get(sourceId)).toEqual([{ owns: false }])
    expect(asked.get(destinationId)).toEqual([])

    expect(await upgrade(router.port)).toBe(101)
    expect(asked.get(sourceId)).toEqual([{ owns: false }, { owns: false }])
    expect(asked.get(destinationId)).toEqual([{ owns: true }])
    expect(router.handler.metricsSnapshot()).toMatchObject({ reroutes: 1, admissions: { connected: 2, failed: 0 } })

    // Learned: the next browser goes straight to the new owner.
    expect(await upgrade(router.port)).toBe(101)
    expect(asked.get(sourceId)).toHaveLength(2)
    expect(asked.get(destinationId)).toEqual([{ owns: true }, { owns: true }])
  }, 60_000)
})
