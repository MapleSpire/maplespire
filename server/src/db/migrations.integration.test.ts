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

import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'
import { MIGRATION_ADVISORY_LOCK_KEY, runMigrations, withMigrationLock, type Migration } from './migrations.js'
import { guardIdleClientErrors } from './poolErrorGuard.js'
import { createOwnDatabase } from '../testing/ownDatabase.js'

/**
 * Against a real Postgres, because two of the three things this module claims
 * are properties of Postgres rather than of the function body: `pg_advisory_lock`
 * actually serialising two connections, and a failed migration rolling back with
 * its ledger row. A fake pool would agree with any implementation.
 */
const SHARED_URL = process.env.DATABASE_URL ?? 'postgres://maplespire:maplespire@localhost:5432/maplespire'
// Its OWN database: the non-transactional migration runs CREATE
// INDEX CONCURRENTLY, which waits for every older snapshot in the DATABASE —
// in the shared one, a parallel file's transaction timed it out (CI
// 2026-12-14) — and the migration key is an advisory lock, per database too,
// that the other files' real migrations take in the shared one. No fallback
// to the shared database: without its own, the file skips, and the skip gate
// of ci:local reports a skip nobody declared.
const own = await createOwnDatabase(SHARED_URL, 'migrations_test').catch(() => null)
const URL = own?.url ?? ''
const SCHEMA = 'migrations_test'

