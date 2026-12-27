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

/** The row's own id and ends win over whatever its data says. */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { roIncidentConnections } from './queries.js'
import { ensureReadModelSchema } from './schema.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const suite = CONNECTION ? describe : describe.skip
const V2 = { landscapeId: 'rc12qa', versionId: 'v2' }

suite('incident connections carry the projected ends', () => {
  let db: IsolatedSchemaDb
  beforeAll(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'rc12_incident_qa')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(
      `INSERT INTO ro_connections (landscape_id, version_id, id, from_id, to_id, label, data) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [V2.landscapeId, V2.versionId, 'paul', 'z', 'x', 'calls', JSON.stringify({ id: 'other', fromId: 'stale', toId: 'stale', label: 'calls' })])
  })
  afterAll(async () => { await db?.teardown() })

  it('id, fromId and toId come from the row, not from data', async () => {
    const incident = await roIncidentConnections(db.pool, V2, ['x'])
    expect(incident.x).toEqual([expect.objectContaining({ id: 'paul', fromId: 'z', toId: 'x', label: 'calls' })])
  })
})
