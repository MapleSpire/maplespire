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
 * the static-plane ageing work, step 2: the static baseline table is the COMPLETE
 * baseline of a summary workspace, seeded from its frozen base documents, and
 * the row-loss risk that predates the static-plane ageing work is closed.
 *
 * THE LOSS, before this step. The static projector never opens a base
 * document (`staticDeltaProjector.ts`), so an entity of the frozen baseline
 * that an overlay head edited and then lost WITHOUT a tombstone (a key
 * removed from the head) had "no winner" and its `ro_objects` row was
 * DELETED: the base value was never looked for. The first two cases
 * reproduce it on a real born-summary workspace (the performance seed: base
 * documents in Postgres storage, the real static projector).
 *
 * THE RULE, after it:
 *  - a SEEDED workspace serves the base value from the table;
 *  - an UNSEEDED one (every workspace marked before this step, and the
 *    window between a mark and its seed) keeps the row and says so, rather
 *    than deleting a value it cannot prove is gone;
 *  - a tombstone still rules, and an entity no base document holds is still
 *    deleted (the fallback invents nothing).
 *
 * Real Automerge storage and repo, real PostgreSQL in an isolated schema;
 * skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { readMetaUrl } from '../modelMetaUrls.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE, type PerformanceTagSnapshot } from '../performanceSeed/types.js'
import type { PerformanceWorkspaceResult } from '../performanceSeed/workspace.js'
import { createSeededWorkspaceRoot } from '../testing/seededWorkspace.js'
import { materializePerformanceReadModel, performanceWorkspaceTransportDocuments } from '../performanceSeed/readModel.js'
import { ensureReadModelSchema } from './schema.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { markStaticReadModelWorkspace } from './staticWorkspace.js'
import { roConnection, roObject } from './queries.js'
import { maintainStaticBaseline, seedStaticBaseline, witnessStaticBaseline } from './staticBaselineSeed.js'
import type { WorkspaceKey } from './projector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-baseline-seed'

const tags = (): PerformanceTagSnapshot[] => Array.from({ length: 6 }, (_, index) => ({
  tagId: `tag-${index}`,
  value: `Tag ${index}`,
  color: '#336699',
  groupId: `group-${index % 2}`,
  groupName: `Group ${index % 2}`,
  catalogRevision: 1,
}))

type Json = Record<string, unknown>

