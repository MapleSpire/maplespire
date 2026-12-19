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
 * migration `0010-versions-root-url-unique`, driven through the REAL
 * runner and the REAL migration list entry (not the function alone: a
 * migration that exists but is not listed is the wire this file pins), in an
 * isolated schema so a twin planted here cannot reach any other suite.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { runMigrations } from './migrations.js'
import { schemaMigrations } from './schemaMigrations.js'
import {
  SharedRootUrlError, VERSIONS_ROOT_URL_UNIQUE, addVersionsRootUrlUnique, isSharedRootUrlRefusal,
} from './versionsRootUrlUnique.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const suite = CONNECTION ? describe : describe.skip
const ID = '0010-versions-root-url-unique'

suite('versions.root_url UNIQUE (migration 0010)', () => {
  let db: IsolatedSchemaDb

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'versions_root_url_unique')
  })
  afterAll(async () => {
    await db?.teardown()
  })

  // The columns of `versions` in db.ts that the check and the constraint read;
  // `landscapes` is omitted because nothing here depends on its FK.
  beforeEach(async () => {
    await db.pool.query('DROP TABLE IF EXISTS versions')
    await db.pool.query('DROP TABLE IF EXISTS schema_migrations')
    await db.pool.query(`
      CREATE TABLE versions (
        id                TEXT PRIMARY KEY,
        landscape_id      TEXT NOT NULL,
        label             TEXT NOT NULL,
        root_url          TEXT NOT NULL,
        parent_version_id TEXT,
        kind              TEXT NOT NULL DEFAULT 'version',
        status            TEXT NOT NULL DEFAULT 'active',
        base_manifest     JSONB,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`)
  })

  const entry = () => {
    const found = schemaMigrations(db.pool).filter((migration) => migration.id === ID)
    expect(found).toHaveLength(1)
    return found[0]!
  }
  const insert = (id: string, landscape: string, root: string) =>
    db.pool.query('INSERT INTO versions (id, landscape_id, label, root_url) VALUES ($1, $2, $3, $4)', [id, landscape, id, root])
  const constraintPresent = async () => (await db.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM pg_constraint
      WHERE conrelid = 'versions'::regclass AND conname = $1 AND contype = 'u'`,
    [VERSIONS_ROOT_URL_UNIQUE],
  )).rows[0]!.n === '1'
  const ledger = async () => (await db.pool.query<{ id: string }>('SELECT id FROM schema_migrations ORDER BY id')).rows.map((row) => row.id)

  it('is listed after the baseline, repeatable (so a deferral is retried) and transactional', () => {
    const migrations = schemaMigrations(db.pool)
    const index = migrations.findIndex((migration) => migration.id === ID)
    expect(index).toBeGreaterThan(0)
    expect(migrations[index]!.repeatable).toBe(true)
    expect(migrations[index]!.transactional).not.toBe(false)
  })

  it('with zero twins: adds the constraint, records itself, and the database then refuses a twin', async () => {
    await insert('v1', 'l1', 'automerge:root-a')
    await insert('v2', 'l1', 'automerge:root-b')
    await insert('v3', 'l2', 'automerge:root-c')

    const first = await runMigrations(db.pool, [entry()], { log: () => {} })
    expect(first.repeated).toEqual([ID])
    expect(await constraintPresent()).toBe(true)
    expect(await ledger()).toEqual([ID])

    await expect(insert('v4', 'l3', 'automerge:root-a')).rejects.toMatchObject({ code: '23505', constraint: VERSIONS_ROOT_URL_UNIQUE })
    await expect(db.pool.query("UPDATE versions SET root_url = 'automerge:root-b' WHERE id = 'v3'"))
      .rejects.toMatchObject({ code: '23505' })

    // Every later boot: a catalogue lookup, the constraint left as it is.
    const second = await runMigrations(db.pool, [entry()], { log: () => {} })
    expect(second.repeated).toEqual([ID])
    expect(await constraintPresent()).toBe(true)
  })

  it('with a twin: fails loudly naming it, deletes nothing, adds no constraint and is not recorded', async () => {
    await insert('v1', 'personal', 'automerge:shared')
    await insert('main', 'default', 'automerge:shared')
    await insert('v2', 'l1', 'automerge:root-b')
    const before = (await db.pool.query('SELECT id, landscape_id, root_url FROM versions ORDER BY id')).rows

    const failure = await runMigrations(db.pool, [entry()], { log: () => {} }).then(() => null, (error: unknown) => error)
    // The runner wraps it (`migration <id> failed`, cause = the refusal), and
    // the boot prints both.
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe(`migration ${ID} failed`)
    const error = (failure as Error).cause as SharedRootUrlError
    expect(error).toBeInstanceOf(SharedRootUrlError)
    expect(error.findings).toEqual([{
      rootUrl: 'automerge:shared',
      workspaces: [{ landscapeId: 'default', versionId: 'main' }, { landscapeId: 'personal', versionId: 'v1' }],
    }])
    expect(error.message).toContain('automerge:shared: default/main, personal/v1')
    expect(error.message).toContain('Nothing was changed or deleted')
    // What index.ts migrateWithRetry consults to NOT retry this as an outage.
    expect(isSharedRootUrlRefusal(failure)).toBe(true)
    expect(isSharedRootUrlRefusal(new Error('connect ECONNREFUSED'))).toBe(false)

    expect((await db.pool.query('SELECT id, landscape_id, root_url FROM versions ORDER BY id')).rows).toEqual(before)
    expect(await constraintPresent()).toBe(false)
    expect(await ledger()).toEqual([])

    // The next boot, once an operator has removed the losing twin, succeeds.
    await db.pool.query("DELETE FROM versions WHERE id = 'main'")
    const retry = await runMigrations(db.pool, [entry()], { log: () => {} })
    expect(retry.repeated).toEqual([ID])
    expect(await constraintPresent()).toBe(true)
  })

  it('leaves a database that already has the constraint alone', async () => {
    await insert('v1', 'l1', 'automerge:root-a')
    const inTransaction = async () => {
      const client = await db.pool.connect()
      try {
        await client.query('BEGIN')
        const result = await addVersionsRootUrlUnique(client)
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    }
    expect(await inTransaction()).toBe('added')
    expect(await inTransaction()).toBe('present')
    expect(await constraintPresent()).toBe(true)
  })

  it('takes a unique index on root_url made by hand, under any name, as the guard and adds no second one', async () => {
    const uniqueIndexesOnRootUrl = async () => (await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
        WHERE i.indrelid = 'versions'::regclass AND i.indisunique AND a.attname = 'root_url'`,
    )).rows[0]!.n
    await insert('v1', 'l1', 'automerge:root-a')
    for (const ddl of [
      'CREATE UNIQUE INDEX hand_made_root_url ON versions (root_url)',
      `CREATE UNIQUE INDEX ${VERSIONS_ROOT_URL_UNIQUE} ON versions (root_url)`,
    ]) {
      await db.pool.query('DROP INDEX IF EXISTS hand_made_root_url')
      await db.pool.query(`DROP INDEX IF EXISTS ${VERSIONS_ROOT_URL_UNIQUE}`)
      await db.pool.query(ddl)
      const outcome = await runMigrations(db.pool, [entry()], { log: () => {} })
      expect(outcome.repeated).toEqual([ID])
      expect(await uniqueIndexesOnRootUrl()).toBe('1')
    }
    // A unique index that is PARTIAL is not the guard: the constraint is added.
    await db.pool.query(`DROP INDEX IF EXISTS ${VERSIONS_ROOT_URL_UNIQUE}`)
    await db.pool.query("CREATE UNIQUE INDEX hand_made_root_url ON versions (root_url) WHERE status = 'active'")
    await runMigrations(db.pool, [entry()], { log: () => {} })
    expect(await constraintPresent()).toBe(true)
  })

  it('defers, without failing the boot or adding anything, when a lock wait hits its bound', async () => {
    // A writer of versions holds ROW EXCLUSIVE and does not commit: the
    // migration's ACCESS EXCLUSIVE waits past its bound, rolls back to its
    // savepoint, and the runner's transaction still commits.
    await insert('v1', 'l1', 'automerge:root-a')
    const writer = await db.pool.connect()
    const logged: string[] = []
    try {
      await writer.query('BEGIN')
      await writer.query("UPDATE versions SET label = 'busy' WHERE id = 'v1'")
      const outcome = await runMigrations(db.pool, [{ ...entry(), run: async (client) => {
        expect(await addVersionsRootUrlUnique(client, (message) => logged.push(message))).toBe('deferred')
      } }], { log: () => {} })
      expect(outcome.repeated).toEqual([ID])
      await writer.query('COMMIT')
    } finally {
      writer.release()
    }
    expect(logged.join()).toMatch(/deferred to the next boot/)
    expect(await constraintPresent()).toBe(false)
    // The next boot, with nobody holding the table, adds it.
    await runMigrations(db.pool, [entry()], { log: () => {} })
    expect(await constraintPresent()).toBe(true)
  })
})