async function probePool(): Promise<pg.Pool | null> {
  const p = guardIdleClientErrors(new pg.Pool({
    connectionString: URL,
    max: 4,
    connectionTimeoutMillis: 4000,
    options: `-c search_path=${SCHEMA}`,
  }), 'migrations:p')
  try {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: URL, max: 1, connectionTimeoutMillis: 4000 }), 'migrations:bootstrap')
    try {
      await bootstrap.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`)
    } finally {
      await bootstrap.end().catch(() => {})
    }
    await p.query('SELECT 1')
    return p
  } catch {
    await p.end().catch(() => {})
    return null
  }
}

const pool = own ? await probePool() : null
if (own && !pool) await own.drop()
const suite = pool ? describe : describe.skip
if (!pool) console.warn(`[migrations] no Postgres at ${SHARED_URL}, or no database of its own there — skipping`)

const silent = () => {}

suite('schema migration runner', () => {
  beforeEach(async () => {
    await pool!.query(`DROP TABLE IF EXISTS schema_migrations, widget, gadget`)
  })

  afterAll(async () => {
    const client = await pool!.connect()
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    } finally {
      client.release()
      await pool!.end()
      await own?.drop()
    }
  }, 60_000)

  it('applies pending migrations in order and records them', async () => {
    const order: string[] = []
    const migrations: Migration[] = [
      { id: '0001-a', run: async (c) => { order.push('a'); await c.query('CREATE TABLE widget (id INT)') } },
      { id: '0002-b', run: async (c) => { order.push('b'); await c.query('CREATE TABLE gadget (id INT)') } },
    ]

    const outcome = await runMigrations(pool!, migrations, { log: silent })

    expect(order).toEqual(['a', 'b'])
    expect(outcome.applied).toEqual(['0001-a', '0002-b'])
    const { rows } = await pool!.query<{ id: string }>('SELECT id FROM schema_migrations ORDER BY id')
    expect(rows.map((row) => row.id)).toEqual(['0001-a', '0002-b'])
  })

  it('does not re-run a recorded migration', async () => {
    let runs = 0
    const migrations: Migration[] = [{ id: '0001-a', run: async () => { runs += 1 } }]

    await runMigrations(pool!, migrations, { log: silent })
    const second = await runMigrations(pool!, migrations, { log: silent })

    expect(runs).toBe(1)
    expect(second.applied).toEqual([])
    expect(second.alreadyApplied).toEqual(['0001-a'])
  })

  it('re-runs a repeatable migration every time, and refreshes its ledger row', async () => {
    // The property the baseline depends on: `ensure*Schema` running on every
    // boot is how columns get added, so recording it applied-once would
    // silently disable the next `ADD COLUMN IF NOT EXISTS` someone writes.
    let runs = 0
    const migrations: Migration[] = [{ id: '0001-baseline', repeatable: true, run: async () => { runs += 1 } }]

    await runMigrations(pool!, migrations, { log: silent })
    const first = await pool!.query<{ applied_at: Date }>('SELECT applied_at FROM schema_migrations')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const second = await runMigrations(pool!, migrations, { log: silent })

    expect(runs).toBe(2)
    expect(second.repeated).toEqual(['0001-baseline'])
    expect(second.applied).toEqual([])
    const after = await pool!.query<{ applied_at: Date }>('SELECT applied_at FROM schema_migrations')
    expect(after.rows[0].applied_at.getTime()).toBeGreaterThan(first.rows[0].applied_at.getTime())
  })

  it('a failed migration rolls back and is NOT recorded', async () => {
    // The ledger must never claim work that did not land, or the next deploy
    // skips a migration that never ran — which is worse than failing to boot.
    const migrations: Migration[] = [
      { id: '0001-a', run: async (c) => { await c.query('CREATE TABLE widget (id INT)') } },
      { id: '0002-boom', run: async (c) => {
        await c.query('CREATE TABLE gadget (id INT)')
        throw new Error('backfill exploded')
      } },
    ]

    await expect(runMigrations(pool!, migrations, { log: silent })).rejects.toThrow('migration 0002-boom failed')

    const recorded = await pool!.query<{ id: string }>('SELECT id FROM schema_migrations')
    expect(recorded.rows.map((row) => row.id)).toEqual(['0001-a'])
    // …and its DDL went with it.
    const gadget = await pool!.query<{ exists: string | null }>(`SELECT to_regclass('${SCHEMA}.gadget')::text AS exists`)
    expect(gadget.rows[0].exists).toBeNull()
  })

  it('serialises concurrent runners, so only one applies each migration', async () => {
    // Two servers booting together is the ordinary case in a rolling deploy, and
    // concurrent DDL against the same catalog can hit 'deadlock detected'.
    let runs = 0
    const slow: Migration[] = [{
      id: '0001-slow',
      run: async (c) => {
        runs += 1
        await c.query('CREATE TABLE widget (id INT)')
        await new Promise((resolve) => setTimeout(resolve, 250))
      },
    }]

    const [first, second] = await Promise.all([
      runMigrations(pool!, slow, { log: silent }),
      runMigrations(pool!, slow, { log: silent }),
    ])

    expect(runs).toBe(1)
    // Whichever lost the race saw it already applied rather than doing it again.
    const appliedCount = first.applied.length + second.applied.length
    expect(appliedCount).toBe(1)
    expect(first.alreadyApplied.length + second.alreadyApplied.length).toBe(1)
  })

  it('releases the advisory lock even when a migration throws', async () => {
    // A lock left held wedges every future deploy, and the failure looks like
    // "Postgres not ready" — a boot hang with a misleading message.
    const boom: Migration[] = [{ id: '0001-boom', run: async () => { throw new Error('nope') } }]
    await expect(runMigrations(pool!, boom, { log: silent })).rejects.toThrow()

    // From a SEPARATE connection, deliberately. Advisory locks are session
    // level and re-entrant, so asking the same pooled connection whether the
    // lock is free answers yes even while it still holds it.
    const observer = new pg.Client({ connectionString: URL })
    await observer.connect()
    try {
      const { rows } = await observer.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [MIGRATION_ADVISORY_LOCK_KEY],
      )
      expect(rows[0].acquired).toBe(true)
      await observer.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY])
    } finally {
      await observer.end().catch(() => {})
    }

    const ok: Migration[] = [{ id: '0001-ok', run: async () => {} }]
    await expect(runMigrations(pool!, ok, { log: silent })).resolves.toMatchObject({ applied: ['0001-ok'] })
  })

  it('reports ledger rows this build does not know about', async () => {
    // An older server booting against a newer database — normal for seconds
    // during a rolling deploy, a real signal if it persists or follows a rollback.
    await runMigrations(pool!, [{ id: '0001-a', run: async () => {} }, { id: '0002-b', run: async () => {} }], { log: silent })

    const older = await runMigrations(pool!, [{ id: '0001-a', run: async () => {} }], { log: silent })

    expect(older.unknown).toEqual(['0002-b'])
  })

  it('refuses a duplicate id instead of silently running one of them', async () => {
    const migrations: Migration[] = [
      { id: '0001-a', run: async () => {} },
      { id: '0001-a', run: async () => {} },
    ]
    await expect(runMigrations(pool!, migrations, { log: silent })).rejects.toThrow('duplicate migration id: 0001-a')
  })

  it('runs a non-transactional migration and records it', async () => {
    // CREATE INDEX CONCURRENTLY cannot run inside a transaction block — the
    // baseline needs this, and a runner that wraps everything in BEGIN would
    // fail on it at boot.
    const migrations: Migration[] = [{
      id: '0001-concurrent',
      transactional: false,
      run: async (c) => {
        await c.query('CREATE TABLE widget (id INT)')
        await c.query('CREATE INDEX CONCURRENTLY widget_id_idx ON widget (id)')
      },
    }]

    const outcome = await runMigrations(pool!, migrations, { log: silent })
    expect(outcome.applied).toEqual(['0001-concurrent'])
  })

  it('does not deadlock against a holder running CREATE INDEX CONCURRENTLY under the key', async () => {
    // ci:local, 2026-10-14: `deadlock detected` between a session blocked in
    // pg_advisory_lock and the key's holder running CIC, which waits for every
    // older transaction — including the waiter's. initSchema runs CIC under
    // the key, so this is two replicas booting together.
    const waiterName = `migration-cic-waiter-${process.pid}`
    const holder = new pg.Client({ connectionString: URL, options: `-c search_path=${SCHEMA}` })
    const waiterPool = guardIdleClientErrors(new pg.Pool({
      connectionString: URL,
      max: 1,
      application_name: waiterName,
      options: `-c search_path=${SCHEMA}`,
    }), 'migrations:cic-waiter')
    await holder.connect()
    let holding = false
    try {
      // Polled, not pg_advisory_lock: other suites run real migrations (and
      // their CIC) under this database-wide key in parallel, and a blocking
      // acquire here would close the very cycle this test is about.
      for (;;) {
        const { rows } = await holder.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock($1) AS acquired', [MIGRATION_ADVISORY_LOCK_KEY])
        if (rows[0].acquired) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      holding = true
      await holder.query('CREATE TABLE widget (id INT)')
      // A hang must fail the test by name, not by the vitest timeout.
      await holder.query(`SET statement_timeout = '15s'`)

      let ran = false
      // Settled into a value at once: a deadlock reported to the waiter must
      // fail the assertion below, not surface as an unhandled rejection.
      const settled = withMigrationLock(waiterPool, async () => { ran = true })
        .then(() => 'acquired', (error: unknown) => error)
      // The waiter has asked for the key at least once — the precondition of
      // the cycle, without assuming HOW it waits.
      const deadline = Date.now() + 10_000
      for (;;) {
        const { rows } = await holder.query(
          `SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND query ILIKE '%advisory_lock%'`,
          [waiterName],
        )
        if (rows.length > 0) break
        if (Date.now() > deadline) throw new Error('withMigrationLock never asked for the key')
        await new Promise((resolve) => setTimeout(resolve, 20))
      }

      await holder.query('CREATE INDEX CONCURRENTLY widget_id_idx ON widget (id)')
      expect(ran).toBe(false)

      await holder.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY])
      holding = false
      expect(await settled).toBe('acquired')
      expect(ran).toBe(true)
    } finally {
      if (holding) await holder.query('SELECT pg_advisory_unlock_all()').catch(() => {})
      await holder.end().catch(() => {})
      await waiterPool.end().catch(() => {})
    }
  }, 30_000)
})
