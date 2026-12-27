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

import { describe, expect, it } from 'vitest'
import { createIsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'

const connection = process.env.TEST_DATABASE_URL
const TABLE = 'read_model_incomplete_documents'

describe.skipIf(!connection)('the incomplete-document table', () => {
  it('is created by the read-model schema, on a new database and on a filled one, and replays without effect', async () => {
    const db = await createIsolatedSchemaDb(connection!, 'incomplete_schema')
    try {
      const shape = async () => (await db.pool.query(
        `SELECT 'column' AS what, column_name AS name, data_type || ' ' || is_nullable AS detail
           FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1
         UNION ALL SELECT 'index', indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1
         UNION ALL SELECT 'constraint', conname, pg_get_constraintdef(oid) FROM pg_constraint
           WHERE conrelid = to_regclass($1)
         ORDER BY 1, 2`, [TABLE])).rows
      const open = (documentId: string) => db.pool.query(
        `INSERT INTO ${TABLE} (landscape_id, version_id, document_id, role, state, missing) VALUES ('l', 'v', $1, 'shard', 'blocking', '{m1}')`, [documentId])

      await ensureReadModelSchema(db.pool)
      const created = await shape()
      expect(created.some((row) => row.name === 'idx_read_model_incomplete_documents_open')).toBe(true)

      await open('doc')
      await db.pool.query(`INSERT INTO ro_groups (landscape_id, version_id, id, name, data) VALUES ('l', 'v', 'g', 'kept', '{}')`)
      const before = (await db.pool.query(`SELECT * FROM ${TABLE}`)).rows
      await ensureReadModelSchema(db.pool)
      expect(await shape()).toEqual(created)
      expect((await db.pool.query(`SELECT * FROM ${TABLE}`)).rows).toEqual(before)

      // A database of the version before: filled, without the table.
      await db.pool.query(`DROP TABLE ${TABLE}`)
      await ensureReadModelSchema(db.pool)
      expect(await shape()).toEqual(created)
      expect((await db.pool.query('SELECT name FROM ro_groups')).rows).toEqual([{ name: 'kept' }])
    } finally { await db.teardown() }
  }, 60_000)

  it('holds one open incident per document, any number of resolved ones, and no half acceptance', async () => {
    const db = await createIsolatedSchemaDb(connection!, 'incomplete_rows')
    try {
      await ensureReadModelSchema(db.pool)
      const open = () => db.pool.query(
        `INSERT INTO ${TABLE} (landscape_id, version_id, document_id, role, state) VALUES ('l', 'v', 'doc', 'shard', 'blocking')`)
      await open()
      await expect(open()).rejects.toMatchObject({ code: '23505' })
      await db.pool.query(`UPDATE ${TABLE} SET resolved_at = now()`)
      await open()
      await db.pool.query(`UPDATE ${TABLE} SET resolved_at = now() WHERE resolved_at IS NULL`)
      await open()
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM ${TABLE}`)).rows[0].n).toBe(3)
      await expect(db.pool.query(`UPDATE ${TABLE} SET accepted_at = now() WHERE resolved_at IS NULL`)).rejects.toMatchObject({ code: '23514' })
    } finally { await db.teardown() }
  }, 60_000)
})
