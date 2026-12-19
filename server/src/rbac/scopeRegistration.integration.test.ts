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
 * One resource, ONE scope row, however many registrations run at once. The
 * table's UNIQUE key cannot say so: it contains NULLs, which PostgreSQL holds
 * to be all different.
 */

import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ensureAuthSchema } from '../auth/schema.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureRbacSchema, upsertDomainScope, upsertLandscapeScope, upsertVersionScope } from './schema.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe.skipIf(!TEST_DATABASE_URL)('registering a scope (live Postgres)', () => {
  let db: IsolatedSchemaDb
  const ORG = 'org'

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'scope_registration')
    await ensureAuthSchema(db.pool)
    await ensureRbacSchema(db.pool)
    await db.pool.query(`INSERT INTO orgs (id, name, slug) VALUES ('org', 'Org', 'org')`)
  }, 60_000)
  beforeEach(async () => { await db.pool.query('DELETE FROM scopes') })
  afterAll(async () => { await db?.teardown() })

  const rows = async () => (await db.pool.query<{ id: string; kind: string; live: boolean }>(
    'SELECT id, kind, deleted_at IS NULL AS live FROM scopes ORDER BY kind')).rows
  const oneOfEach = [
    { id: expect.any(String), kind: 'landscape', live: true },
    { id: expect.any(String), kind: 'org', live: true },
    { id: expect.any(String), kind: 'version', live: true },
  ]
  /** Registers V in a transaction left open, and starts a second registration. */
  async function againstAnOpenOne(end: (holder: pg.PoolClient) => Promise<unknown>) {
    const holder = await db.pool.connect()
    try {
      await holder.query('BEGIN')
      const first = await upsertVersionScope(holder, ORG, 'L', 'V')
      let settled = false
      const second = upsertVersionScope(db.pool, ORG, 'L', 'V').finally(() => { settled = true })
      await sleep(200)
      expect(settled, 'VACUITY: the second one did not wait').toBe(false)
      await end(holder)
      return { first, second: await second }
    } finally { holder.release() }
  }

  it('ten at once leave one row for the organisation, the landscape and the version', async () => {
    const ids = await Promise.all(Array.from({ length: 10 }, () => upsertVersionScope(db.pool, ORG, 'L', 'V')))
    expect(new Set(ids).size).toBe(1)
    expect(await rows()).toEqual(oneOfEach)
  })

  it('waits for a registration under way, and takes its row', async () => {
    const { first, second } = await againstAnOpenOne((holder) => holder.query('COMMIT'))
    expect(second).toBe(first)
    expect(await rows()).toEqual(oneOfEach)
  })

  it('creates the row itself when the one it waited for is rolled back', async () => {
    await againstAnOpenOne((holder) => holder.query('ROLLBACK'))
    expect(await rows()).toEqual(oneOfEach)
  })

  it('brings back the row it waited for if that one ends up marked deleted', async () => {
    const { first, second } = await againstAnOpenOne(async (holder) => {
      await holder.query('UPDATE scopes SET deleted_at = now()')
      await holder.query('COMMIT')
    })
    expect(second).toBe(first)
    expect((await rows()).find(({ kind }) => kind === 'version')).toMatchObject({ live: true })
  })

  it('reuses a row with an older, random id, live or marked deleted', async () => {
    const landscape = await upsertLandscapeScope(db.pool, ORG, 'L')
    await db.pool.query(`INSERT INTO scopes (id, org_id, kind, parent_id, landscape_id, version_id) VALUES ('older', $1, 'version', $2, 'L', 'V')`, [ORG, landscape])
    for (const deleted of [false, true]) {
      if (deleted) await db.pool.query(`UPDATE scopes SET deleted_at = now() WHERE id = 'older'`)
      const ids = await Promise.all(Array.from({ length: 2 }, () => upsertVersionScope(db.pool, ORG, 'L', 'V')))
      expect(ids).toEqual(['older', 'older'])
      expect(await rows()).toEqual(oneOfEach)
    }
  })

  it('keeps apart keys that look alike', async () => {
    const ids = [
      await upsertLandscapeScope(db.pool, ORG, 'L'),
      await upsertVersionScope(db.pool, ORG, 'L', ''),
      await upsertVersionScope(db.pool, ORG, 'L', 'null'),
      await upsertVersionScope(db.pool, ORG, 'L', 'a","b'),
      await upsertDomainScope(db.pool, ORG, 'L', 'a', 'b'),
      await upsertDomainScope(db.pool, ORG, 'L', 'a,b', 'c'),
      await upsertDomainScope(db.pool, ORG, 'L', 'a', 'b,c'),
      await upsertDomainScope(db.pool, ORG, 'L,a', 'b', 'c'),
    ]
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('says so when its id is taken by another resource', async () => {
    const id = await upsertVersionScope(db.pool, ORG, 'L', 'V')
    await db.pool.query(`UPDATE scopes SET version_id = 'other' WHERE id = $1`, [id])
    await expect(upsertVersionScope(db.pool, ORG, 'L', 'V')).rejects.toThrow(/version scope of L\/V/)
  })
})