describe.skipIf(!CONNECTION)('the static baseline is seeded from the base documents, and no row is lost (Postgres)', () => {
  let database: IsolatedSchemaDb
  let storage: PostgresStorageAdapter
  let plan: PerformanceSeedPlan
  let seeded: PerformanceWorkspaceResult
  let run = 0
  let key: WorkspaceKey

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'staticBaselineSeed:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_baseline_seed')
    await ensureReadModelSchema(database.pool)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT DEFAULT 'version', status TEXT DEFAULT 'active',
      base_manifest JSONB, PRIMARY KEY (landscape_id, id))`)
    await database.pool.query(`CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS scopes (
      kind TEXT NOT NULL, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    storage = new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true })
    plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE,
      tags: tags(),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 11,
    })
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    run += 1
    key = { landscapeId: 'ls-baseline-seed', versionId: `v${run}` }
    seeded = await createSeededWorkspaceRoot(storage, plan, { modelShardSize: 200, registryShardSize: 4 })
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`,
      [key.landscapeId, key.versionId, seeded.rootUrl],
    )
    await materializePerformanceReadModel({
      db: database.pool,
      key,
      orgId: ORG,
      plan,
      diagramDocumentUrls: seeded.diagramDocumentUrls,
      staticDocumentUrls: performanceWorkspaceTransportDocuments(seeded),
    })
  }, 120_000)

  const seed = (extra: Partial<Parameters<typeof seedStaticBaseline>[0]> = {}) =>
    seedStaticBaseline({ db: database.pool, storage, workspace: key, ...extra })

  const baselineCount = async (collection: 'object' | 'connection'): Promise<number> => Number((await database.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM read_model_static_baseline_entities
      WHERE landscape_id = $1 AND version_id = $2 AND collection = $3`,
    [key.landscapeId, key.versionId, collection],
  )).rows[0]?.n)
  const baselineRow = async (collection: 'object' | 'connection', id: string): Promise<Json | undefined> => (await database.pool.query<{ data: Json }>(
    `SELECT data FROM read_model_static_baseline_entities
      WHERE landscape_id = $1 AND version_id = $2 AND collection = $3 AND entity_id = $4`,
    [key.landscapeId, key.versionId, collection, id],
  )).rows[0]?.data
  const seededAt = async (): Promise<string | null> => (await database.pool.query<{ at: string | null }>(
    `SELECT seeds.seeded_at::text AS at FROM read_model_static_workspaces workspace
       JOIN read_model_static_baseline_seeds seeds ON seeds.landscape_id = workspace.landscape_id
        AND seeds.version_id = workspace.version_id AND seeds.mark = workspace.created_at
      WHERE workspace.landscape_id = $1 AND workspace.version_id = $2`,
    [key.landscapeId, key.versionId],
  )).rows[0]?.at ?? null
  const rowCount = async (table: string): Promise<number> => Number((await database.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM ${table} WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )).rows[0]?.n)
  const objectBaseIds = async (): Promise<string[]> => (await database.pool.query<{ document_id: string }>(
    `SELECT document_id FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind = 'object-base' ORDER BY document_id`,
    [key.landscapeId, key.versionId])).rows.map((row) => row.document_id)
  const allowList = async () => (await database.pool.query<{ document_id: string; kind: string; entity_id: string | null }>(
    `SELECT document_id, kind, entity_id FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 ORDER BY document_id`,
    [key.landscapeId, key.versionId])).rows.map((row) => ({ documentId: row.document_id, kind: row.kind as 'object-base', entityId: row.entity_id }))
  /** The storage adapter with one document unreadable. */
  const blindTo = (hidden: string) => new Proxy(storage, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (prop === 'load') return async (k: string[]) => (k[0] === hidden ? undefined : value.call(target, k))
      if (prop === 'loadRange') return async (k: string[]) => (k[0] === hidden ? [] : value.call(target, k))
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  /** The REAL static projector over a repo on the same storage, passes driven
   * per document the way its change listener would (`staticColdBuild.integration.test.ts`). */
  async function liveProjector() {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const projector = new StaticDeltaProjector(repo, database.pool)
    const internal = projector as unknown as {
      reloadDescriptors(): Promise<void>
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }
    await internal.reloadDescriptors()
    const find = async <T>(url: string) => {
      const handle = await repo.find<T>(url as AutomergeUrl)
      await handle.whenReady()
      return handle
    }
    const settle = async () => {
      for (let round = 0; round < 8; round += 1) {
        await repo.flush()
        const { rows } = await database.pool.query<{ document_id: string; kind: string; entity_id: string | null }>(
          `SELECT queue.document_id, document.kind, document.entity_id
             FROM read_model_static_document_queue queue
             JOIN read_model_static_documents document
               ON document.landscape_id = queue.landscape_id AND document.version_id = queue.version_id
              AND document.document_id = queue.document_id
            WHERE queue.landscape_id = $1 AND queue.version_id = $2 AND queue.revision > queue.projected_revision
            ORDER BY CASE document.kind WHEN 'model-meta' THEN 0 WHEN 'object-overlay' THEN 1
                     WHEN 'connection-overlay' THEN 2 WHEN 'registry-shard' THEN 3 ELSE 4 END, queue.document_id`,
          [key.landscapeId, key.versionId],
        )
        if (!rows.length) return
        const metaRow = await database.pool.query<{ document_id: string }>(
          `SELECT document_id FROM read_model_static_documents
            WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`,
          [key.landscapeId, key.versionId],
        )
        if (!rows.some((row) => row.kind === 'model-meta') && metaRow.rows[0]) {
          rows.unshift({ document_id: metaRow.rows[0].document_id, kind: 'model-meta', entity_id: null })
        }
        for (const row of rows) {
          const handle = await find<unknown>(`automerge:${row.document_id}`)
          await internal.project({
            ...key, documentId: row.document_id, kind: row.kind, entityId: row.entity_id, orgId: ORG,
          }, handle)
        }
      }
      throw new Error('the static projector did not settle in 8 rounds')
    }
    const heads = async () => {
      const root = await find<Json>(seeded.rootUrl)
      const meta = await find<Json>(String(root.doc()!.modelMetaUrl))
      const objects = await find<{ objects: Record<string, Json> }>(readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!)
      const connections = await find<{ connections: Record<string, Json> }>(readMetaUrl(meta.doc() as never, 'editsConnectionShardUrl')!)
      return { meta, objects, connections }
    }
    const stop = async () => {
      await projector.stop()
      await repo.shutdown().catch(() => undefined)
    }
    return { settle, heads, stop }
  }

  /** A base object edited in the overlay head, projected, then REMOVED from
   * the head with no tombstone, projected again. Returns the served row. */
  async function editThenLose(index: number): Promise<{ base: Json; served: Json | undefined; edited: Json | undefined }> {
    const live = await liveProjector()
    try {
      const { objects } = await live.heads()
      const base = JSON.parse(JSON.stringify(plan.objectAt(index))) as Json
      objects.change((doc) => { doc.objects[String(base.id)] = { ...base, name: 'Edited in the overlay' } })
      await live.settle()
      const edited = await roObject(database.pool, key, String(base.id)) as Json | undefined
      objects.change((doc) => { delete doc.objects[String(base.id)] })
      await live.settle()
      return { base, edited, served: await roObject(database.pool, key, String(base.id)) as Json | undefined }
    } finally {
      await live.stop()
    }
  }

  it('THE LOSS, unseeded (every workspace marked before this step): a base object edited then lost from the head KEEPS its row', async () => {
    expect(await seededAt()).toBeNull()
    const { base, edited, served } = await editThenLose(3)
    expect(edited?.name).toBe('Edited in the overlay') // anti-void: the edit was served
    // Before this step: undefined — the row was deleted, the base value never
    // looked for. KEPT means the last served value: the overlay edit, not the
    // base value (no seed to read it from; reconciled by nothing yet —
    // not covered by the local stack measurement).
    expect(served?.id).toBe(base.id)
    expect(served?.name).toBe('Edited in the overlay')
  }, 120_000)

  it('THE LOSS, seeded: a base object edited then lost from the head is served with its BASE value', async () => {
    const report = await seed()
    expect(report.outcome).toBe('seeded')
    const { base, edited, served } = await editThenLose(5)
    expect(edited?.name).toBe('Edited in the overlay')
    expect(served?.name).toBe(base.name)
  }, 120_000)

  it('a seed writes every entity the base documents hold, by inner id, and marks the workspace seeded', async () => {
    const objects = await rowCount('ro_objects')
    const connections = await rowCount('ro_connections')
    expect(objects).toBeGreaterThan(0) // anti-void
    const report = await seed()
    expect(report.outcome).toBe('seeded')
    expect(report.documents.unreadable).toBe(0)
    // The seed's ro_* rows ARE the base composition (no overlay edit, no
    // tombstone yet), so the counts are the witness.
    expect(await baselineCount('object')).toBe(objects)
    expect(await baselineCount('connection')).toBe(connections)
    expect(report.entities).toEqual({ object: objects, connection: connections })
    const sample = plan.objectAt(7)
    expect((await baselineRow('object', sample.id))?.name).toBe(sample.name)
    expect(await seededAt()).not.toBeNull()
    expect((await seed()).outcome).toBe('already-seeded')
  }, 120_000)

  it('seeded: a base CONNECTION edited then lost from the head is served with its base label', async () => {
    expect((await seed()).outcome).toBe('seeded')
    const live = await liveProjector()
    try {
      const { connections } = await live.heads()
      const base = JSON.parse(JSON.stringify(plan.connectionAt(4))) as Json
      connections.change((doc) => { doc.connections[String(base.id)] = { ...base, label: 'Relabelled' } })
      await live.settle()
      expect((await roConnection(database.pool, key, String(base.id)) as Json | undefined)?.label).toBe('Relabelled')
      connections.change((doc) => { delete doc.connections[String(base.id)] })
      await live.settle()
      expect((await roConnection(database.pool, key, String(base.id)) as Json | undefined)?.label).toBe(base.label ?? '')
    } finally {
      await live.stop()
    }
  }, 120_000)

  it('seeded: an entity NO base document holds, lost from the head without a tombstone, is still deleted (nothing invented)', async () => {
    expect((await seed()).outcome).toBe('seeded')
    const live = await liveProjector()
    try {
      const { objects } = await live.heads()
      objects.change((doc) => { doc.objects['born-in-overlay'] = { id: 'born-in-overlay', type: 'app', name: 'Overlay only' } })
      await live.settle()
      expect(await roObject(database.pool, key, 'born-in-overlay')).toBeDefined()
      objects.change((doc) => { delete doc.objects['born-in-overlay'] })
      await live.settle()
      expect(await roObject(database.pool, key, 'born-in-overlay')).toBeUndefined()
    } finally {
      await live.stop()
    }
  }, 120_000)

  it('seeded: a TOMBSTONED base object stays deleted when its head entry goes', async () => {
    expect((await seed()).outcome).toBe('seeded')
    const live = await liveProjector()
    try {
      const { meta, objects } = await live.heads()
      const base = JSON.parse(JSON.stringify(plan.objectAt(9))) as Json
      objects.change((doc) => { doc.objects[String(base.id)] = { ...base, name: 'Edited' } })
      await live.settle()
      meta.change((doc) => { ;(doc.deletedObjectIds as string[]).push(String(base.id)) })
      objects.change((doc) => { delete doc.objects[String(base.id)] })
      await live.settle()
      expect(await roObject(database.pool, key, String(base.id))).toBeUndefined()
    } finally {
      await live.stop()
    }
  }, 120_000)

  it('a re-mark is a new baseline: the table empties and the workspace is unseeded again', async () => {
    expect((await seed()).outcome).toBe('seeded')
    expect(await baselineCount('object')).toBeGreaterThan(0)
    await markStaticReadModelWorkspace(database.pool, key, 'performance-seed-editable', await allowList())
    expect(await seededAt()).toBeNull()
    expect(await baselineCount('object')).toBe(0)
  }, 120_000)

  it('an unreadable base document leaves the workspace UNSEEDED (a partial seed is never marked complete)', async () => {
    const [hidden] = await objectBaseIds()
    const report = await seedStaticBaseline({ db: database.pool, storage: blindTo(hidden!) as never, workspace: key, resolveTimeoutMs: 1_000 })
    expect(report.outcome).toBe('incomplete')
    expect(report.documents.unreadable).toBe(1)
    expect(await seededAt()).toBeNull()
  }, 120_000)

  it('a re-mark landing DURING a seed supersedes it: nothing marked, none of its rows left behind', async () => {
    const list = await allowList()
    const report = await seed({
      onPhase: async () => { await markStaticReadModelWorkspace(database.pool, key, 'performance-seed-editable', list) },
    })
    expect(report.outcome).toBe('superseded')
    expect(await seededAt()).toBeNull()
    expect(await baselineCount('object')).toBe(0)
    expect(await baselineCount('connection')).toBe(0)
    // And the next seed, on the new mark, completes.
    expect((await seed()).outcome).toBe('seeded')
  }, 120_000)

  it('a re-mark landing in the MIDDLE of the composition: the old mark\'s later batches write nothing into the new mark\'s table', async () => {
    const list = await allowList()
    let batches = 0
    const report = await seed({
      onBatch: async () => {
        batches += 1
        if (batches === 2) await markStaticReadModelWorkspace(database.pool, key, 'performance-seed-editable', list)
      },
    })
    expect(batches).toBe(2) // anti-void: the re-mark landed between two batches, and the seed stopped there
    expect(report.outcome).toBe('superseded')
    expect(await seededAt()).toBeNull()
    // The re-mark emptied what batch 1 wrote; batch 2 is refused by the
    // guard. Without it, the old mark's values would sit in the new table and
    // the unseeded fallback would SERVE them (correctness lens N2).
    expect(await baselineCount('object')).toBe(0)
    expect(await baselineCount('connection')).toBe(0)
    expect((await seed()).outcome).toBe('seeded')
  }, 120_000)

  it('a DEMOTION during the composition ends the seed as superseded, not as a foreign-key failure', async () => {
    let batches = 0
    const report = await seed({
      onBatch: async () => {
        batches += 1
        if (batches === 2) {
          await database.pool.query(
            'DELETE FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2', [key.landscapeId, key.versionId])
        }
      },
    })
    expect(report.outcome).toBe('superseded')
    expect(await baselineCount('object')).toBe(0)
  }, 120_000)

  // ── THE WITNESS (fsck's `static-baseline-complete` reads its verdict) ──────

  type CheckRow = { outcome: string | null; missing: number; extra: number; differing: number; current_seed: boolean | null; attempt_outcome: string }
  const checkRow = async () => (await database.pool.query<CheckRow>(
    `SELECT outcome, missing, extra, differing, attempt_outcome,
            seed_id = (SELECT s.seed_id FROM read_model_static_workspaces w
                         JOIN read_model_static_baseline_seeds s ON s.landscape_id = w.landscape_id
                          AND s.version_id = w.version_id AND s.mark = w.created_at
                        WHERE w.landscape_id = bc.landscape_id AND w.version_id = bc.version_id) AS current_seed
       FROM read_model_static_baseline_checks bc
      WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )).rows[0]
  const witness = (extra: Partial<Parameters<typeof witnessStaticBaseline>[0]> = {}) =>
    witnessStaticBaseline({ db: database.pool, storage, workspace: key, ...extra })

  it('witness: a seeded table equal to its base documents is COMPLETE, and recorded', async () => {
    expect((await seed()).outcome).toBe('seeded')
    const report = await witness()
    expect(report.outcome).toBe('complete')
    expect(report.documents.read).toBeGreaterThan(2) // anti-void: root, ModelMeta and base shards
    expect(report.seedId).toMatch(/^seed:/)
    expect(await checkRow()).toEqual({ outcome: 'complete', missing: 0, extra: 0, differing: 0, current_seed: true, attempt_outcome: 'complete' })
  }, 120_000)

  it('witness: a value changed, a row removed and a row added are each reported, and the verdict is DIFFERS', async () => {
    expect((await seed()).outcome).toBe('seeded')
    const changed = plan.objectAt(2).id
    const removed = plan.objectAt(4).id
    await database.pool.query(
      `UPDATE read_model_static_baseline_entities SET data = jsonb_set(data, '{name}', '"Tampered"')
        WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
      [key.landscapeId, key.versionId, changed])
    await database.pool.query(
      `DELETE FROM read_model_static_baseline_entities
        WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
      [key.landscapeId, key.versionId, removed])
    await database.pool.query(
      `INSERT INTO read_model_static_baseline_entities (landscape_id, version_id, collection, entity_id, data, compaction_id)
       VALUES ($1, $2, 'connection', 'not-in-any-base', '{"id":"not-in-any-base"}', 'stray')`,
      [key.landscapeId, key.versionId])
    const report = await witness()
    expect(report.outcome).toBe('differs')
    expect({ missing: report.missing, extra: report.extra, differing: report.differing }).toEqual({ missing: 1, extra: 1, differing: 1 })
    expect(report.samples).toEqual({
      missing: [`object:${removed}`], extra: ['connection:not-in-any-base'], differing: [`object:${changed}`],
    })
    expect(await checkRow()).toEqual({ outcome: 'differs', missing: 1, extra: 1, differing: 1, current_seed: true, attempt_outcome: 'differs' })
    // A later INCONCLUSIVE attempt (an unreadable document) never erases it.
    const [hidden] = await objectBaseIds()
    expect((await witness({ storage: blindTo(hidden!) as never, resolveTimeoutMs: 1_000 })).outcome).toBe('inconclusive')
    expect(await checkRow()).toEqual({ outcome: 'differs', missing: 1, extra: 1, differing: 1, current_seed: true, attempt_outcome: 'inconclusive' })
  }, 120_000)

  it('witness: UNSEEDED is recorded as such, never compared', async () => {
    const report = await witness()
    expect(report.outcome).toBe('unseeded')
    expect(report.documents.read).toBe(0)
    expect(await checkRow()).toMatchObject({ outcome: null, attempt_outcome: 'unseeded' })
  }, 120_000)

  it('witness: an unreadable base document is INCONCLUSIVE, never differs', async () => {
    expect((await seed()).outcome).toBe('seeded')
    const [hidden] = await objectBaseIds()
    const report = await witness({ storage: blindTo(hidden!) as never, resolveTimeoutMs: 1_000 })
    expect(report.outcome).toBe('inconclusive')
    expect(report.reason).toMatch(/partial/)
  }, 120_000)

  it('witness: a re-mark landing between the shadow and the comparison is INCONCLUSIVE', async () => {
    expect((await seed()).outcome).toBe('seeded')
    const list = await allowList()
    const report = await witness({
      onPhase: async (phase) => {
        if (phase === 'shadow-built') await markStaticReadModelWorkspace(database.pool, key, 'performance-seed-editable', list)
      },
    })
    expect(report.outcome).toBe('inconclusive')
    expect(report.reason).toMatch(/re-marked/)
  }, 120_000)

  it('witness: takes no seed lock (never makes a door\'s seed busy, never waits on one); the shadow never reaches the pool', async () => {
    expect((await seed()).outcome).toBe('seeded')
    const holder = await database.pool.connect()
    try {
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))',
        [`static-baseline-seed:${JSON.stringify([key.landscapeId, key.versionId])}`])
      expect((await witness()).outcome).toBe('complete')
    } finally {
      holder.release(new Error('test: end the lock session'))
    }
    // And while a witness runs, a seed of a FRESH mark is not refused busy.
    const list = await allowList()
    let during: string | undefined
    const report = await witness({
      onPhase: async (phase) => {
        if (phase !== 'shadow-built') return
        await markStaticReadModelWorkspace(database.pool, key, 'performance-seed-editable', list)
        during = (await seed()).outcome
      },
    })
    expect(during).toBe('seeded')
    expect(report.outcome).toBe('inconclusive') // the identity moved under it
    expect(await checkRow()).toMatchObject({ attempt_outcome: 'inconclusive' })
    // Every pooled session resolves the LIVE table (the witness's session,
    // whose search path names its shadow first, was destroyed).
    const sessions = await Promise.all(Array.from({ length: 3 }, () => database.pool.connect()))
    try {
      for (const session of sessions) {
        const { rows } = await session.query<{ temp: boolean }>(
          `SELECT (SELECT relnamespace FROM pg_class WHERE oid = to_regclass('read_model_static_baseline_entities'))
                  = pg_my_temp_schema() AS temp`)
        expect(rows[0]?.temp).toBe(false)
      }
    } finally {
      for (const session of sessions) session.release()
    }
  }, 120_000)

  it('a verdict of a PREVIOUS seed, recorded after a re-mark and a new seed, is recorded as an attempt only', async () => {
    expect((await seed()).outcome).toBe('seeded')
    const list = await allowList()
    // The comparison concludes on seed 1; before it records, a re-mark and
    // seed 2 commit (a slow witness against a fast door).
    const report = await witness({
      onPhase: async (phase) => {
        if (phase !== 'compared') return
        await markStaticReadModelWorkspace(database.pool, key, 'performance-seed-editable', list)
        expect((await seed()).outcome).toBe('seeded')
      },
    })
    expect(report.outcome).toBe('complete') // anti-void: a conclusive verdict reached recordCheck
    expect(await checkRow()).toMatchObject({ outcome: null, attempt_outcome: 'inconclusive' })
    // The next witness of seed 2 records a verdict that speaks for it.
    expect((await witness()).outcome).toBe('complete')
    expect(await checkRow()).toMatchObject({ outcome: 'complete', current_seed: true, attempt_outcome: 'complete' })
  }, 120_000)

  it('maintenance (the queued job): an UNSEEDED workspace is seeded, then witnessed complete — the backfill', async () => {
    const { seed: seeded, check } = await maintainStaticBaseline({ db: database.pool, storage, workspace: key })
    expect(seeded.outcome).toBe('seeded')
    expect(check.outcome).toBe('complete')
    const again = await maintainStaticBaseline({ db: database.pool, storage, workspace: key })
    expect(again.seed.outcome).toBe('already-seeded')
    expect(again.check.outcome).toBe('complete')
  }, 120_000)

  it('is not applicable to an ordinary workspace or to a sparse draft', async () => {
    const ordinary = await seedStaticBaseline({ db: database.pool, storage, workspace: { landscapeId: 'ls-ordinary', versionId: 'v1' } })
    expect(ordinary.outcome).toBe('not-applicable')
    const draft = { landscapeId: key.landscapeId, versionId: `${key.versionId}-draft` }
    await database.pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`,
      [draft.landscapeId, draft.versionId, seeded.rootUrl])
    await markStaticReadModelWorkspace(database.pool, draft, 'sparse-draft', [], key.versionId)
    expect((await seedStaticBaseline({ db: database.pool, storage, workspace: draft })).outcome).toBe('not-applicable')
  }, 120_000)
})
