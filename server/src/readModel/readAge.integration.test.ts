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

/** The age of a single-entity answer, on a real PostgreSQL. */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { beginReadModelProjection, completeReadModelProjection } from './health.js'
import { modelEntityBody, type ReadAge } from './readAge.js'
import { ensureReadModelSchema } from './schema.js'
import type { Queryable } from './types.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const suite = CONNECTION ? describe : describe.skip
const V1 = { landscapeId: 'rc27a', versionId: 'v1' }
const V2 = { landscapeId: 'rc27a', versionId: 'v2' }
/** Same version id, another landscape. */
const OTHER = { landscapeId: 'rc27a-other', versionId: 'v1' }

suite('the age of a single-entity answer', () => {
  let db: IsolatedSchemaDb

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'rc27a_read_age')
    await ensureReadModelSchema(db.pool)
  })
  afterAll(async () => { await db?.teardown() })
  beforeEach(async () => {
    await db.pool.query('TRUNCATE ro_objects, ro_connections, read_model_projection_state')
  })

  const put = (on: Queryable, kind: 'object' | 'connection', key: typeof V1, id: string, text: string) => (kind === 'object'
    ? on.query(
      `INSERT INTO ro_objects (landscape_id, version_id, id, name, type, data) VALUES ($1, $2, $3, $4, 'app', $5)
       ON CONFLICT (landscape_id, version_id, id) DO UPDATE SET name = EXCLUDED.name, data = EXCLUDED.data`,
      [key.landscapeId, key.versionId, id, text, JSON.stringify({ id, text })])
    : on.query(
      `INSERT INTO ro_connections (landscape_id, version_id, id, from_id, to_id, label, data) VALUES ($1, $2, $3, 'a', 'b', $4, $5)
       ON CONFLICT (landscape_id, version_id, id) DO UPDATE SET label = EXCLUDED.label, data = EXCLUDED.data`,
      [key.landscapeId, key.versionId, id, text, JSON.stringify({ id, text })]))

  /** A projection as production commits it: rows and generation together. */
  async function project(kind: 'object' | 'connection', key: typeof V1, id: string, text: string, beforeCommit?: () => Promise<void>) {
    const token = await beginReadModelProjection(db.pool, key, null, 'cold_build')
    const client = await db.pool.connect()
    try {
      await client.query('BEGIN')
      await put(client, kind, key, id, text)
      await completeReadModelProjection(client, key, token)
      await beforeCommit?.()
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }

  const read = async (kind: 'object' | 'connection', key: typeof V1, id: string) => {
    const body = await modelEntityBody(db.pool, key, kind, id, '1')
    return body && { text: (body[kind] as { text: string }).text, age: body.age as ReadAge }
  }

  describe.each(['object', 'connection'] as const)('%s', (kind) => {
    it('a projection between two reads: the second has the new row AND a higher generation; uncommitted, neither', async () => {
      await project(kind, V1, 'x', 'first')
      const first = await read(kind, V1, 'x')
      expect(first).toMatchObject({ text: 'first', age: { v: 1, ...V1, era: expect.stringMatching(/^\d+:\d+:\d+$/) } })
      expect(first!.age.generation).toBeGreaterThan(0)
      await project(kind, V1, 'x', 'second', async () => {
        expect(await read(kind, V1, 'x'), 'not committed: the first answer, whole').toEqual(first)
      })
      const second = await read(kind, V1, 'x')
      expect(second!.text).toBe('second')
      expect(second!.age.generation).toBeGreaterThan(first!.age.generation!)
      expect(second!.age.era).toBe(first!.age.era)
    })

    it('no state row, or a workspace never projected: the row, and nothing proven', async () => {
      await put(db.pool, kind, V1, 'x', 'row')
      expect((await read(kind, V1, 'x'))).toEqual({ text: 'row', age: { v: 1, ...V1 } })
      await beginReadModelProjection(db.pool, V1, null, 'cold_build')
      expect((await read(kind, V1, 'x')), 'begun, not completed').toEqual({ text: 'row', age: { v: 1, ...V1 } })
    })

    it('another version\'s generation is never answered, nor its row', async () => {
      await project(kind, V1, 'x', 'v1')
      await project(kind, V2, 'x', 'v2')
      await project(kind, V2, 'x', 'v2 again')
      await project(kind, V2, 'only-v2', 'v2')
      const [one, two] = [await read(kind, V1, 'x'), await read(kind, V2, 'x')]
      expect(one).toMatchObject({ text: 'v1', age: V1 })
      expect(two).toMatchObject({ text: 'v2 again', age: V2 })
      expect(two!.age.generation).toBeGreaterThan(one!.age.generation!)
      expect(await read(kind, V1, 'only-v2')).toBeUndefined()
    })

    it('another landscape\'s generation is never answered, nor its row', async () => {
      await put(db.pool, kind, V1, 'x', 'mine')
      await project(kind, OTHER, 'only-other', 'other')
      expect(await read(kind, V1, 'x'), 'V1 has no state row').toEqual({ text: 'mine', age: { v: 1, ...V1 } })
      expect(await read(kind, V1, 'only-other')).toBeUndefined()
    })

    it('without age=1: the row alone', async () => {
      await project(kind, V1, 'x', 'row')
      expect(await modelEntityBody(db.pool, V1, kind, 'x', undefined)).toEqual({ [kind]: { id: 'x', text: 'row' } })
    })
  })

  it('the era is this database, this state table and this PostgreSQL start', async () => {
    await project('object', V1, 'x', 'row')
    const { rows } = await db.pool.query<{ database: number; state: number; started: Date }>(
      `SELECT (SELECT oid FROM pg_database WHERE datname = current_database())::int AS database,
              'read_model_projection_state'::regclass::oid::int AS state,
              pg_postmaster_start_time() AS started`)
    const [database, state, started] = (await read('object', V1, 'x'))!.age.era!.split(':').map(Number)
    expect({ database, state, started: Math.floor(started / 1000) })
      .toEqual({ database: rows[0].database, state: rows[0].state, started: rows[0].started.getTime() })
  })

  it('the state table recreated (a restore): another era, so the generations are not compared', async () => {
    await project('object', V1, 'x', 'row')
    const before = await read('object', V1, 'x')
    await db.pool.query('ALTER TABLE read_model_projection_state RENAME TO read_model_projection_state_old')
    await db.pool.query('CREATE TABLE read_model_projection_state (LIKE read_model_projection_state_old INCLUDING ALL)')
    await db.pool.query('INSERT INTO read_model_projection_state SELECT * FROM read_model_projection_state_old')
    try {
      const after = await read('object', V1, 'x')
      expect(after!.age.generation).toBe(before!.age.generation)
      expect(after!.age.era).not.toBe(before!.age.era)
    } finally {
      await db.pool.query('DROP TABLE read_model_projection_state')
      await db.pool.query('ALTER TABLE read_model_projection_state_old RENAME TO read_model_projection_state')
    }
  })
})
