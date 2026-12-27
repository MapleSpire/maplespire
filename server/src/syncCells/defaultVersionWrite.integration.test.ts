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
 * The change of default version against a lease that moves, on real PostgreSQL,
 * real Redis and two real ownership coordinators. Only the placement mapping is
 * injected, to move the workspace from one cell to the other on demand.
 */

import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { createClient } from 'redis'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import type { RedisRuntime } from '../runtime/redis.js'
import { dependencyOutageResponse } from '../runtime/dependencyOutageResponse.js'
import { watchCheckedOutClients } from '../testing/checkedOutClients.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { installPlacementGroupSchema } from '../testing/placementGroupSchema.js'
import { workspacePartition } from './assignment.js'
import { DefaultVersionBusyError, DefaultVersionUnconfirmedError, writeDefaultVersion, type DefaultVersionWrite } from './defaultVersionWrite.js'
import { ensureSyncCellOwnershipSchema, SyncCellOwnershipCoordinator, syncCellOwnershipConfig } from './ownership.js'
import { requireWriteAuthority, WriteAuthorityUnavailableError } from './writeAuthority.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL
const TEST_REDIS_URL = process.env.TEST_REDIS_URL

const L = 'land'
const [V1, V2, V3] = ['v1', 'v2', 'v3']
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe.skipIf(!TEST_DATABASE_URL || !TEST_REDIS_URL)('writeDefaultVersion holds the version being left (live Postgres, Redis, two coordinators)', () => {
  const redis = createClient({ url: TEST_REDIS_URL })
  let db: IsolatedSchemaDb
  /** Shaped like `syncCellPool`: its own `lock_timeout`. */
  let cellPool: pg.Pool
  const cells: SyncCellOwnershipCoordinator[] = []
  let partition = 0
  let moved: Array<string | null> = []
  /** Whether each `moved` was a COMMIT that answered (only those are announced). */
  let confirmed: boolean[] = []
  const allGivenBack: Array<() => Promise<void>> = []

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'default_version_write')
    cellPool = guardIdleClientErrors(
      new pg.Pool({ connectionString: TEST_DATABASE_URL, options: `-c search_path=${db.schema}`, lock_timeout: 2_000, max: 5 }),
      'test:sync-cell',
    )
    allGivenBack.push(watchCheckedOutClients(db.pool), watchCheckedOutClients(cellPool))
    await redis.connect()
    await db.pool.query(`
      CREATE TABLE landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT);
      CREATE TABLE versions (id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
        label TEXT NOT NULL, root_url TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active');
    `)
    await ensureSyncCellOwnershipSchema(db.pool)
    await installPlacementGroupSchema(db.pool)
  }, 120_000)

  beforeEach(async () => {
    moved = []
    confirmed = []
    partition = 0
    await db.pool.query('DELETE FROM landscapes')
    await db.pool.query(`INSERT INTO landscapes VALUES ($1, 'L', $2)`, [L, V1])
    await db.pool.query(`INSERT INTO versions (id, landscape_id, label, root_url)
      SELECT v, $1, v, 'unused' FROM unnest($2::text[]) v`, [L, [V1, V2, V3]])
  })

  afterEach(async () => {
    for (const cell of cells.splice(0).reverse()) await cell.stop()
    const leaks = (await Promise.allSettled(allGivenBack.map((check) => check()))).filter((outcome) => outcome.status === 'rejected')
    expect(leaks).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await redis.quit().catch(() => undefined)
    await cellPool?.end()
    await db?.teardown()
  })

  /** Two cells; V1 follows `partition`, everything else stays where it hashes. */
  async function boot(lease = { ttl: '60000', renew: '25000' }) {
    const prefix = `test:default-version:${randomBytes(8).toString('hex')}`
    const runtime = {
      configured: true,
      get ready() { return redis.isReady },
      prefix,
      send<T>(args: string[]) { return redis.sendCommand(args) as Promise<T> },
    } as unknown as RedisRuntime
    for (const id of ['cell-source', 'cell-destination']) {
      const cell = new SyncCellOwnershipCoordinator(cellPool, runtime, syncCellOwnershipConfig({
        SYNC_CELL_OWNERSHIP: 'on', SYNC_CELL_ID: id,
        SYNC_CELL_TOPOLOGY_GENERATION: 'default-version', SYNC_CELL_PARTITION_COUNT: '2',
        SYNC_CELL_MULTI_PARTITION: 'on', SYNC_CELL_PLACEMENT_MODE: 'placed', SYNC_CELL_PARTITION_WORKER: 'off',
        SYNC_CELL_LEASE_TTL_MS: lease.ttl, SYNC_CELL_RENEW_INTERVAL_MS: lease.renew,
        SYNC_CELL_PARTITION_LEASE_TTL_MS: '30000', SYNC_CELL_PARTITION_RENEW_INTERVAL_MS: '10000',
        SYNC_CELL_RECONCILE_INTERVAL_MS: '300000', SYNC_CELL_TELEMETRY_INTERVAL_MS: '300000',
      }), Date.now, {
        partitionOf: (value, count) => (value.versionId === V1 ? partition : workspacePartition(value, count)),
      })
      cells.push(cell)
      await cell.start()
    }
    const source = cells.find((cell) => cell.snapshot().partitionIndex === 0)!
    const destination = cells.find((cell) => cell.snapshot().partitionIndex === 1)!
    const left = { landscapeId: L, versionId: V1 }
    expect([source.owns(left), destination.owns(left)]).toEqual([true, false])
    return { source, destination, left }
  }

  const change = (
    owner: SyncCellOwnershipCoordinator | null, versionId: string, options: Partial<DefaultVersionWrite> = {},
  ): Promise<boolean> => writeDefaultVersion({
    db: db.pool,
    cellDb: () => cellPool,
    landscapeId: L,
    versionId,
    // The real one is driven by `landscapes.defaultAccess.integration.test.ts`.
    registerAccess: async () => undefined,
    authorityOver: (workspace) => requireWriteAuthority(owner, workspace, { required: owner !== null }),
    onMoved: (previous, answered) => { moved.push(previous); confirmed.push(answered) },
    ...options,
  })

  /** The pool, with a hook around the COMMIT. */
  const aroundCommit = (run: (commit: () => Promise<unknown>, client: pg.PoolClient) => Promise<unknown>) => ({
    connect: async () => {
      const client = await db.pool.connect()
      return new Proxy(client, {
        get(target, property) {
          if (property === 'query') {
            return (...args: [string, unknown[]?]) => (args[0] === 'COMMIT'
              ? run(() => target.query('COMMIT'), target) : target.query(...args))
          }
          const value = Reflect.get(target, property) as unknown
          return typeof value === 'function' ? (value.bind(target) as unknown) : value
        },
      })
    },
  }) as unknown as DefaultVersionWrite['db']

  const currentDefault = async (): Promise<string | null | undefined> => (
    await db.pool.query<{ default_version_id: string | null }>('SELECT default_version_id FROM landscapes WHERE id = $1', [L])
  ).rows[0]?.default_version_id

  it('a successor cannot serve the version before the new default is committed', async () => {
    const { source, destination, left } = await boot()
    const ownershipOid = (await db.pool.query<{ oid: number }>(`SELECT 'sync_workspace_ownership'::regclass::oid AS oid`)).rows[0]!.oid
    let takeover: Promise<unknown> = Promise.resolve()
    let defaultWhenServed: string | null | undefined
    await expect(change(source, V2, {
      db: aroundCommit(async (commit) => {
        partition = 1
        // The source gives the lease up, the destination takes it.
        takeover = (async () => {
          const deadline = Date.now() + 15_000
          while (!destination.owns(left) && Date.now() < deadline) {
            await Promise.all([source.reconcileNow(), destination.reconcileNow()])
          }
          defaultWhenServed = await currentDefault()
        })()
        await expect.poll(async () => (await db.pool.query(`SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE '%sync_workspace_ownership%'
            AND $1::oid = ANY (SELECT l.relation FROM pg_locks l WHERE l.pid = pg_stat_activity.pid)`,
          [ownershipOid])).rowCount, { timeout: 5_000 }).toBeGreaterThan(0)
        await sleep(500)
        expect(destination.owns(left), 'served before the commit').toBe(false)
        return commit()
      }),
    })).resolves.toBe(true)
    await takeover
    expect(destination.owns(left), 'VACUITY: the successor never took over').toBe(true)
    expect(defaultWhenServed).toBe(V2)
    expect(moved).toEqual([V1])
    expect(confirmed).toEqual([true])
  }, 30_000)

  it('a cell that lost the version before the write is refused: nothing written, nothing announced', async () => {
    const { source, destination } = await boot()
    partition = 1
    await source.reconcileNow()
    await destination.reconcileNow()
    const refusal = await change(source, V2).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(WriteAuthorityUnavailableError)
    expect(dependencyOutageResponse(refusal)).toMatchObject({ status: 503, body: { retryable: true, wrote: 'nothing' } })
    expect(await currentDefault()).toBe(V1)
    expect(moved).toEqual([])
    // The retry, placed on the new owner, goes through.
    await expect(change(destination, V2)).resolves.toBe(true)
    expect(moved).toEqual([V1])
  }, 30_000)

  it('a cell that does not know yet is stopped by the durable row: newer token, or released', async () => {
    const { source, left } = await boot()
    for (const sql of ['fencing_token = fencing_token + 1', 'fencing_token = fencing_token - 1, released_at = now()']) {
      await db.pool.query(`UPDATE sync_workspace_ownership SET ${sql} WHERE version_id = $1`, [V1])
      expect(source.owns(left), 'VACUITY: this cell still believes').toBe(true)
      await expect(change(source, V2), sql).rejects.toBeInstanceOf(WriteAuthorityUnavailableError)
    }
    expect(await currentDefault()).toBe(V1)
    expect(moved).toEqual([])
  }, 30_000)

  it('two changes at once each report the version they really left', async () => {
    let second: Promise<boolean> = Promise.resolve(false)
    await expect(change(null, V2, {
      db: aroundCommit(async (commit) => {
        second = change(null, V3)
        await sleep(300)
        return commit()
      }),
    })).resolves.toBe(true)
    await expect(second).resolves.toBe(true)
    expect(moved).toEqual([V1, V2])
    expect(await currentDefault()).toBe(V3)
  })

  it('a commit whose answer is lost still announces: a retry would find nothing left to announce', async () => {
    const lost = new Error('Connection terminated unexpectedly')
    await expect(change(null, V2, {
      db: aroundCommit(async (commit) => { await commit(); throw lost }),
    }).catch((error: unknown) => {
      expect(error).toBeInstanceOf(DefaultVersionUnconfirmedError)
      expect((error as Error).cause).toBe(lost)
      expect(dependencyOutageResponse(error)).toMatchObject({ status: 503, body: { code: 'default-version-unconfirmed' } })
      return 'refused'
    })).resolves.toBe('refused')
    expect(await currentDefault()).toBe(V2)
    expect(moved).toEqual([V1])
    // Drained, but not announced on the open sockets.
    expect(confirmed).toEqual([false])
    await expect(change(null, V2)).resolves.toBe(true)
    expect(moved, 'the retry names the new default as left, which the handler ignores').toEqual([V1, V2])
    expect(confirmed).toEqual([false, true])
  })

  it('a failure BEFORE the commit announces nothing', async () => {
    await expect(change(null, V2, {
      authorityOver: () => { throw new WriteAuthorityUnavailableError('warming-up', { landscapeId: L, versionId: V1 }) },
    })).rejects.toThrow()
    await expect(change(null, 'nope')).resolves.toBe(false)
    expect(moved).toEqual([])
    expect(await currentDefault()).toBe(V1)
  })

  it('waits for a lock at most 2 s, writes nothing, and gives back a clean connection', async () => {
    const holder = await db.pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM landscapes WHERE id = $1 FOR UPDATE', [L])
      const startedAt = performance.now()
      const refusal = await change(null, V2).catch((error: unknown) => error)
      const waited = performance.now() - startedAt
      expect(refusal).toBeInstanceOf(DefaultVersionBusyError)
      expect(waited).toBeGreaterThan(1_500)
      expect(waited).toBeLessThan(4_000)
      expect(dependencyOutageResponse(refusal)).toMatchObject({ status: 503, body: { retryable: true, wrote: 'nothing' } })
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
    expect(moved).toEqual([])
    const clients = await Promise.all(Array.from({ length: db.pool.totalCount }, () => db.pool.connect()))
    try {
      for (const client of clients) {
        const { rows } = await client.query(`SELECT current_setting('lock_timeout') AS l, current_setting('statement_timeout') AS s,
          current_setting('idle_in_transaction_session_timeout') AS i`)
        expect(rows[0]).toEqual({ l: '0', s: '0', i: '0' })
      }
    } finally { for (const client of clients) client.release() }
  }, 15_000)

  it('a connection killed while it holds the rows: an error, no uncaught exception, and the client is discarded', async () => {
    const before = db.pool.totalCount
    await expect(change(null, V2, {
      db: aroundCommit(async (commit, client) => {
        const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        await db.pool.query('SELECT pg_terminate_backend($1)', [rows[0]!.pid])
        await sleep(200)
        return commit()
      }),
    })).rejects.toBeInstanceOf(DefaultVersionUnconfirmedError)
    expect(db.pool.totalCount).toBeLessThanOrEqual(before)
    expect(await currentDefault(), 'rolled back by the server').toBe(V1)
    // Reported although it did not happen: the commit had been sent as far as
    // this function can tell. Unconfirmed, so it is drained (one reconnect for
    // the tabs of V1) and not announced on their sockets.
    expect(moved).toEqual([V1])
    expect(confirmed).toEqual([false])
  }, 15_000)

  it('a hold lost before the commit refuses the change; lost during it, the change is announced', async () => {
    const { source } = await boot()
    const killHold = async () => {
      const { rowCount } = await db.pool.query(`SELECT pg_terminate_backend(l.pid) FROM pg_locks l
        JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'sync_workspace_ownership'
          AND c.relnamespace = $1::regnamespace AND l.mode = 'RowShareLock' AND l.granted`, [db.schema])
      expect(rowCount, 'VACUITY: no hold to kill').toBe(1)
      await sleep(200)
    }
    const beforeTheWrite = {
      connect: async () => {
        const client = await db.pool.connect()
        return new Proxy(client, {
          get(target, property) {
            if (property === 'query') {
              return async (...args: [string, unknown[]?]) => {
                if (args[0].startsWith('UPDATE landscapes')) await killHold()
                return target.query(...args)
              }
            }
            const value = Reflect.get(target, property) as unknown
            return typeof value === 'function' ? (value.bind(target) as unknown) : value
          },
        })
      },
    } as unknown as DefaultVersionWrite['db']
    // The connection dies while the row is being locked: refused, not a 500.
    const dyingCell = {
      connect: async () => {
        const client = await cellPool.connect()
        const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        return new Proxy(client, {
          get(target, property) {
            if (property === 'query') {
              return async (...args: [string, unknown[]?]) => {
                if (args[0].includes('FOR SHARE')) {
                  await db.pool.query('SELECT pg_terminate_backend($1)', [rows[0]!.pid])
                  await sleep(200)
                }
                return target.query(...args)
              }
            }
            const value = Reflect.get(target, property) as unknown
            return typeof value === 'function' ? (value.bind(target) as unknown) : value
          },
        })
      },
    } as unknown as DefaultVersionWrite['db']
    await expect(change(source, V2, { cellDb: () => dyingCell })).rejects.toBeInstanceOf(DefaultVersionBusyError)
    await expect(change(source, V2, { db: beforeTheWrite })).rejects.toBeInstanceOf(WriteAuthorityUnavailableError)
    expect(await currentDefault()).toBe(V1)
    expect(moved).toEqual([])
    await expect(change(source, V2, { db: aroundCommit(async (commit) => { await killHold(); return commit() }) })).resolves.toBe(true)
    expect(moved).toEqual([V1])
  }, 30_000)

  it('does not deadlock with the deletion of the landscape: the deletion first', async () => {
    const { source } = await boot()
    // The landscape locked first: the change waits for it holding NOTHING the
    // cascade needs. In the other order the deletion would wait for the hold.
    const deleting = await db.pool.connect()
    const ownershipRows = async () => (await db.pool.query('SELECT 1 FROM sync_workspace_ownership WHERE version_id = $1', [V1])).rowCount
    expect(await ownershipRows(), 'VACUITY: no ownership row for the cascade').toBe(1)
    try {
      await deleting.query('BEGIN')
      await deleting.query('SELECT 1 FROM landscapes WHERE id = $1 FOR UPDATE', [L])
      const waiting = change(source, V2)
      await sleep(300)
      const startedAt = performance.now()
      await deleting.query('DELETE FROM landscapes WHERE id = $1', [L])
      expect(performance.now() - startedAt, 'the cascade waited for the change').toBeLessThan(1_000)
      await deleting.query('COMMIT')
      await expect(waiting).resolves.toBe(false)
      expect(await ownershipRows()).toBe(0)
    } finally { deleting.release() }
  }, 30_000)

  it('does not deadlock with the deletion of the landscape: the change first', async () => {
    const { source } = await boot()
    let deletion: Promise<unknown> = Promise.resolve()
    await expect(change(source, V2, {
      db: aroundCommit(async (commit) => {
        deletion = db.pool.query('DELETE FROM landscapes WHERE id = $1', [L])
        await sleep(300)
        return commit()
      }),
    })).resolves.toBe(true)
    await deletion
    expect(await currentDefault()).toBeUndefined()
  }, 30_000)

  it('announces as soon as the commit is in, even if the hold cannot be given back', async () => {
    const { source } = await boot()
    let letGo: () => void = () => undefined
    const stuck = new Promise<void>((resolve) => { letGo = resolve })
    const stuckRollback = {
      connect: async () => {
        const client = await cellPool.connect()
        return new Proxy(client, {
          get(target, property) {
            if (property === 'query') {
              return async (...args: [string, unknown[]?]) => {
                if (args[0] === 'ROLLBACK') await stuck
                return target.query(...args)
              }
            }
            const value = Reflect.get(target, property) as unknown
            return typeof value === 'function' ? (value.bind(target) as unknown) : value
          },
        })
      },
    } as unknown as DefaultVersionWrite['db']
    const answer = change(source, V2, { cellDb: () => stuckRollback })
    try {
      await expect.poll(() => moved, { timeout: 3_000 }).toEqual([V1])
      expect(await currentDefault()).toBe(V2)
    } finally { letGo() }
    await expect(answer).resolves.toBe(true)
    expect(moved, 'once').toEqual([V1])
  }, 30_000)

  it('full pools: every change ends in time, is refused cleanly, and every client comes back', async () => {
    const { source } = await boot()
    const small = (max: number) => guardIdleClientErrors(new pg.Pool({
      connectionString: TEST_DATABASE_URL, options: `-c search_path=${db.schema}`, max, connectionTimeoutMillis: 6_000,
    }), 'test:small')
    const [catalogue, cell] = [small(2), small(1)]
    const run = (versionId: string) => change(source, versionId, { db: catalogue, cellDb: () => cell })
      .catch((error: unknown) => error)
    try {
      // Ten at once through two connections, each needing the one cell client.
      const outcomes = await Promise.all(Array.from({ length: 10 }, (_, i) => run(i % 2 ? V2 : V3)))
      for (const outcome of outcomes) {
        expect(outcome === true || dependencyOutageResponse(outcome)?.status === 503, String(outcome)).toBe(true)
      }
      expect(outcomes, 'VACUITY: none got through').toContain(true)
      // The cell's only client taken by someone else, for longer than the wait.
      await db.pool.query('UPDATE landscapes SET default_version_id = $1', [V1])
      moved = []
      const taken = await cell.connect()
      const startedAt = performance.now()
      const refusals = await Promise.all([run(V2), run(V3)])
      taken.release()
      expect(performance.now() - startedAt).toBeLessThan(14_000)
      for (const refusal of refusals) {
        expect(refusal).toBeInstanceOf(DefaultVersionBusyError)
        expect(dependencyOutageResponse(refusal)).toMatchObject({ status: 503, body: { wrote: 'nothing' } })
      }
      expect(moved).toEqual([])
      expect(await currentDefault()).toBe(V1)
      for (const pool of [catalogue, cell]) {
        expect([pool.waitingCount, pool.totalCount - pool.idleCount], 'a client was not given back').toEqual([0, 0])
      }
      await expect(run(V2)).resolves.toBe(true)
    } finally { await Promise.all([catalogue.end(), cell.end()]) }
  }, 60_000)

  it('the lease outlives a lock held for longer than its whole TTL', async () => {
    // Far longer than the ceilings allow this transaction to hold it: 8 s
    // against a TTL of 6 s, the shortest the configuration accepts.
    const { source, left } = await boot({ ttl: '6000', renew: '2000' })
    const token = source.fencingToken(left)
    const holder = await db.pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM sync_workspace_ownership WHERE version_id = $1 FOR SHARE', [V1])
      for (let elapsed = 0; elapsed < 8_000; elapsed += 250) {
        await sleep(250)
        expect(source.owns(left), `lost after ${elapsed} ms`).toBe(true)
      }
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
    expect(source.fencingToken(left)).toBe(token)
  }, 30_000)
})
