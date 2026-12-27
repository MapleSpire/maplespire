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
 * When the server may say that a browser's history mark is not its own.
 * A wrong "no" would tell a user their offline copy is out of date for nothing,
 * so the first half is what must NOT say it: failed, retried and overlapping
 * projections, pruned events, an unprojected workspace. The second half is the
 * paths other than a restore that do start the numbers again.
 *
 * The restore itself: `../backup/restoredGenerations.integration.test.ts`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { materializePerformanceReadModel, performanceWorkspaceTransportDocuments } from '../performanceSeed/readModel.js'
import { TEST_PERFORMANCE_SEED_SCALE } from '../performanceSeed/types.js'
import { createPerformanceWorkspaceRoot } from '../performanceSeed/workspace.js'
import { appendReadModelChange, readHistoryMark, roReadModelChanges } from './changeFeed.js'
import {
  advanceReadModelGenerationWithinTransaction,
  beginReadModelProjection,
  completeReadModelProjection,
  failReadModelProjection,
} from './health.js'
import { roObjectCachePage } from './objectExplorer.js'
import { dropReadModelSchema, ensureReadModelSchema } from './schema.js'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

const CONNECTION = process.env.TEST_DATABASE_URL

describe.skipIf(!CONNECTION)('the history mark', () => {
  let db: IsolatedSchemaDb
  let key: WorkspaceKey
  let run = 0

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'rc40_history_mark')
    await ensureReadModelSchema(db.pool)
  }, 120_000)
  afterAll(async () => { await db?.teardown() })
  beforeEach(() => {
    run += 1
    key = { landscapeId: 'ls-rc40', versionId: `v${run}` }
  })

  /** Rows, event and generation in one transaction, as the projectors commit. */
  async function project(fail = false): Promise<number> {
    const token = await beginReadModelProjection(db.pool, key, null, 'object_shard')
    const client = await db.pool.connect()
    try {
      await client.query('BEGIN')
      await appendReadModelChange(client as Queryable, key, token, {
        kind: 'objects', upsertIds: [`o${token.generation}`], deleteIds: [],
      })
      await completeReadModelProjection(client as Queryable, key, token)
      if (fail) throw new Error('crash before commit')
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      if (!fail) throw error
      await failReadModelProjection(db.pool, key, token, error)
    } finally { client.release() }
    return token.generation
  }

  const ask = (mark: string | null, afterGeneration = mark ? Number(mark.split(':')[0]) : 0) =>
    roReadModelChanges(db.pool, key, { afterGeneration, mark })

  describe('is never denied on a healthy server', () => {
    it('through failed, retried, overlapping and derived projections', async () => {
      const marks: string[] = []
      const remember = async (generation: number) => {
        const mark = await readHistoryMark(db.pool, key, generation)
        expect(mark).toMatch(new RegExp(`^${generation}:\\d{16}$`))
        marks.push(mark!)
      }
      await remember(await project())
      await remember(await project())
      const failed = await project(true)
      expect(await readHistoryMark(db.pool, key, failed)).toBeNull()
      const retried = await project()
      expect(retried).toBe(failed + 1)
      await remember(retried)

      // Two owners overlapping (a cell takeover): the second allocates and
      // commits first, the first commits late.
      const slow = await beginReadModelProjection(db.pool, key, null, 'cold_build')
      await remember(await project())
      await appendReadModelChange(db.pool, key, slow, { kind: 'reset', scope: 'all' })
      await completeReadModelProjection(db.pool, key, slow)
      await remember(slow.generation)

      const derived = await advanceReadModelGenerationWithinTransaction(db.pool, key, null)
      await appendReadModelChange(db.pool, key, derived, { kind: 'reset', scope: 'objects' })
      await remember(derived.generation)
      await project()

      expect(marks).toHaveLength(6)
      for (const mark of marks) expect((await ask(mark)).sameHistory).toBe(true)
    })

    it('when its event is past the retained window: unknown, and the reset of today', async () => {
      await project()
      const mark = await readHistoryMark(db.pool, key, 1)
      expect(mark).not.toBeNull()
      await db.pool.query(
        `UPDATE read_model_projection_state SET observed_generation = 10500, projected_generation = 10500
         WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
      expect(await project()).toBe(10_501)
      expect(await readHistoryMark(db.pool, key, 1)).toBeNull()
      expect(await ask(mark)).toMatchObject({ sameHistory: null, resetRequired: true })
    })

    it('when nothing is projected, no mark is given, or the mark is not one', async () => {
      expect((await ask('7:1700000000000000')).sameHistory).toBeNull()
      await project()
      expect((await ask(null, 1)).sameHistory).toBeNull()
      for (const garbage of ['', '1', ':1', '1:', '1:x', '-1:5', '1:2:3', '1e3:5']) {
        expect((await ask(garbage, 1)).sameHistory).toBeNull()
      }
    })
  })

  it('names the point each answer leaves the caller at', async () => {
    for (let index = 0; index < 4; index += 1) await project()
    const first = await roReadModelChanges(db.pool, key, { afterGeneration: 1, limit: 2 })
    expect(first).toMatchObject({ nextGeneration: 3, hasMore: true })
    expect(first.mark).toBe(await readHistoryMark(db.pool, key, 3))
    // Caught up: an empty page still names the caller's own point.
    const idle = await roReadModelChanges(db.pool, key, { afterGeneration: 4 })
    expect(idle).toMatchObject({ events: [], nextGeneration: 4 })
    expect(idle.mark).toBe(await readHistoryMark(db.pool, key, 4))
    // Asked past the end, it names the end: how far the rows just read can go.
    const end = await roReadModelChanges(db.pool, key, { afterGeneration: Number.MAX_SAFE_INTEGER, mark: first.mark })
    expect(end).toMatchObject({ projectionGeneration: 4, events: [], resetRequired: false, sameHistory: true })
    expect(end.mark).toBe(await readHistoryMark(db.pool, key, 4))
    // The complete download reads the same mark, on its first page only.
    const page = await roObjectCachePage(db.pool, key, { limit: 1 })
    expect(page).toMatchObject({ projectionGeneration: 4, mark: idle.mark })
  })

  it('a rebuilt schema starts another history, and only once it has projected', async () => {
    for (let index = 0; index < 3; index += 1) await project()
    const mark = (await readHistoryMark(db.pool, key, 2))!
    expect((await ask(mark)).sameHistory).toBe(true)
    await dropReadModelSchema(db.pool)
    await ensureReadModelSchema(db.pool)
    expect((await ask(mark)).sameHistory).toBeNull()
    await project()
    expect((await ask(mark)).sameHistory).toBe(false)
    await project()
    await project()
    // Overtaken: the same number, another change.
    expect((await ask(mark)).sameHistory).toBe(false)
  }, 120_000)

  it('seed:performance starts another history over events it leaves behind', async () => {
    await db.pool.query('CREATE TABLE IF NOT EXISTS versions (landscape_id TEXT, id TEXT, root_url TEXT, status TEXT DEFAULT \'active\', base_manifest JSONB, PRIMARY KEY (landscape_id, id))')
    await db.pool.query('CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq')
    await db.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    const plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE,
      tags: Array.from({ length: 8 }, (_, index) => ({
        tagId: `tag-${index}`, value: `Tag ${index}`, color: '#336699',
        groupId: 'group', groupName: 'Test', catalogRevision: 1,
      })),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 11,
    })
    const storage = new PostgresStorageAdapter({ db: db.pool, trackStaticReadModel: true })
    const seeded = await createPerformanceWorkspaceRoot(storage, plan, { modelShardSize: 200, registryShardSize: 4 })
    await db.pool.query('INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)',
      [key.landscapeId, key.versionId, seeded.rootUrl])
    const seed = () => materializePerformanceReadModel({
      db: db.pool, key, orgId: 'org-rc40', plan,
      diagramDocumentUrls: seeded.diagramDocumentUrls,
      staticDocumentUrls: performanceWorkspaceTransportDocuments(seeded),
    })
    await seed()
    expect(await project()).toBe(2)
    await project()
    const mark = (await readHistoryMark(db.pool, key, 3))!
    expect((await ask(mark)).sameHistory).toBe(true)

    await seed()
    // The old event 3 is still stored; the counter says it is not served.
    expect(await readHistoryMark(db.pool, key, 3)).toBe(mark)
    expect(await ask(mark)).toMatchObject({ projectionGeneration: 1, sameHistory: false })
    await project()
    await project()
    // Overtaken through ON CONFLICT: the number is the same, the date is not.
    expect((await ask(mark)).sameHistory).toBe(false)
  }, 240_000)
})
