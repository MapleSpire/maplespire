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
 * The durability witness answers, for each object
 * of a carried delete, every connection of THE ASKED VERSION touching it, at
 * either end. The client holds the delete when one of them is someone else's
 * (Paul's Z → X in V2), and re-applying the row deletes all of them.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { durabilityWitnessForRequest, durabilityWitnessPayload, roIncidentConnections } from './queries.js'
import { ensureReadModelSchema } from './schema.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const suite = CONNECTION ? describe : describe.skip
const V2 = { landscapeId: 'rc12', versionId: 'v2' }
const V1 = { landscapeId: 'rc12', versionId: 'v1' }

suite('the connections that lead to an object (durability witness, incidentOf)', () => {
  let db: IsolatedSchemaDb

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'rc12_incident')
    await ensureReadModelSchema(db.pool)
    // The freshness the witness reads first (as `projectorWatermark.races.test.ts`).
    await db.pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query(`CREATE TABLE scopes (kind TEXT, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    const insert = async (key: typeof V2, id: string, fromId: string, toId: string, label = '') => db.pool.query(
      `INSERT INTO ro_connections (landscape_id, version_id, id, from_id, to_id, label, data) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [key.landscapeId, key.versionId, id, fromId, toId, label, JSON.stringify({ id, fromId, toId, label, type: 'solid' })])
    await insert(V2, 'paul', 'z', 'x', 'calls')
    await insert(V2, 'yx', 'y', 'x')
    await insert(V2, 'xw', 'x', 'w')
    await insert(V2, 'self', 'x', 'x')
    await insert(V2, 'zy', 'z', 'y')
    // Another version of the same landscape: never in V2's answer.
    await insert(V1, 'v1-only', 'q', 'x')
  })

  afterAll(async () => { await db?.teardown() })

  it('every connection with the object at either end, a self loop once, nothing else, this version only', async () => {
    const incident = await roIncidentConnections(db.pool, V2, ['x', 'lonely'])
    expect(Object.keys(incident).sort()).toEqual(['lonely', 'x'])
    expect(incident.lonely, 'an object with no connection is answered, empty: KNOWN to have none').toEqual([])
    const x = incident.x as Array<Record<string, unknown>>
    expect(x.map((c) => c.id).sort()).toEqual(['paul', 'self', 'xw', 'yx'])
    expect(x.find((c) => c.id === 'paul')).toMatchObject({ id: 'paul', fromId: 'z', toId: 'x', label: 'calls' })
  })

  it('an id not asked is not answered; nothing asked, nothing read', async () => {
    expect(await roIncidentConnections(db.pool, V2, [])).toEqual({})
    const incident = await roIncidentConnections(db.pool, V2, ['y'])
    expect(Object.keys(incident)).toEqual(['y'])
    expect((incident.y as Array<{ id: string }>).map((c) => c.id).sort()).toEqual(['yx', 'zy'])
  })

  it('an id such as __proto__ is a plain key, never the prototype', async () => {
    const incident = await roIncidentConnections(db.pool, V2, ['__proto__'])
    expect(Object.hasOwn(incident, '__proto__')).toBe(true)
    expect(incident['__proto__']).toEqual([])
  })

  it('the witness payload carries it, keyed by the asked ids', async () => {
    const payload = await durabilityWitnessPayload(db.pool, V2, [], [], [], ['x'])
    expect((payload.incident.x as Array<{ id: string }>).map((c) => c.id).sort()).toEqual(['paul', 'self', 'xw', 'yx'])
    const none = await durabilityWitnessPayload(db.pool, V2, [], [])
    expect(none.incident).toEqual({})
  })

  it('the route\'s request: `incidentOf` from the body reaches the answer, bounded like every id list', async () => {
    const answered = await durabilityWitnessForRequest(db.pool, V2, { incidentOf: ['x', 42, null] })
    expect(Object.keys(answered.incident)).toEqual(['x'])
    expect((answered.incident.x as Array<{ id: string }>).map((c) => c.id).sort()).toEqual(['paul', 'self', 'xw', 'yx'])
    const many = await durabilityWitnessForRequest(db.pool, V2, { incidentOf: Array.from({ length: 600 }, (_, i) => `o${i}`) })
    expect(Object.keys(many.incident)).toHaveLength(500)
    expect((await durabilityWitnessForRequest(db.pool, V2, null)).incident).toEqual({})
    expect((await durabilityWitnessForRequest(db.pool, V2, { incidentOf: 'x' })).incident).toEqual({})
  })
})
