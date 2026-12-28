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
 * The change of default version at its edges, on real PostgreSQL: order, full
 * pools, ceilings, lost connections. Each case goes red on a mutant that the
 * other suites let live (QA review of 2026-12-16). The lease itself moves in
 * `defaultVersionWrite.integration.test.ts`; here this process always has it.
 */

import pg from 'pg'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchCheckedOutClients } from '../testing/checkedOutClients.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { DefaultVersionBusyError, DraftCannotBeDefaultError, writeDefaultVersion } from './defaultVersionWrite.js'
import { ensureSyncCellOwnershipSchema } from './ownership.js'
import { WriteAuthorityUnavailableError } from './writeAuthority.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe.skipIf(!TEST_DATABASE_URL)('writeDefaultVersion at its edges (live Postgres)', () => {
  const HOLD_APP = `dv-faults-hold-${process.pid}`
  let db: IsolatedSchemaDb
  const pools: pg.Pool[] = []
  const uncaught: string[] = []
  const allGivenBack: Array<() => Promise<void>> = []
  const onUncaught = (error: unknown): void => { uncaught.push(String(error)) }
  let moved: Array<string | null> = []
  let asked: string[] = []

  /** The guard's listener on checked-out clients is taken off: it would hide
   *  one missing in the product. */
  const pool = (max = 1, extra: pg.PoolConfig = {}): pg.Pool => {
    const made = guardIdleClientErrors(new pg.Pool({
      connectionString: TEST_DATABASE_URL, options: `-c search_path=${db.schema}`, max, connectionTimeoutMillis: 10_000, ...extra,
    }), 'default-version-faults', () => undefined)
    made.removeAllListeners('connect')
    pools.push(made)
    allGivenBack.push(watchCheckedOutClients(made))
    return made
  }

  beforeAll(async () => {
    process.on('uncaughtException', onUncaught)
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'default_version_faults')
    await db.pool.query(`
      CREATE TABLE landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT);
      CREATE TABLE versions (id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
        label TEXT NOT NULL, root_url TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active');
    `)
    await ensureSyncCellOwnershipSchema(db.pool)
  }, 60_000)

  beforeEach(async () => {
    moved = []
    asked = []
    uncaught.length = 0
    await db.pool.query('DELETE FROM landscapes')
    await db.pool.query(`INSERT INTO landscapes VALUES ('L', 'L', 'v1')`)
    await db.pool.query(`INSERT INTO versions (id, landscape_id, label, root_url)
      SELECT 'v' || n, 'L', 'v' || n, 'unused' FROM generate_series(1, 6) n`)
    await db.pool.query(`INSERT INTO sync_workspace_ownership (landscape_id, version_id, cell_id, fencing_token, lease_observed_expires_at)
      SELECT 'L', id, 'cell', 7, now() + interval '1 minute' FROM versions`)
  })

  afterEach(async () => {
    const leaks = (await Promise.allSettled(allGivenBack.map((check) => check()))).filter((outcome) => outcome.status === 'rejected')
    expect(leaks).toEqual([])
    // Per case, and after the check: kept to the end, they add up to 35 connections.
    allGivenBack.length = 0
    await Promise.all(pools.splice(0).map((made) => made.end()))
  })

  afterAll(async () => {
    process.off('uncaughtException', onUncaught)
    await Promise.all(pools.map((made) => made.end()))
    await db?.teardown()
  })

  const change = (main: pg.Pool, cell: pg.Pool, versionId: string): Promise<boolean> => writeDefaultVersion({
    db: main,
    cellDb: () => cell,
    landscapeId: 'L',
    versionId,
    registerAccess: async () => undefined,
    authorityOver: (workspace) => {
      asked.push(workspace.versionId)
      return { workspace, fencingToken: '7', stillHeld: () => true }
    },
    onMoved: (previous) => { moved.push(previous) },
  })
  const failure = (outcome: Promise<unknown>): Promise<unknown> => outcome.catch((error: unknown) => error)

  /** The pool, with `before` run just ahead of the statement starting so. */
  const ahead = (main: pg.Pool, statement: string, before: (client: pg.PoolClient) => unknown): pg.Pool => ({
    connect: async () => {
      const client = await main.connect()
      return new Proxy(client, {
        get(target, property) {
          if (property === 'query') {
            return async (...args: [string, unknown[]?]) => {
              if (args[0].startsWith(statement)) await before(target)
              return target.query(...args)
            }
          }
          const value = Reflect.get(target, property) as unknown
          return typeof value === 'function' ? (value.bind(target) as unknown) : value
        },
      })
    },
  }) as unknown as pg.Pool

  const currentDefault = async (): Promise<unknown> =>
    (await db.pool.query<{ d: string }>(`SELECT default_version_id AS d FROM landscapes`)).rows[0]?.d

  const landscapeIsFree = async (): Promise<void> => {
    const other = await db.pool.connect()
    try {
      await other.query('BEGIN')
      await expect(other.query('SELECT 1 FROM landscapes FOR UPDATE NOWAIT')).resolves.toBeTruthy()
    } finally {
      await other.query('ROLLBACK')
      other.release()
    }
  }

  it('after waiting for another change, holds the version it really leaves', async () => {
    const [main, cell] = [pool(3), pool(2)]
    let second: Promise<boolean> = Promise.resolve(false)
    await change(ahead(main, 'COMMIT', async () => {
      second = change(main, cell, 'v3')
      await sleep(300)
    }), cell, 'v2')
    await expect(second).resolves.toBe(true)
    expect(asked).toEqual(['v1', 'v2'])
  })

  it('five changes truly at once all succeed, each leaving another version', async () => {
    const [main, cell] = [pool(5), pool(5)]
    let arrived = 0
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { open = resolve })
    const together = ahead(main, 'SELECT default_version_id', () => {
      arrived += 1
      if (arrived === 5) open()
      return gate
    })
    await expect(Promise.all(['v2', 'v3', 'v4', 'v5', 'v6'].map((id) => change(together, cell, id))))
      .resolves.toEqual(Array(5).fill(true))
    expect(new Set(moved).size).toBe(5)
  })

  it('does not stop a version from being created meanwhile', async () => {
    let created = false
    await change(ahead(pool(), 'COMMIT', async () => {
      const other = await db.pool.connect()
      try {
        await other.query(`SET lock_timeout = '500ms'`)
        created = await other.query(`INSERT INTO versions (id, landscape_id, label, root_url) VALUES ('v9', 'L', 'v9', 'unused')`)
          .then(() => true, () => false)
      } finally {
        await other.query('RESET lock_timeout')
        other.release()
      }
    }), pool(), 'v2')
    expect(created).toBe(true)
  })

  it('announces nothing before the commit is sent', async () => {
    let before = -1
    await change(ahead(pool(), 'COMMIT', () => { before = moved.length }), pool(), 'v2')
    expect([before, moved]).toEqual([0, ['v1']])
  })

  it('naming the default already in place asks for no lease', async () => {
    await expect(change(pool(), pool(), 'v1')).resolves.toBe(true)
    expect(asked).toEqual([])
  })

  it('a version being prepared, or whose copy failed, is never the default', async () => {
    for (const status of ['preparing', 'copy-failed']) {
      await db.pool.query(`UPDATE versions SET status = $1 WHERE id = 'v2'`, [status])
      await expect(change(pool(), pool(), 'v2'), status).resolves.toBe(false)
    }
    expect(await currentDefault()).toBe('v1')
  })

  it('Owner decision: a draft, active or merged, is never the default — its own error, before any lease or right is asked', async () => {
    let registered = 0
    for (const status of ['active', 'merged']) {
      await db.pool.query(`UPDATE versions SET kind = 'draft', status = $1 WHERE id = 'v2'`, [status])
      const refused = await failure(writeDefaultVersion({
        db: pool(), cellDb: () => pool(), landscapeId: 'L', versionId: 'v2',
        registerAccess: async () => { registered += 1 },
        authorityOver: (workspace) => { asked.push(workspace.versionId); return { workspace, fencingToken: '7', stillHeld: () => true } },
        onMoved: (previous) => { moved.push(previous) },
      }))
      expect(refused, status).toBeInstanceOf(DraftCannotBeDefaultError)
      expect(refused, status).toMatchObject({ code: 'draft-not-default', status: 409, versionId: 'v2' })
    }
    expect(await currentDefault()).toBe('v1')
    expect({ moved, asked, registered }).toEqual({ moved: [], asked: [], registered: 0 })
    // A draft of ANOTHER landscape is not this landscape's draft: not found.
    await db.pool.query(`INSERT INTO landscapes VALUES ('L2', 'L2', NULL)`)
    await db.pool.query(`INSERT INTO versions (id, landscape_id, label, root_url, kind) VALUES ('d-elsewhere', 'L2', 'd', 'unused', 'draft')`)
    await expect(change(pool(), pool(), 'd-elsewhere')).resolves.toBe(false)
  })

  it('Owner decision: a default that is already a draft is left by an ordinary change', async () => {
    await db.pool.query(`UPDATE versions SET kind = 'draft' WHERE id = 'v1'`)
    await expect(change(pool(), pool(), 'v2')).resolves.toBe(true)
    expect(await currentDefault()).toBe('v2')
    expect(moved).toEqual(['v1'])
    expect(asked).toEqual(['v1'])
  })

  it('Owner decision: asking again for a default that is already a draft is refused too, not a silent no-op', async () => {
    // Pinned on purpose (correctness lens, 2026-12-18): before the no-draft-default rule this answered
    // `true` without writing. Now the version ARRIVED AT is asked, whichever it is.
    await db.pool.query(`UPDATE versions SET kind = 'draft' WHERE id = 'v1'`)
    expect(await failure(change(pool(), pool(), 'v1'))).toBeInstanceOf(DraftCannotBeDefaultError)
    expect(await currentDefault()).toBe('v1')
    expect({ moved, asked }).toEqual({ moved: [], asked: [] })
  })

  it('Owner decision: the connection failing after the draft is seen still answers "draft", not "busy, try again"', async () => {
    await db.pool.query(`UPDATE versions SET kind = 'draft' WHERE id = 'v2'`)
    const failing = ahead(pool(), `SELECT 1 FROM versions WHERE id = $2 AND landscape_id = $1 AND kind = 'draft'`,
      (client) => { client.emit('error', new Error('the connection went away')) })
    expect(await failure(change(failing, pool(), 'v2'))).toBeInstanceOf(DraftCannotBeDefaultError)
    expect(await currentDefault()).toBe('v1')
  })

  it('the UPDATE asks again: a target that stopped being eligible after the check is not written', async () => {
    // QA lens, 2026-12-18 (a surviving mutant). No code path does this today: the
    // re-check is defence in depth, and this pins it.
    await expect(writeDefaultVersion({
      db: pool(), cellDb: () => pool(), landscapeId: 'L', versionId: 'v2',
      registerAccess: async (client) => { await client.query(`UPDATE versions SET kind = 'draft' WHERE id = 'v2'`) },
      authorityOver: (workspace) => { asked.push(workspace.versionId); return { workspace, fencingToken: '7', stillHeld: () => true } },
      onMoved: (previous) => { moved.push(previous) },
    })).resolves.toBe(false)
    expect(await currentDefault()).toBe('v1')
    expect(moved).toEqual([])
  })

  it('without any ownership row, refuses', async () => {
    await db.pool.query(`DELETE FROM sync_workspace_ownership WHERE version_id = 'v1'`)
    await expect(change(pool(), pool(), 'v2')).rejects.toBeInstanceOf(WriteAuthorityUnavailableError)
    expect(await currentDefault()).toBe('v1')
  })

  it('a full pool, either one, is a refusal', async () => {
    const small = pool(1, { connectionTimeoutMillis: 300 })
    const taken = await small.connect()
    try {
      expect(await failure(change(pool(), small, 'v2')), 'the cell’s').toBeInstanceOf(DefaultVersionBusyError)
      expect(await failure(change(small, pool(), 'v2')), 'the catalogue’s').toBeInstanceOf(DefaultVersionBusyError)
    } finally { taken.release() }
    expect(moved).toEqual([])
  })

  it('both transactions carry their ceilings', async () => {
    const seen: Record<string, unknown> = {}
    const read = (name: string) => async (client: pg.PoolClient) => {
      seen[name] = (await client.query(`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement,
        current_setting('idle_in_transaction_session_timeout') AS idle`)).rows[0]
    }
    await change(
      ahead(pool(), 'SELECT default_version_id', read('catalogue')), ahead(pool(), 'SELECT fencing_token', read('hold')), 'v2')
    expect(seen).toEqual({
      catalogue: { lock: '2s', statement: '2500ms', idle: '4s' },
      hold: { lock: '2s', statement: '2500ms', idle: '10s' },
    })
  })

  it('a statement that runs too long is a refusal', async () => {
    const slow = ahead(pool(), 'UPDATE landscapes', (client) => client.query('SELECT pg_sleep(8)'))
    expect(await failure(change(slow, pool(), 'v2'))).toBeInstanceOf(DefaultVersionBusyError)
    expect(await currentDefault()).toBe('v1')
  }, 15_000)

  it('a process gone silent, or waiting for a full pool, gives the landscape back by itself', async () => {
    const silent = failure(change(ahead(pool(), 'UPDATE landscapes', () => sleep(6_000)), pool(), 'v2'))
    await sleep(5_000)
    await landscapeIsFree()
    expect(await silent).toBeInstanceOf(DefaultVersionBusyError)

    const small = pool()
    const taken = await small.connect()
    const waiting = failure(change(pool(), small, 'v2'))
    try {
      await sleep(5_000)
      await landscapeIsFree()
    } finally { taken.release() }
    expect(await waiting).toBeInstanceOf(DefaultVersionBusyError)
    expect(await currentDefault()).toBe('v1')
  }, 30_000)

  it('the catalogue’s connection lost before the write: a refusal, nothing uncaught, the client gone', async () => {
    const main = pool(2)
    const outcome = await failure(change(ahead(main, 'UPDATE landscapes', async (client) => {
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      await db.pool.query('SELECT pg_terminate_backend($1)', [rows[0]!.pid])
      await sleep(200)
    }), pool(), 'v2'))
    expect(outcome).toBeInstanceOf(DefaultVersionBusyError)
    expect(uncaught).toEqual([])
    expect(main.totalCount).toBe(0)
  })

  it('the hold lost before the write is a refusal; lost at the commit, it is reported', async () => {
    const killHold = async () => {
      const { rowCount } = await db.pool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [HOLD_APP])
      expect(rowCount, 'VACUITY: no hold to kill').toBe(1)
      await sleep(200)
    }
    const holder = (): pg.Pool => pool(1, { application_name: HOLD_APP })
    expect(await failure(change(ahead(pool(), 'UPDATE landscapes', killHold), holder(), 'v2')))
      .toBeInstanceOf(WriteAuthorityUnavailableError)
    expect(uncaught).toEqual([])

    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await expect(change(ahead(pool(), 'COMMIT', killHold), holder(), 'v2')).resolves.toBe(true)
      expect(warned.mock.calls.map(([line]) => String(line)).join('\n')).toContain('sync.cell.default_version_hold_lost')
    } finally { warned.mockRestore() }
    expect(moved).toEqual(['v1'])
  })
})
