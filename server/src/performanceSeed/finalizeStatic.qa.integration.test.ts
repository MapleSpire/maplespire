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
 * what `finalizePerformanceStatic` marks. A
 * document the caller names takes the caller's kind, a listed one the caller
 * does not name is kept, and the workspace stays a performance fixture (marked
 * `promoted`, the demotion would accept it). The seed has nothing to read here,
 * so the finalize throws after its mark: the mark is what is looked at.
 * Skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'

import { PostgresStorageAdapter } from '../automergeStorage.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { ensureReadModelSchema } from '../readModel/schema.js'
import { markStaticReadModelWorkspace } from '../readModel/staticWorkspace.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { finalizePerformanceStatic } from './finalizeStatic.js'

const CONNECTION = process.env.TEST_DATABASE_URL

describe.skipIf(!CONNECTION)('finalizePerformanceStatic: the mark (QA)', () => {
  let database: IsolatedSchemaDb
  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'finalizeStaticQa:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'finalize_static_qa')
    await ensureReadModelSchema(database.pool)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (document_id TEXT PRIMARY KEY,
      landscape_id TEXT NOT NULL, version_id TEXT NOT NULL, registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (landscape_id TEXT NOT NULL, id TEXT NOT NULL,
      root_url TEXT NOT NULL, kind TEXT, status TEXT, base_manifest JSONB, PRIMARY KEY (landscape_id, id))`)
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  it('the caller\'s kind wins, the rest of the list is kept, the source stays the performance seed\'s', async () => {
    const { pool } = database
    const key = { landscapeId: 'L', versionId: 'V' }
    await markStaticReadModelWorkspace(pool, key, 'performance-seed-editable', [
      { documentId: 'renamed', kind: 'object-base' }, { documentId: 'kept', kind: 'connection-base' },
    ])
    await expect(finalizePerformanceStatic(pool, new PostgresStorageAdapter({ db: pool }), key, [
      { documentId: 'renamed', kind: 'object-overlay' },
    ])).rejects.toThrow('the static baseline was not seeded')
    const { rows } = await pool.query(
      `SELECT document_id, kind FROM read_model_static_documents WHERE landscape_id = 'L' AND version_id = 'V' ORDER BY document_id`)
    expect(rows).toEqual([
      { document_id: 'kept', kind: 'connection-base' }, { document_id: 'renamed', kind: 'object-overlay' },
    ])
    expect((await pool.query(`SELECT source FROM read_model_static_workspaces`)).rows).toEqual([{ source: 'performance-seed-editable' }])
  })
})
