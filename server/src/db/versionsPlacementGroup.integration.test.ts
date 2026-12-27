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
 * Migration `0011-versions-placement-group`, driven through the
 * real runner and the real list entry, in an isolated schema.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { runMigrations } from './migrations.js'
import { schemaMigrations } from './schemaMigrations.js'
import {
  PlacementGroupMigrationBlockedError, addVersionsPlacementGroup,
} from './versionsPlacementGroup.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const suite = CONNECTION ? describe : describe.skip
const ID = '0011-versions-placement-group'

suite('versions.placement_group_version_id (migration 0011)', () => {
  let db: IsolatedSchemaDb

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'versions_placement_group')
  })
  afterAll(async () => {
    await db?.teardown()
  })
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
  const migrate = () => runMigrations(db.pool, [entry()], { log: () => {} })
  /** The statement every shipped binary uses: it does not name the column. */
  const insert = (id: string, kind: 'version' | 'draft', parent: string | null, landscape = 'l1') => db.pool.query(
    `INSERT INTO versions (id, landscape_id, label, root_url, parent_version_id, kind)
     VALUES ($1, $2, $1, 'automerge:' || $1, $3, $4)`, [id, landscape, parent, kind])
  const groups = async () => Object.fromEntries((await db.pool.query<{ id: string; g: string | null }>(
    'SELECT id, placement_group_version_id AS g FROM versions ORDER BY id')).rows.map((row) => [row.id, row.g]))
  const inTransaction = async <T>(work: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
    const client = await db.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  it('is listed once, after 0010, repeatable and transactional', () => {
    const migrations = schemaMigrations(db.pool)
    const index = migrations.findIndex((migration) => migration.id === ID)
    expect(migrations[index - 1]!.id).toBe('0010-versions-root-url-unique')
    expect(migrations[index]!.repeatable).toBe(true)
    expect(migrations[index]!.transactional).not.toBe(false)
  })

  it('fills the drafts that already exist: parent, draft of a draft, deleted parent, cycle', async () => {
    await insert('main', 'version', null)
    await insert('branch', 'version', 'main')
    await insert('d1', 'draft', 'main')
    await insert('d2', 'draft', 'd1')
    await insert('d3', 'draft', 'd2')
    await insert('of-branch', 'draft', 'branch')
    await insert('orphan', 'draft', 'gone')
    await insert('of-orphan', 'draft', 'orphan')
    await insert('no-parent', 'draft', null)
    await insert('loop-a', 'draft', 'loop-b')
    await insert('loop-b', 'draft', 'loop-a')
    await insert('foreign', 'draft', 'main', 'l2')
    await migrate()
    expect(await groups()).toEqual({
      main: null, branch: null,
      d1: 'main', d2: 'main', d3: 'main', 'of-branch': 'branch',
      orphan: 'orphan', 'of-orphan': 'orphan', 'no-parent': 'no-parent',
      'loop-a': 'loop-a', 'loop-b': 'loop-b', foreign: 'foreign',
    })
  })

  it('names in the log the drafts whose parent cannot be followed', async () => {
    await insert('main', 'version', null)
    await insert('d1', 'draft', 'main')
    await insert('orphan', 'draft', 'gone')
    const lines: string[] = []
    expect(await inTransaction((client) => addVersionsPlacementGroup(client, { partitionCount: 1, log: (line) => lines.push(line) })))
      .toBe('added')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('l1/orphan')
    expect(lines[0]).not.toContain('d1')
  })

  it('fills a draft written by a binary that does not know the column, and keeps the group for ever', async () => {
    await migrate()
    await insert('main', 'version', null)
    await insert('d1', 'draft', 'main')
    await insert('d2', 'draft', 'd1')
    await insert('orphan', 'draft', 'gone')
    const expected = { main: null, d1: 'main', d2: 'main', orphan: 'orphan' }
    expect(await groups()).toEqual(expected)
    // The parent is deleted, the middle draft merged: nobody moves.
    await db.pool.query("UPDATE versions SET status = 'merged' WHERE id = 'd1'")
    await db.pool.query("DELETE FROM versions WHERE id = 'main'")
    await migrate()
    expect(await groups()).toEqual({ d1: 'main', d2: 'main', orphan: 'orphan' })
  })

  it('the trigger does not follow a parent of another landscape', async () => {
    await migrate()
    await insert('main', 'version', null)
    await insert('foreign', 'draft', 'main', 'l2')
    expect(await groups()).toEqual({ main: null, foreign: 'foreign' })
  })

  it('repairs a disabled trigger, and a draft without a group under a live one', async () => {
    await migrate()
    await insert('main', 'version', null)
    await insert('d', 'draft', 'main')
    await db.pool.query("UPDATE versions SET placement_group_version_id = NULL WHERE id = 'd'")
    await migrate()
    expect(await groups()).toEqual({ main: null, d: 'main' })
    await db.pool.query('ALTER TABLE versions DISABLE TRIGGER trg_versions_placement_group')
    await migrate()
    await insert('e', 'draft', 'main')
    expect(await groups()).toEqual({ main: null, d: 'main', e: 'main' })
  })

  it('works when the writer has another search_path, and keeps a value that is already given', async () => {
    await migrate()
    await insert('main', 'version', null)
    const schema = (await db.pool.query<{ s: string }>('SELECT current_schema() AS s')).rows[0]!.s
    await inTransaction(async (client) => {
      await client.query("SET LOCAL search_path = ''")
      await client.query(`INSERT INTO "${schema}".versions (id, landscape_id, label, root_url, parent_version_id, kind)
        VALUES ('d1', 'l1', 'd1', 'automerge:d1', 'main', 'draft')`)
      await client.query(`INSERT INTO "${schema}".versions
          (id, landscape_id, label, root_url, parent_version_id, kind, placement_group_version_id)
        VALUES ('restored', 'l1', 'restored', 'automerge:restored', 'gone', 'draft', 'gone')`)
    })
    expect(await groups()).toEqual({ main: null, d1: 'main', restored: 'gone' })
  })

  it('drafts written while it waits for its lock all get their group', async () => {
    await insert('main', 'version', null)
    await insert('d0', 'draft', 'main')
    const holder = await db.pool.connect()
    const work: Promise<unknown>[] = []
    try {
      await holder.query('BEGIN')
      await holder.query("UPDATE versions SET label = 'x' WHERE id = 'main'")
      // Seen in `pg_locks`, not supposed after a pause: 0011 waits, then the
      // three inserts behind it (the pool has five sessions).
      const waiting = async () => (await holder.query<{ mode: string }>(`SELECT mode FROM pg_locks
        WHERE NOT granted AND relation = 'versions'::regclass ORDER BY mode`)).rows.map(({ mode }) => mode)
      work.push(migrate())
      await vi.waitFor(async () => expect(await waiting()).toEqual(['AccessExclusiveLock']), { timeout: 5_000, interval: 5 })
      work.push(...['main', 'd0', 'main'].map((parent, index) => insert(`c${index}`, 'draft', parent)))
      await vi.waitFor(async () => expect(await waiting()).toEqual(['AccessExclusiveLock', ...Array(3).fill('RowExclusiveLock')]),
        { timeout: 5_000, interval: 5 })
      await holder.query('COMMIT')
    } finally {
      holder.release(true)
      await Promise.allSettled(work)
    }
    await Promise.all(work)
    expect(await groups()).toEqual({ main: null, d0: 'main', c0: 'main', c1: 'main', c2: 'main' })
  })

  it('cut before any of its statements, it leaves nothing', async () => {
    await insert('main', 'version', null)
    await insert('d', 'draft', 'main')
    let cuts = 0
    for (let whole = false; !whole; cuts += 1) {
      const client = await db.pool.connect()
      client.on('error', () => {})
      let statement = 0
      try {
        const { pid } = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
        await client.query('BEGIN')
        const cutting = { query: async (...args: unknown[]) => {
          if (statement++ === cuts) await db.pool.query('SELECT pg_terminate_backend($1)', [pid])
          return (client.query as (...rest: unknown[]) => unknown)(...args)
        } }
        whole = await addVersionsPlacementGroup(cutting as never, { partitionCount: 2, log: () => {} }).then(() => true, () => false)
      } finally {
        client.release(true)
      }
      const { rows } = await db.pool.query(`SELECT
        (SELECT count(*) FROM pg_attribute WHERE attrelid = 'versions'::regclass AND attname = 'placement_group_version_id' AND NOT attisdropped)::int
        + (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'versions'::regclass AND tgname = 'trg_versions_placement_group')::int AS n`)
      expect(rows[0].n, `cut before statement ${cuts}`).toBe(0)
    }
    expect(cuts, 'every statement was cut once').toBeGreaterThan(8)
  })

  it('a second run changes nothing and takes no lock a reader or a writer would wait for', async () => {
    await insert('main', 'version', null)
    await insert('d1', 'draft', 'main')
    await migrate()
    const holder = await db.pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query("UPDATE versions SET label = 'held' WHERE id = 'd1'")
      const startedAt = Date.now()
      expect(await inTransaction((client) => addVersionsPlacementGroup(client, { partitionCount: 2, log: () => {} })))
        .toBe('present')
      expect(Date.now() - startedAt).toBeLessThan(400)
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
  })

  it('repairs a lost trigger and a draft left without a group', async () => {
    await insert('main', 'version', null)
    await migrate()
    await db.pool.query('DROP TRIGGER trg_versions_placement_group ON versions')
    await insert('d1', 'draft', 'main')
    expect(await groups()).toEqual({ main: null, d1: null })
    await migrate()
    await insert('d2', 'draft', 'd1')
    expect(await groups()).toEqual({ main: null, d1: 'main', d2: 'main' })
  })

  it('under a held lock: deferred at one slot, refused by name above one, and complete afterwards', async () => {
    await insert('main', 'version', null)
    await insert('d1', 'draft', 'main')
    const holder = await db.pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query("UPDATE versions SET label = 'held' WHERE id = 'd1'")
      const lines: string[] = []
      expect(await inTransaction((client) => addVersionsPlacementGroup(client, { partitionCount: 1, log: (line) => lines.push(line) })))
        .toBe('deferred')
      expect(lines.join()).toContain('deferred')
      await expect(inTransaction((client) => addVersionsPlacementGroup(client, { partitionCount: 2, log: () => {} })))
        .rejects.toBeInstanceOf(PlacementGroupMigrationBlockedError)
      // Nothing half done: the column, the trigger and the fill commit together.
      const { rows } = await db.pool.query(
        `SELECT 1 FROM pg_attribute WHERE attrelid = 'versions'::regclass
            AND attname = 'placement_group_version_id' AND NOT attisdropped`)
      expect(rows).toEqual([])
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
    await migrate()
    expect(await groups()).toEqual({ main: null, d1: 'main' })
  })
})
