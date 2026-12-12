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
 * the static-plane ageing work step 4 — the compaction pass that APPLIES (design §4 quater), on a
 * performance-seeded summary workspace (real PostgreSQL, real Automerge
 * storage) whose chain the REAL static projector produced. Skips without
 * TEST_DATABASE_URL.
 *
 * What a user could see is pinned by `ro_objects` / `ro_connections`: the pass
 * must not move one row, now or when the projector next reads the ModelMeta.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'
import * as A from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { readMetaUrl, readMetaUrls, writeMetaUrls } from '../modelMetaUrls.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE } from '../performanceSeed/types.js'
import { createPerformanceWorkspaceRoot, type PerformanceWorkspaceResult } from '../performanceSeed/workspace.js'
import { materializePerformanceReadModel, performanceWorkspaceTransportDocuments } from '../performanceSeed/readModel.js'
import { staticBaselineCompactionMode } from '../maintenance/staticBaselineCompactionQueue.js'
import { acquireLifecycleApplyLock, releaseLifecycleApplyLock } from '../maintenance/lifecycleApplyLock.js'
import { setWorkspaceDocumentsRegistrationForTest } from '../rbac/docScope.js'
import { ensureReadModelSchema } from './schema.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { reportStaticBaselineCompaction } from './staticBaselineCompaction.js'
import { applyStaticBaselineCompaction, type StaticCompactionApplyOptions, type StaticCompactionApplyPhase } from './staticBaselineCompactionApply.js'
import { seedStaticBaseline, witnessStaticBaseline } from './staticBaselineSeed.js'
import { runStaticColdBuild } from './staticColdBuild.js'
import { overlayRotationLockKey } from './overlayRotationLock.js'
import { modelEpochLockKey } from './modelEpochRoll.js'
import {
  lifecycleRotationEdges, modelEpochRotationEdges, projectionInboundEdges, unknownAdvisoryKeys, type LockEdgeCall,
} from './lockEdgeScan.js'
import { decodeFencedChanges, recordFencedChanges } from './fencedForward.js'
import { storageDurableHeads } from './modelEpochStore.js'
import type { WorkspaceKey } from './projector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-compaction-apply'
type Json = Record<string, unknown>

interface Internal {
  reloadDescriptors(): Promise<void>
  project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
  rotateOverlayHead(descriptor: Record<string, unknown>, kind: 'object' | 'connection'): Promise<void>
  descriptors: Map<string, Record<string, unknown>>
  modelEpochFence(key: WorkspaceKey): ReturnType<StaticCompactionApplyOptions['staticFence']>
  forwardFencedDocumentNow(key: WorkspaceKey, documentId: string): Promise<boolean>
}

interface Live {
  repo: Repo
  projector: StaticDeltaProjector
  internal: Internal
  find<T>(url: string): Promise<DocHandle<T>>
  settle(): Promise<void>
  stop(): Promise<void>
}

describe.skipIf(!CONNECTION)('the static baseline compaction that applies (Postgres + Automerge)', () => {
  let database: IsolatedSchemaDb
  let storage: PostgresStorageAdapter
  let plan: PerformanceSeedPlan
  let seeded: PerformanceWorkspaceResult
  let run = 0
  let key: WorkspaceKey
  let restoreRegistration: () => void = () => undefined
  let currentMetaId: string | null = null

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'compactionApply:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_compaction_apply')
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
      tags: Array.from({ length: 4 }, (_, index) => ({
        tagId: `tag-${index}`, value: `Tag ${index}`, color: '#336699',
        groupId: `group-${index % 2}`, groupName: `Group ${index % 2}`, catalogRevision: 1,
      })),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 13,
    })
    restoreRegistration = setWorkspaceDocumentsRegistrationForTest(async ({ landscapeId, versionId, documentIds }) => {
      for (const documentId of documentIds) {
        await database.pool.query(
          'INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [documentId, landscapeId, versionId])
      }
      return { claimed: documentIds, alreadyOurs: [], foreign: [], missingVersion: false }
    })
  }, 120_000)
  afterAll(async () => {
    restoreRegistration()
    await database?.teardown()
  })

  beforeEach(async () => {
    run += 1
    key = { landscapeId: 'ls-compaction-apply', versionId: `v${run}` }
    seeded = await createPerformanceWorkspaceRoot(storage, plan, { modelShardSize: 200, registryShardSize: 4 })
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`,
      [key.landscapeId, key.versionId, seeded.rootUrl],
    )
    await materializePerformanceReadModel({
      db: database.pool, key, orgId: ORG, plan,
      diagramDocumentUrls: seeded.diagramDocumentUrls,
      staticDocumentUrls: performanceWorkspaceTransportDocuments(seeded),
    })
  }, 120_000)

  const q = async <R extends Json>(sql: string, params: unknown[] = [key.landscapeId, key.versionId]) =>
    (await database.pool.query<R>(sql, params)).rows
  const report = (extra: Partial<Parameters<typeof reportStaticBaselineCompaction>[0]> = {}) =>
    reportStaticBaselineCompaction({ db: database.pool, storage, workspace: key, sealedAt: 3, minSealed: 2, ...extra })

  /** What a user is served: every row of the two entity tables. */
  async function served(): Promise<Record<string, Json>> {
    const out: Record<string, Json> = {}
    for (const table of ['ro_objects', 'ro_connections']) {
      for (const row of await q<Json>(`SELECT * FROM ${table} WHERE landscape_id = $1 AND version_id = $2 ORDER BY id`)) {
        const { updated_at: _u, projected_at: _p, ...rest } = row as Json & { updated_at?: unknown; projected_at?: unknown }
        out[`${table}:${String(row.id)}`] = rest
      }
    }
    return out
  }

  /** Every row and stored chunk the pass could write, as one value. The
   * runs table is left out: a refused pass records its last run. */
  async function worldOf(): Promise<Json> {
    const tables = ['read_model_overlay_segments', 'read_model_static_documents', 'read_model_static_baseline_entities',
      'read_model_static_baseline_seeds', 'read_model_static_workspaces', 'ro_objects', 'ro_connections',
      'read_model_model_epochs', 'read_model_model_epoch_docs', 'automerge_document_workspace',
      'read_model_static_baseline_folds', 'read_model_fenced_documents']
    const world: Json = {}
    for (const table of tables) {
      world[table] = (await q(`SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest
        FROM ${table} t WHERE landscape_id = $1 AND version_id = $2`))[0]!.digest
    }
    // The documents stored, and the ModelMeta's heads: a refused pass creates
    // none and changes none. (Chunk bytes are not compared: the live repo may
    // compact a document's chunks into a snapshot at any time.)
    world.storage = (await q(`SELECT md5(string_agg(DISTINCT split_part(key, '/', 1), '|' ORDER BY split_part(key, '/', 1))) AS digest FROM automerge_storage`, []))[0]!.digest
    world.metaHeads = currentMetaId ? [...((await storageDurableHeads(database.pool, currentMetaId)) ?? [])].sort() : null
    return world
  }

  async function live(): Promise<Live> {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const projector = new StaticDeltaProjector(
      repo, database.pool, 250, 10_000, () => true, undefined, undefined, undefined, undefined, 60_000, 60_000,
    )
    const internal = projector as unknown as Internal
    const find = async <T>(url: string) => {
      const handle = await repo.find<T>(url as AutomergeUrl)
      await handle.whenReady()
      return handle
    }
    await internal.reloadDescriptors()
    const root = await find<Json>(seeded.rootUrl)
    const metaId = String((await find<Json>(String(root.doc()!.modelMetaUrl))).documentId)
    currentMetaId = metaId
    const settle = async () => {
      for (let quiet = 0, round = 0; quiet < 2; round += 1) {
        if (round > 30) throw new Error('the static projector did not settle')
        await repo.flush()
        await new Promise((resolve) => setTimeout(resolve, 25))
        await internal.reloadDescriptors()
        const rows = await q<{ document_id: string; kind: string; entity_id: string | null }>(
          `SELECT queue.document_id, document.kind, document.entity_id
             FROM read_model_static_document_queue queue
             JOIN read_model_static_documents document USING (landscape_id, version_id, document_id)
            WHERE queue.landscape_id = $1 AND queue.version_id = $2 AND queue.revision > queue.projected_revision
            ORDER BY document.kind <> 'model-meta', document.kind <> 'object-overlay'`)
        if (!rows.length) { quiet += 1; continue }
        quiet = 0
        if (!rows.some((row) => row.kind === 'model-meta')) rows.unshift({ document_id: metaId, kind: 'model-meta', entity_id: null })
        for (const row of rows) {
          await internal.project({ ...key, documentId: row.document_id, kind: row.kind, entityId: row.entity_id, orgId: ORG },
            await find<unknown>(`automerge:${row.document_id}`))
        }
      }
    }
    return {
      repo, projector, internal, find, settle,
      stop: async () => {
        await projector.stop()
        await repo.shutdown().catch(() => undefined)
      },
    }
  }

  const metaOf = async (world: Live) => {
    const root = await world.find<Json>(seeded.rootUrl)
    return world.find<Json>(String(root.doc()!.modelMetaUrl))
  }

  /** Three retired heads (3 entities each, object 0 in all three, one brand
   * new object in the first), then the head. Every write projected. */
  async function age(world: Live): Promise<string[]> {
    const meta = await metaOf(world)
    for (let round = 0; round < 3; round += 1) {
      const headUrl = readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!
      const head = await world.find<{ objects: Record<string, Json> }>(headUrl)
      head.change((doc) => {
        for (const at of [0, round * 2 + 1, round * 2 + 2]) {
          const object = plan.objectAt(at)
          doc.objects[object.id] = JSON.parse(JSON.stringify({ ...object, name: `Round ${round}` }))
        }
        if (round === 0) doc.objects['brand-new'] = JSON.parse(JSON.stringify({ ...plan.objectAt(9), id: 'brand-new', name: 'Brand new' }))
      })
      await world.settle()
      await world.internal.rotateOverlayHead(world.internal.descriptors.get(headUrl.slice('automerge:'.length))!, 'object')
      await world.settle()
    }
    return (readMetaUrls(meta.doc() as never, 'editsObjectShardUrls') ?? []).map((url) => url.slice('automerge:'.length))
  }

  /** Aged, seeded and witnessed `complete`: what the pass requires. */
  async function ready(world: Live): Promise<string[]> {
    const listed = await age(world)
    expect((await seedStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('seeded')
    expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
    expect((await report()).outcome, 'control: the plan').toBe('planned')
    // Quiet: the projector's own background writes are not the pass's.
    await world.settle()
    return listed
  }

  const apply = (world: Live, extra: Partial<StaticCompactionApplyOptions> = {}) => applyStaticBaselineCompaction({
    db: database.pool, storage, repo: world.repo, workspace: key,
    staticFence: () => world.internal.modelEpochFence(key), instanceId: 'cell-a', sealedAt: 3, minSealed: 2, ...extra,
  })

  const allowList = async () => new Map((await q<{ document_id: string; kind: string }>(
    `SELECT document_id, kind FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2`))
    .map((row) => [row.document_id, row.kind]))

  const seedId = async () => (await q<{ seed_id: string }>(
    `SELECT seed_id FROM read_model_static_baseline_seeds WHERE landscape_id = $1 AND version_id = $2`))[0]?.seed_id ?? null

  async function coldBuildEqual(): Promise<string> {
    const run = await runStaticColdBuild({ db: database.pool, storage: new PostgresStorageAdapter({ db: database.pool }), workspace: key })
    return run.outcome === 'equal' ? 'equal' : `${run.outcome}: ${String(run.reason)}`
  }

  /** The base document holding `entityId` now, with a stale copy of it. */
  async function holderOf(world: Live, entityId: string) {
    const bases = [...(await allowList())].filter(([, kind]) => kind === 'object-base').map(([id]) => id)
    for (const id of bases) {
      const doc = (await world.find<{ objects: Record<string, Json> }>(`automerge:${id}`)).doc()!
      const mapKey = Object.keys(doc.objects ?? {}).find((k) => doc.objects[k]?.id === entityId)
      if (mapKey) return { id, stale: A.clone(doc), mapKey }
    }
    return null
  }

  /** A stale tab's write to a FENCED base: the sync fence drops it and
   * records it (`recordFencedChanges`), then the projector forwards it. */
  async function fencedWrite(world: Live, documentId: string, stale: A.Doc<unknown>, edited: A.Doc<unknown>) {
    const outcome = await recordFencedChanges(database.pool, documentId, decodeFencedChanges(A.getChanges(stale, edited)))
    expect(outcome, 'control: the write is fenced and recorded').toMatchObject({ status: 'recorded' })
    expect(await world.internal.forwardFencedDocumentNow(key, documentId)).toBe(true)
    await world.settle()
  }

  const row = async (id: string) => (await q<{ name: string; description: string | null }>(
    `SELECT name, description FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
    [key.landscapeId, key.versionId, id]))[0]

  it('STATIC_BASELINE_COMPACTION=apply selects the pass; report stays the default', () => {
    expect(staticBaselineCompactionMode({ STATIC_BASELINE_COMPACTION: 'apply' })).toBe('apply')
    expect(staticBaselineCompactionMode({ STATIC_BASELINE_COMPACTION: ' Apply ' })).toBe('apply')
    expect(staticBaselineCompactionMode({})).toBe('report')
    expect(staticBaselineCompactionMode({ STATIC_BASELINE_COMPACTION: 'off' })).toBe('off')
  })

  it('folds P into the base documents: P leaves BOTH lists, the touched bases are rewritten without history, and no served row moves', async () => {
    const world = await live()
    try {
      const listed = await ready(world)
      const prefix = (await report()).object.prefix
      expect(prefix, 'control: three retired heads').toEqual(listed.slice(0, 3))
      const before = await served()
      const kindsBefore = await allowList()
      const seedBefore = await seedId()

      const result = await apply(world)
      expect(result).toMatchObject({ outcome: 'applied', reason: null, recovered: false })
      expect(result.folded.object).toEqual(prefix)
      expect(result.rewritten.length, 'the bases P touched').toBeGreaterThan(0)
      expect(result.added.length, 'brand-new was held by no base').toBe(1)

      const meta = (await metaOf(world)).doc() as never
      const overlays = readMetaUrls(meta, 'editsObjectShardUrls')!.map((url) => url.slice('automerge:'.length))
      const shards = (readMetaUrls(meta, 'objectShardUrls') ?? []).map((url) => url.slice('automerge:'.length))
      expect(overlays).toEqual(listed.slice(3))
      for (const id of prefix) expect(shards, `P left objectShardUrls too (${id})`).not.toContain(id)

      const kinds = await allowList()
      for (const { from, to } of result.rewritten) {
        expect(kindsBefore.get(from)).toBe('object-base')
        expect(kinds.get(from), 'an old base stays fenced, superseded').toBe('superseded-object-base')
        expect(kinds.get(to)).toBe('object-base')
        const rewritten = await world.find<unknown>(`automerge:${to}`)
        expect(A.getAllChanges(rewritten.doc() as A.Doc<unknown>), 'no history').toHaveLength(1)
      }
      for (const id of result.added) expect(kinds.get(id)).toBe('object-base')
      for (const id of prefix) expect(kinds.get(id), 'a folded segment keeps its kind').toBe('object-overlay')

      const retained = await q<{ document_id: string; future: boolean }>(
        `SELECT document_id, retain_until > now() AS future FROM read_model_overlay_segments
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])`, [key.landscapeId, key.versionId, prefix])
      expect(retained.map((row) => row.future)).toEqual(prefix.map(() => true))

      const folds = await q<{ fold_id: string; state: string }>(
        `SELECT fold_id, state FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2`)
      expect(folds).toEqual([{ fold_id: result.foldId, state: 'done' }])
      expect(await q(`SELECT 1 FROM read_model_model_epochs WHERE landscape_id = $1 AND version_id = $2`),
        'no ModelMeta epoch: the fold has its own journal').toEqual([])
      // The seed value is kept as the merge base where the served value moved.
      const object0 = plan.objectAt(0).id
      const [kept] = await q<{ served: string; seeded: string }>(
        `SELECT data->>'name' AS served, seed_data->>'name' AS seeded FROM read_model_static_baseline_entities
          WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
        [key.landscapeId, key.versionId, object0])
      expect(kept).toEqual({ served: 'Round 2', seeded: plan.objectAt(0).name })

      expect(await seedId(), 'the table moved: a new seed id').not.toBe(seedBefore)
      expect(result.seedId).toBe(await seedId())
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome, 'table = listed base documents').toBe('complete')
      expect(await coldBuildEqual(), 'the cold build composes the same rows').toBe('equal')
      expect(await served(), 'nothing a user sees moved').toEqual(before)

      // …and when the projector next reads the ModelMeta and the head.
      await world.settle()
      expect(await served(), 'nor after the next projection').toEqual(before)
      const [recorded] = await q(`SELECT mode, outcome FROM read_model_static_compaction_runs WHERE landscape_id = $1 AND version_id = $2`)
      expect(recorded).toEqual({ mode: 'apply', outcome: 'applied' })
      expect((await report()).outcome).toBe('nothing-to-compact')
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('tombstones are not applied to the bases: an entity folded while tombstoned keeps its folded value there, and stays unserved', async () => {
    const world = await live()
    try {
      await ready(world)
      const object = plan.objectAt(1) // Round 0 only: held by the oldest segment
      const meta = await metaOf(world)
      meta.change((doc) => {
        if (!Array.isArray(doc.deletedObjectIds)) doc.deletedObjectIds = []
        ;(doc.deletedObjectIds as string[]).push(object.id)
      })
      await world.settle()
      expect(await q(`SELECT 1 FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
        [key.landscapeId, key.versionId, object.id]), 'control: tombstoned').toHaveLength(0)
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')

      expect((await apply(world)).outcome).toBe('applied')
      await world.settle()
      // (Lifting the tombstone alone serves nothing on the static plane, with
      // or without a fold: an id is re-created through the write head.)
      expect(await row(object.id), 'still tombstoned').toBeUndefined()
      const [table] = await q<{ name: string }>(
        `SELECT data->>'name' AS name FROM read_model_static_baseline_entities
          WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
        [key.landscapeId, key.versionId, object.id])
      expect(table?.name, 'the folded value, not the original base value').toBe('Round 0')
      const holder = await holderOf(world, object.id)
      expect(holder, 'a base still holds it').not.toBeNull()
      expect((holder!.stale as { objects: Record<string, Json> }).objects[holder!.mapKey]!.name).toBe('Round 0')
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('a stale tab writing to an OLD base document: its field is carried into the head, the newer folded field is kept', async () => {
    const world = await live()
    try {
      await ready(world)
      const object = plan.objectAt(1) // folded name: Round 0
      const holder = await holderOf(world, object.id)
      expect(holder, 'control: a base holds the object').not.toBeNull()
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      expect(result.rewritten.map(({ from }) => from), 'control: its base was replaced').toContain(holder!.id)
      expect((await allowList()).get(holder!.id)).toBe('superseded-object-base')

      const edited = A.change(holder!.stale, (doc) => { doc.objects[holder!.mapKey]!.description = 'Marie, offline' })
      await fencedWrite(world, holder!.id, holder!.stale, edited)
      expect(await row(object.id)).toEqual({ name: 'Round 0', description: 'Marie, offline' })
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('a stale tab DELETING an entity from an old base is a $fenced-deletion conflict, never a tombstone', async () => {
    const world = await live()
    try {
      await ready(world)
      const object = plan.objectAt(1)
      const holder = await holderOf(world, object.id)
      expect((await apply(world)).outcome).toBe('applied')
      const edited = A.change(holder!.stale, (doc) => { delete doc.objects[holder!.mapKey] })
      await fencedWrite(world, holder!.id, holder!.stale, edited)
      expect(await row(object.id), 'still served').toEqual({ name: 'Round 0', description: expect.anything() })
      const meta = (await metaOf(world)).doc() as { deletedObjectIds?: string[] }
      expect(meta.deletedObjectIds ?? []).not.toContain(object.id)
      const conflicts = await q<{ paths: string[] }>(
        `SELECT conflict_paths AS paths FROM read_model_overlay_conflicts
          WHERE landscape_id = $1 AND version_id = $2 AND entity_id = $3`, [key.landscapeId, key.versionId, object.id])
      expect(conflicts.map((c) => c.paths)).toContainEqual(['$fenced-deletion'])
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('architect lens B1: a client offline since the SEED, writing late into a folded segment, keeps a newer folded field', async () => {
    const world = await live()
    try {
      const listed = await ready(world)
      // Object 3: renamed `Round 1` in the second folded segment; the first
      // folded segment never held it. Its seed value is the plan's.
      const object = plan.objectAt(3)
      const result = await apply(world)
      expect(result.folded.object).toEqual(expect.arrayContaining([listed[0], listed[1]]))
      const segment = await world.find<{ objects: Record<string, Json> }>(`automerge:${listed[0]}`)
      expect(segment.doc()!.objects[object.id], 'control: the segment lacks it').toBeUndefined()
      // The offline client copied the seed value and changed only the description.
      segment.change((doc) => {
        doc.objects[object.id] = JSON.parse(JSON.stringify({ ...object, description: 'S, offline since the seed' }))
      })
      await world.settle()
      expect(await row(object.id), 'merged against the SEED value: the newer name is kept')
        .toEqual({ name: 'Round 1', description: 'S, offline since the seed' })
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('a base sharing an entity with a rewritten base is rewritten too: one holder each, nothing served moves', async () => {
    const world = await live()
    try {
      // Before the seed: object 1 (in P) and object 40 (not in P) sit
      // together; a SECOND base also holds object 40, with another name.
      const p = plan.objectAt(1)
      const shared = plan.objectAt(40)
      const first = await holderOf(world, p.id)
      const bases = [...(await allowList())].filter(([, kind]) => kind === 'object-base').map(([id]) => id)
      const other = bases.find((id) => id !== first!.id)!
      const firstHandle = await world.find<{ objects: Record<string, Json> }>(`automerge:${first!.id}`)
      if (!Object.values(firstHandle.doc()!.objects).some((value) => value.id === shared.id)) {
        firstHandle.change((doc) => { doc.objects[shared.id] = JSON.parse(JSON.stringify({ ...shared, name: 'Copy in the first' })) })
      }
      const otherHandle = await world.find<{ objects: Record<string, Json> }>(`automerge:${other}`)
      otherHandle.change((doc) => { doc.objects[`dup-${shared.id}`] = JSON.parse(JSON.stringify({ ...shared, name: 'Copy in the other' })) })
      await world.repo.flush()
      await ready(world)
      const before = await served()
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      expect(result.rewritten.map(({ from }) => from).sort(), 'both holders rewritten').toEqual(expect.arrayContaining([first!.id, other]))
      let holders = 0
      for (const [id, kind] of await allowList()) {
        if (kind !== 'object-base') continue
        const doc = (await world.find<{ objects: Record<string, Json> }>(`automerge:${id}`)).doc()!
        holders += Object.values(doc.objects ?? {}).filter((value) => value.id === shared.id).length
      }
      expect(holders, 'one holder').toBe(1)
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
      await world.settle()
      expect(await served()).toEqual(before)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('a late write to a FOLDED segment is carried into the head; the other folded fields are kept', async () => {
    const world = await live()
    try {
      const listed = await ready(world)
      const object = plan.objectAt(2) // Round 0 only
      const result = await apply(world)
      expect(result.folded.object).toContain(listed[0])
      const segment = await world.find<{ objects: Record<string, Json> }>(`automerge:${listed[0]}`)
      segment.change((doc) => { doc.objects[object.id]!.description = 'late, into a folded segment' })
      await world.settle()
      const [row] = await q<{ name: string; description: string }>(
        `SELECT name, description FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
        [key.landscapeId, key.versionId, object.id])
      expect(row).toEqual({ name: 'Round 0', description: 'late, into a folded segment' })
    } finally {
      await world.stop()
    }
  }, 120_000)

  it.each([
    ['built', 'apply'], ['created', 'apply'], ['committed', 'apply'], ['meta-changed', 'apply'],
    // Architect lens B3: the `report` mode finishes a committed fold too.
    ['committed', 'report'], ['meta-changed', 'report'],
  ] as Array<[StaticCompactionApplyPhase, 'apply' | 'report']>)(
    'interrupted at %s, next pass in %s mode: finished or restarted, nothing lost, nothing listed orphaned',
    async (phase, mode) => {
      const world = await live()
      try {
        await ready(world)
        const before = await served()
        const crash = new Error(`crash at ${phase}`)
        await expect(apply(world, { onPhase: (at) => { if (at === phase) throw crash } })).rejects.toBe(crash)
        expect(await served(), 'nothing a user sees moved').toEqual(before)
        await world.settle()
        expect(await served(), 'nor once the projector read what the crash left').toEqual(before)
        expect(await coldBuildEqual(), 'consistent in the crash window').toBe('equal')

        const committed = phase === 'committed' || phase === 'meta-changed'
        const next = await apply(world, { recoverOnly: mode === 'report' })
        if (committed) {
          expect(next).toMatchObject({ outcome: 'recovered', recovered: true })
        } else if (mode === 'apply') {
          expect(next).toMatchObject({ outcome: 'applied', recovered: false })
        }
        expect(await q(`SELECT state FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2
          AND state = 'committed'`), 'nothing left in flight').toEqual([])
        expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
        expect(await coldBuildEqual()).toBe('equal')
        await world.settle()
        expect(await served()).toEqual(before)
        // Every allow-listed base is named by the composition: none left behind.
        const meta = (await metaOf(world)).doc() as never
        const overlays = new Set((readMetaUrls(meta, 'editsObjectShardUrls') ?? []).map((url) => url.slice('automerge:'.length)))
        const bases = [...(await allowList())].filter(([, kind]) => kind === 'object-base').map(([id]) => id)
        for (const id of bases) expect(overlays.has(id)).toBe(false)
        expect((await report()).outcome).toBe('nothing-to-compact')
      } finally {
        await world.stop()
      }
    }, 180_000)

  it.each([
    ['the object rotation key', (k: WorkspaceKey) => `overlay-rotation:${k.landscapeId}:${k.versionId}:object`],
    ['the connection rotation key', (k: WorkspaceKey) => overlayRotationLockKey(k.landscapeId, k.versionId, 'connection')],
    ['the model-epoch key', (k: WorkspaceKey) => modelEpochLockKey(k.landscapeId, k.versionId)],
    ['the seed lock', (k: WorkspaceKey) => `static-baseline-seed:${JSON.stringify([k.landscapeId, k.versionId])}`],
  ] as const)('%s held elsewhere: contended, and nothing is written', async (_label, lockKey) => {
    const world = await live()
    const holder = await database.pool.connect()
    try {
      await ready(world)
      const before = await worldOf()
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey(key)])
      expect((await apply(world)).outcome).toBe('contended')
      expect(await worldOf()).toEqual(before)
    } finally {
      await holder.query('SELECT pg_advisory_unlock_all()').catch(() => undefined)
      holder.release()
      await world.stop()
    }
  }, 120_000)

  it('the lifecycle lock held (a promotion or demotion): contended, and nothing is written', async () => {
    const world = await live()
    try {
      await ready(world)
      const before = await worldOf()
      const lifecycle = await acquireLifecycleApplyLock(database.pool, key)
      try {
        expect(lifecycle, 'control: the lock is ours').not.toBeNull()
        expect((await apply(world)).outcome).toBe('contended')
      } finally {
        await releaseLifecycleApplyLock(lifecycle, key)
      }
      expect(await worldOf()).toEqual(before)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('a plan that moved before the locks were taken: plan-moved, and nothing is written', async () => {
    const world = await live()
    try {
      const listed = await ready(world)
      const before = await worldOf()
      const result = await apply(world, {
        onPhase: async (phase) => {
          if (phase !== 'planned') return
          await database.pool.query(
            `UPDATE read_model_static_document_queue SET revision = revision + 1
              WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, listed[0]])
        },
      })
      expect(result.outcome).toBe('plan-moved')
      await database.pool.query(
        `UPDATE read_model_static_document_queue SET revision = revision - 1
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, listed[0]])
      expect(await worldOf()).toEqual(before)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('without a `complete` verdict on the current seed: not-ready, and nothing is written', async () => {
    const world = await live()
    try {
      await age(world)
      expect((await seedStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('seeded')
      const before = await worldOf()
      expect((await apply(world)).outcome).toBe('not-ready')
      expect(await worldOf()).toEqual(before)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('a cell that does not hold the workspace: not-owned, and nothing is written', async () => {
    const world = await live()
    try {
      await ready(world)
      const before = await worldOf()
      expect((await apply(world, { staticFence: () => null })).outcome).toBe('not-owned')
      expect(await worldOf()).toEqual(before)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('the lock stream of an applied pass: every key registered, every edge a TRY in a registered order, nothing taken inside a projection transaction', async () => {
    const world = await live()
    try {
      await ready(world)
      type Call = LockEdgeCall & { connection: number }
      const calls: Call[] = []
      let connections = 0
      const record = (connection: number, sql: unknown, params: unknown) => {
        const text = typeof sql === 'string' ? sql : String((sql as { text?: unknown })?.text ?? '')
        calls.push({ sql: text, params: Array.isArray(params) ? params : [], connection })
      }
      const pool = database.pool
      const recording = {
        query: (sql: unknown, params?: unknown) => {
          record(0, sql, params)
          return (pool.query as (s: unknown, p?: unknown) => Promise<unknown>)(sql, params)
        },
        connect: async () => {
          const client = await pool.connect()
          const id = ++connections
          const query = client.query.bind(client) as (s: unknown, p?: unknown) => Promise<unknown>
          ;(client as unknown as { query: unknown }).query = (sql: unknown, params?: unknown) => {
            record(id, sql, params)
            return query(sql, params)
          }
          const release = client.release.bind(client)
          ;(client as unknown as { release: unknown }).release = (error?: Error | boolean) => {
            ;(client as unknown as { query: unknown }).query = query
            return release(error as Error | undefined)
          }
          return client
        },
      } as unknown as pg.Pool
      const result = await applyStaticBaselineCompaction({
        db: recording, storage, repo: world.repo, workspace: key,
        staticFence: () => world.internal.modelEpochFence(key), sealedAt: 3, minSealed: 2,
      })
      expect(result.outcome).toBe('applied')
      const stream = calls.map(({ sql, params }) => ({ sql, params }))
      // LIVENESS: the stream holds the four keys, the lifecycle try and the commit.
      for (const prefix of ['overlay-rotation:', 'model-epoch:', 'static-baseline-seed:']) {
        expect(calls.some((call) => call.sql.includes('pg_try_advisory_lock(') && String(call.params[0]).startsWith(prefix)), prefix).toBe(true)
      }
      expect(calls.some((call) => call.sql.includes('INSERT INTO read_model_static_baseline_folds'))).toBe(true)
      expect(unknownAdvisoryKeys(stream)).toEqual([])
      expect(modelEpochRotationEdges(stream).violations).toEqual([])
      const lifecycle = lifecycleRotationEdges(stream)
      expect(lifecycle.edges.length, 'anti-void: the rotation→lifecycle edge is seen').toBeGreaterThan(0)
      expect(lifecycle.violations).toEqual([])
      const byConnection = new Map<number, LockEdgeCall[]>()
      for (const call of calls) {
        if (call.connection === 0) continue
        byConnection.set(call.connection, [...(byConnection.get(call.connection) ?? []), { sql: call.sql, params: call.params }])
      }
      for (const connectionStream of byConnection.values()) expect(projectionInboundEdges(connectionStream)).toEqual([])
      // No call of the pass blocks on an advisory key.
      expect(calls.filter((call) => /pg_advisory_lock\(|pg_advisory_xact_lock\(/.test(call.sql))).toEqual([])
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('architect lens BA1: a P segment a degenerate peer republished EMPTY is folded from what is SERVED, and nothing served moves', async () => {
    const world = await live()
    try {
      const listed = await ready(world)
      // Objects 1 and 2 and brand-new live in the first retired head only.
      const only = [plan.objectAt(1).id, plan.objectAt(2).id, 'brand-new']
      const segment = await world.find<{ objects: Record<string, Json> }>(`automerge:${listed[0]}`)
      segment.change((doc) => { for (const mapKey of Object.keys(doc.objects)) delete doc.objects[mapKey] })
      await world.settle()
      expect(Object.keys(segment.doc()!.objects), 'control: the segment document is empty').toEqual([])
      const before = await served()
      for (const id of only) expect(before[`ro_objects:${id}`], `control: ${id} is still served`).toBeDefined()

      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      expect(result.folded.object).toContain(listed[0])
      expect(await served(), 'nothing a user sees moved').toEqual(before)
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
      expect(await coldBuildEqual()).toBe('equal')
      await world.settle()
      expect(await served(), 'nor after the next projection, P unlisted').toEqual(before)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('correctness lens B1: a try-lock granted but answered as a throw (a ceiling) never leaves a pooled session holding a key', async () => {
    const world = await live()
    try {
      await ready(world)
      const connectionKey = overlayRotationLockKey(key.landscapeId, key.versionId, 'connection')
      const pool = database.pool
      const flaky = {
        query: pool.query.bind(pool),
        connect: async () => {
          const client = await pool.connect()
          const query = client.query.bind(client) as (s: unknown, p?: unknown) => Promise<unknown>
          ;(client as unknown as { query: unknown }).query = async (sql: unknown, params?: unknown) => {
            const answer = await query(sql, params)
            if (typeof sql === 'string' && sql.includes('pg_try_advisory_lock(') && Array.isArray(params) && params[0] === connectionKey) {
              throw new Error('pg_try_advisory_lock did not answer within the ceiling (simulated: the lock WAS granted)')
            }
            return answer
          }
          const release = client.release.bind(client)
          ;(client as unknown as { release: unknown }).release = (error?: Error | boolean) => {
            ;(client as unknown as { query: unknown }).query = query
            return release(error as Error | undefined)
          }
          return client
        },
      } as unknown as pg.Pool
      await expect(applyStaticBaselineCompaction({
        db: flaky, storage, repo: world.repo, workspace: key,
        staticFence: () => world.internal.modelEpochFence(key), sealedAt: 3, minSealed: 2,
      })).rejects.toThrow(/simulated/)
      // From OUTSIDE the pool (a pooled session would be granted its own key
      // again): every key of the pass is free.
      const outside = new pg.Client({ connectionString: CONNECTION })
      await outside.connect()
      try {
        for (const lockKey of [overlayRotationLockKey(key.landscapeId, key.versionId, 'object'), connectionKey,
          modelEpochLockKey(key.landscapeId, key.versionId)]) {
          // `release(error)` ends the destroyed session without awaiting it:
          // the backend's exit may lag by a few ms (correctness lens, round 2).
          let locked = false
          for (let attempt = 0; attempt < 40 && !locked; attempt += 1) {
            if (attempt) await new Promise((resolve) => setTimeout(resolve, 50))
            const { rows } = await outside.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [lockKey])
            locked = rows[0]!.locked
          }
          expect(locked, `${lockKey} is free within 2 s`).toBe(true)
          await outside.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey])
        }
      } finally {
        await outside.end()
      }
    } finally {
      await world.stop()
    }
  }, 120_000)

  // ── The QA lens of step 4 (its own mutants M6, M10, M13, M15, M17, M19 survived the suite) ──
  it('QA lens, step 4 — QA4-1 report mode (recoverOnly) with no fold owed: nothing-to-compact, and nothing is written', async () => {
    const world = await live()
    try {
      await ready(world)
      const before = await worldOf()
      expect((await apply(world, { recoverOnly: true })).outcome).toBe('nothing-to-compact')
      expect(await worldOf()).toEqual(before)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('QA lens, step 4 — QA4-2 a created base that is NOT durable: the pass refuses before the commit', async () => {
    const world = await live()
    const blackHole = {
      load: (k: never) => storage.load(k), loadRange: (k: never) => storage.loadRange(k),
      save: async () => undefined, remove: async () => undefined, removeRange: async () => undefined,
    } as unknown as PostgresStorageAdapter
    const lossy = new Repo({ storage: blackHole, network: [], saveDebounceRate: 0 })
    try {
      await ready(world)
      await expect(apply(world, { repo: lossy, resolveTimeoutMs: 5_000 })).rejects.toThrow()
      expect(await q(`SELECT state FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2`)).toEqual([])
      expect([...(await allowList()).values()].filter((kind) => kind.startsWith('superseded'))).toEqual([])
    } finally {
      await lossy.shutdown().catch(() => undefined)
      await world.stop()
    }
  }, 120_000)

  it('QA lens, step 4 — QA4-3 two folds in a row: the SEED value stays the merge base, and a third pass has nothing to do', async () => {
    const world = await live()
    try {
      await ready(world)
      expect((await apply(world)).outcome).toBe('applied')
      const meta = await metaOf(world)
      for (let round = 0; round < 3; round += 1) {
        const headUrl = readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!
        const head = await world.find<{ objects: Record<string, Json> }>(headUrl)
        head.change((doc) => {
          for (const at of [0, round * 2 + 1, round * 2 + 2]) {
            const object = plan.objectAt(at)
            doc.objects[object.id] = JSON.parse(JSON.stringify({ ...object, name: `Second ${round}` }))
          }
        })
        await world.settle()
        await world.internal.rotateOverlayHead(world.internal.descriptors.get(headUrl.slice('automerge:'.length))!, 'object')
        await world.settle()
      }
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
      expect((await report()).outcome, 'control: a second plan').toBe('planned')
      await world.settle()
      const before = await served()
      expect((await apply(world)).outcome).toBe('applied')
      const [kept] = await q<{ served: string; seeded: string }>(
        `SELECT data->>'name' AS served, seed_data->>'name' AS seeded FROM read_model_static_baseline_entities
          WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
        [key.landscapeId, key.versionId, plan.objectAt(0).id])
      expect(kept).toEqual({ served: 'Second 2', seeded: plan.objectAt(0).name })
      await world.settle()
      expect(await coldBuildEqual()).toBe('equal')
      expect(await served()).toEqual(before)
      expect((await apply(world)).outcome).toBe('nothing-to-compact')
    } finally {
      await world.stop()
    }
  }, 240_000)

  it('QA lens, step 4 — QA4-4 CONNECTIONS in P: folded, nothing served moves, a stale write to a superseded connection base keeps the folded label', async () => {
    const world = await live()
    try {
      await age(world)
      const meta = await metaOf(world)
      for (let round = 0; round < 3; round += 1) {
        const headUrl = readMetaUrl(meta.doc() as never, 'editsConnectionShardUrl')!
        const head = await world.find<{ connections: Record<string, Json> }>(headUrl)
        head.change((doc) => {
          if (!doc.connections) doc.connections = {}
          for (const at of [0, round * 2 + 1, round * 2 + 2]) {
            const connection = plan.connectionAt(at)
            doc.connections[connection.id] = JSON.parse(JSON.stringify({ ...connection, label: `CRound ${round}` }))
          }
        })
        await world.settle()
        await world.internal.rotateOverlayHead(world.internal.descriptors.get(headUrl.slice('automerge:'.length))!, 'connection')
        await world.settle()
      }
      expect((await seedStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('seeded')
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
      const planned = await report()
      expect(planned.outcome).toBe('planned')
      expect(planned.connection?.prefix?.length ?? 0, 'control: connection segments in P').toBeGreaterThan(0)
      await world.settle()
      const target = plan.connectionAt(1) // CRound 0 only
      let holder: { id: string; stale: A.Doc<{ connections: Record<string, Json> }>; mapKey: string } | null = null
      for (const [id, kind] of await allowList()) {
        if (kind !== 'connection-base') continue
        const doc = (await world.find<{ connections: Record<string, Json> }>(`automerge:${id}`)).doc()!
        const mapKey = Object.keys(doc.connections ?? {}).find((k) => doc.connections[k]?.id === target.id)
        if (mapKey) holder = { id, stale: A.clone(doc), mapKey }
      }
      expect(holder, 'control: a connection base holds it').not.toBeNull()
      const before = await served()
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      expect(result.folded.connection.length).toBeGreaterThan(0)
      expect((await allowList()).get(holder!.id)).toBe('superseded-connection-base')
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
      expect(await coldBuildEqual()).toBe('equal')
      await world.settle()
      expect(await served()).toEqual(before)
      const edited = A.change(holder!.stale, (doc) => { doc.connections[holder!.mapKey]!.status = 'down' })
      await fencedWrite(world, holder!.id, holder!.stale as A.Doc<unknown>, edited as A.Doc<unknown>)
      const [row] = await q<{ label: string; status: string }>(
        `SELECT label, data->>'status' AS status FROM ro_connections WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
        [key.landscapeId, key.versionId, target.id])
      expect(row).toEqual({ label: 'CRound 0', status: 'down' })
    } finally {
      await world.stop()
    }
  }, 240_000)

  it('QA lens, step 4 — QA4-5 a reseed of the same mark after a fold keeps seed_data: the merge base stays the value the fold kept (schema.ts)', async () => {
    const world = await live()
    try {
      await ready(world)
      expect((await apply(world)).outcome).toBe('applied')
      expect((await seedStaticBaseline({ db: database.pool, storage, workspace: key, reseed: true })).outcome).toBe('seeded')
      const [kept] = await q<{ served: string; seeded: string }>(
        `SELECT data->>'name' AS served, seed_data->>'name' AS seeded FROM read_model_static_baseline_entities
          WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
        [key.landscapeId, key.versionId, plan.objectAt(0).id])
      expect(kept, 'the reseed upserts `data` and leaves `seed_data`').toEqual({ served: 'Round 2', seeded: plan.objectAt(0).name })
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('QA lens, step 4 — QA4-7 a BORN-SUMMARY ModelMeta (its lists name no base): the fold appends no base document to it (N2)', async () => {
    const world = await live()
    try {
      const meta = await metaOf(world)
      const bases = new Set([...(await allowList())].filter(([, kind]) => kind === 'object-base').map(([id]) => `automerge:${id}`))
      meta.change((doc) => {
        const shards = readMetaUrls(doc as never, 'objectShardUrls') ?? []
        writeMetaUrls(doc as never, 'objectShardUrls', shards.filter((url) => !bases.has(url)))
      })
      await world.settle()
      expect((readMetaUrls(meta.doc() as never, 'objectShardUrls') ?? []).filter((url) => bases.has(url)), 'control: no base named').toEqual([])
      await ready(world)
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      expect(result.added.length, 'control: a new base was created').toBeGreaterThan(0)
      const after = new Set([...(await allowList())].filter(([, kind]) => kind === 'object-base').map(([id]) => `automerge:${id}`))
      expect((readMetaUrls((await metaOf(world)).doc() as never, 'objectShardUrls') ?? []).filter((url) => after.has(url))).toEqual([])
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('QA lens, step 4 — QA4-6 the plan digest moved under the locks while still planned (a reseed): plan-moved, nothing folded', async () => {
    const world = await live()
    try {
      await ready(world)
      const result = await apply(world, {
        onPhase: async (phase) => {
          if (phase !== 'planned') return
          expect((await seedStaticBaseline({ db: database.pool, storage, workspace: key, reseed: true })).outcome).toBe('seeded')
          expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
        },
      })
      expect(result.outcome).toBe('plan-moved')
      expect(await q(`SELECT 1 FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2`)).toEqual([])
    } finally {
      await world.stop()
    }
  }, 120_000)

  // ── QA lens, round 2 (QA5) ──
  const baseValue = async (world: Live, ids: string[], entityId: string, field: 'objects' | 'connections' = 'objects') => {
    for (const id of ids) {
      const doc = (await world.find<Record<string, Record<string, Json>>>(`automerge:${id}`)).doc()!
      const found = Object.values(doc[field] ?? {}).find((value) => value.id === entityId)
      if (found) return found
    }
    return undefined
  }

  it('QA5-S1 a P segment document that differs from its snapshot on ONE field (a late write): the served value holds, and the base gets the SNAPSHOT value', async () => {
    const world = await live()
    try {
      const listed = await ready(world)
      const object = plan.objectAt(2) // Round 0 only, in listed[0]
      const segment = await world.find<{ objects: Record<string, Json> }>(`automerge:${listed[0]}`)
      segment.change((doc) => { doc.objects[object.id]!.description = 'late, lost' })
      await world.settle()
      const [snap] = await q<{ d: string | null }>(
        `SELECT last_projected_snapshot->$3->>'description' AS d FROM read_model_overlay_segments
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = $4`, [key.landscapeId, key.versionId, object.id, listed[0]])
      expect(snap?.d, 'control: the snapshot holds the entity').toEqual(expect.any(String))
      expect(snap?.d, 'control: the snapshot did not take the late field').not.toBe('late, lost')
      expect(await row(object.id), 'control: the late write is forwarded into the head and served').toEqual({ name: 'Round 0', description: 'late, lost' })
      expect((await report()).outcome, 'control: still planned').toBe('planned')
      const before = await served()
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      expect(await served(), 'nothing a user sees moved').toEqual(before)
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
      expect(await coldBuildEqual()).toBe('equal')
      const inBase = await baseValue(world, [...result.rewritten.map((r) => r.to), ...result.added], object.id)
      expect(inBase?.description, 'the base holds the snapshot value, not the document value').toBe(snap?.d ?? undefined)
      await world.settle()
      expect(await served(), 'nor after the next projection').toEqual(before)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('QA5-S2 a CONNECTION segment of P republished EMPTY: folded from what is served, nothing served moves', async () => {
    const world = await live()
    try {
      await age(world)
      const meta = await metaOf(world)
      for (let round = 0; round < 3; round += 1) {
        const headUrl = readMetaUrl(meta.doc() as never, 'editsConnectionShardUrl')!
        const head = await world.find<{ connections: Record<string, Json> }>(headUrl)
        head.change((doc) => {
          if (!doc.connections) doc.connections = {}
          for (const at of [0, round * 2 + 1, round * 2 + 2]) {
            const connection = plan.connectionAt(at)
            doc.connections[connection.id] = JSON.parse(JSON.stringify({ ...connection, label: `CRound ${round}` }))
          }
        })
        await world.settle()
        await world.internal.rotateOverlayHead(world.internal.descriptors.get(headUrl.slice('automerge:'.length))!, 'connection')
        await world.settle()
      }
      const listedConnections = (readMetaUrls(meta.doc() as never, 'editsConnectionShardUrls') ?? []).map((url) => url.slice('automerge:'.length))
      const segment = await world.find<{ connections: Record<string, Json> }>(`automerge:${listedConnections[0]}`)
      segment.change((doc) => { for (const mapKey of Object.keys(doc.connections)) delete doc.connections[mapKey] })
      await world.settle()
      expect(Object.keys(segment.doc()!.connections), 'control: empty').toEqual([])
      expect((await seedStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('seeded')
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
      const planned = await report()
      expect(planned.outcome).toBe('planned')
      expect(planned.connection?.prefix ?? [], 'control: the emptied segment is in P').toContain(listedConnections[0])
      await world.settle()
      const before = await served()
      const target = plan.connectionAt(1)
      expect(before[`ro_connections:${target.id}`], 'control: still served').toBeDefined()
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      expect(await served()).toEqual(before)
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
      expect(await coldBuildEqual()).toBe('equal')
      await world.settle()
      expect(await served(), 'nor after the next projection').toEqual(before)
    } finally {
      await world.stop()
    }
  }, 240_000)

  it('QA5-S3 typed values survive: a Date, a Date-like string and nested arrays of objects with keys jsonb reorders', async () => {
    const world = await live()
    try {
      const meta = await metaOf(world)
      const headUrl = readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!
      const head = await world.find<{ objects: Record<string, Json> }>(headUrl)
      head.change((doc) => {
        doc.objects['typed-1'] = {
          ...JSON.parse(JSON.stringify({ ...plan.objectAt(9), id: 'typed-1', name: 'Typed' })),
          when: '2026-12-11T10:00:00.000Z',
          stamp: new Date('2026-12-11T10:00:00.000Z'),
          nested: [[1, [2, 3]], [{ b: 1, aa: { zz: 1, c: [{ dd: 1, e: 2 }] } }]],
        }
      })
      await world.settle()
      const listed = await ready(world)
      expect((await report()).object.prefix, 'control: typed-1 is in P').toContain(listed[0])
      const before = await served()
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      expect(await served(), 'nothing a user sees moved').toEqual(before)
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
      expect(await coldBuildEqual()).toBe('equal')
      const inBase = await baseValue(world, result.added, 'typed-1')
      expect(inBase, 'a new base holds typed-1').toBeDefined()
      expect(inBase!.when).toBe('2026-12-11T10:00:00.000Z')
      expect(inBase!.stamp, 'the timestamp datatype is kept').toBeInstanceOf(Date)
      expect(inBase!.nested).toEqual([[1, [2, 3]], [{ b: 1, aa: { zz: 1, c: [{ dd: 1, e: 2 }] } }]])
      await world.settle()
      expect(await served(), 'nor after the next projection').toEqual(before)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('QA5-K1 a folded segment re-projected between the read and the commit: plan-moved, nothing committed', async () => {
    const world = await live()
    try {
      const listed = await ready(world)
      const result = await apply(world, {
        onPhase: async (phase) => {
          if (phase !== 'created') return
          await database.pool.query(
            `UPDATE read_model_overlay_segments SET last_projected_revision = last_projected_revision + 1
              WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, listed[0]])
        },
      })
      expect(result.outcome).toBe('plan-moved')
      expect(await q(`SELECT 1 FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2`)).toEqual([])
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('QA5-K2 a recovered fold records its reason in the run row', async () => {
    const world = await live()
    try {
      await ready(world)
      const crash = new Error('crash at committed')
      await expect(apply(world, { onPhase: (at) => { if (at === 'committed') throw crash } })).rejects.toBe(crash)
      expect((await apply(world, { recoverOnly: true })).outcome).toBe('recovered')
      const [recorded] = await q<{ reason: string | null }>(
        `SELECT reason FROM read_model_static_compaction_runs WHERE landscape_id = $1 AND version_id = $2`)
      expect(recorded?.reason).toBe('finished an interrupted fold')
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('QA5-K3 two entities of P under ONE map key in a new base: blocked, nothing committed', async () => {
    const world = await live()
    try {
      const meta = await metaOf(world)
      for (let round = 0; round < 3; round += 1) {
        const headUrl = readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!
        const head = await world.find<{ objects: Record<string, Json> }>(headUrl)
        head.change((doc) => {
          for (const at of [0, round * 2 + 1, round * 2 + 2]) {
            const object = plan.objectAt(at)
            doc.objects[object.id] = JSON.parse(JSON.stringify({ ...object, name: `Round ${round}` }))
          }
          if (round < 2) doc.objects.clash = JSON.parse(JSON.stringify({ ...plan.objectAt(9), id: `clash-${round}`, name: `Clash ${round}` }))
        })
        await world.settle()
        await world.internal.rotateOverlayHead(world.internal.descriptors.get(headUrl.slice('automerge:'.length))!, 'object')
        await world.settle()
      }
      expect((await seedStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('seeded')
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
      expect((await report()).outcome, 'control: the plan').toBe('planned')
      await world.settle()
      const result = await apply(world)
      expect(result.outcome).toBe('blocked')
      expect(await q(`SELECT 1 FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2`)).toEqual([])
    } finally {
      await world.stop()
    }
  }, 120_000)

  // ── QA lens, round 3 (QA6) ──
  it('QA6-I1 the lock session lost during the build: inconclusive BEFORE the commit, nothing committed', async () => {
    const world = await live()
    try {
      await ready(world)
      const pool = database.pool
      let lockSession: pg.PoolClient | null = null
      const watching = {
        query: pool.query.bind(pool),
        connect: async () => {
          const client = await pool.connect()
          lockSession ??= client // the first connection is withTryKeys' session
          return client
        },
      } as unknown as pg.Pool
      const result = await applyStaticBaselineCompaction({
        db: watching, storage, repo: world.repo, workspace: key,
        staticFence: () => world.internal.modelEpochFence(key), sealedAt: 3, minSealed: 2,
        onPhase: (phase) => { if (phase === 'created') lockSession!.emit('error', new Error('terminating connection (simulated)')) },
      })
      expect(result.outcome).toBe('inconclusive')
      expect(result.reason).toMatch(/lost before the commit/)
      expect(await q(`SELECT 1 FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2`)).toEqual([])
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('QA6-I3 a segment PROJECTED empty (revision > 0, {}) that took a late write after it retired: still folded, nothing served moves', async () => {
    const world = await live()
    try {
      const meta = await metaOf(world)
      const firstUrl = readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!
      const firstId = firstUrl.slice('automerge:'.length)
      const first = await world.find<{ objects: Record<string, Json> }>(firstUrl)
      first.change((doc) => { doc.objects['tmp-x'] = JSON.parse(JSON.stringify({ ...plan.objectAt(9), id: 'tmp-x', name: 'Tmp' })) })
      await world.settle()
      first.change((doc) => { delete doc.objects['tmp-x'] })
      await world.settle()
      await world.internal.rotateOverlayHead(world.internal.descriptors.get(firstId)!, 'object')
      await world.settle()
      await ready(world)
      const [row0] = await q<{ revision: number; empty: boolean }>(
        `SELECT last_projected_revision AS revision, last_projected_snapshot = '{}'::jsonb AS empty FROM read_model_overlay_segments
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, firstId])
      expect(row0, 'control: projected, and empty').toMatchObject({ empty: true })
      expect(Number(row0!.revision), 'control: projected').toBeGreaterThan(0)
      // A late write into the retired segment: forwarded to the head, acknowledged.
      first.change((doc) => { doc.objects['late-y'] = JSON.parse(JSON.stringify({ ...plan.objectAt(9), id: 'late-y', name: 'Late Y' })) })
      await world.settle()
      const planned = await report()
      expect(planned.outcome, 'control: the plan').toBe('planned')
      expect(planned.object.prefix, 'control: the segment is in P').toContain(firstId)
      await world.settle()
      const before = await served()
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      expect(await served()).toEqual(before)
      await world.settle()
      expect(await served()).toEqual(before)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('QA6-I2 a never-projected EMPTY segment in P whose document is written before the fold reads it: plan-moved', async () => {
    const world = await live()
    const writer = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [], saveDebounceRate: 0 })
    try {
      // The first head, rotated out empty: its row stays at revision 0, '{}'.
      const meta = await metaOf(world)
      const firstUrl = readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!
      const firstId = firstUrl.slice('automerge:'.length)
      await world.internal.rotateOverlayHead(world.internal.descriptors.get(firstId)!, 'object')
      await world.settle()
      await ready(world)
      const [row0] = await q<{ never: boolean }>(
        `SELECT (last_projected_revision = 0 AND last_projected_snapshot = '{}'::jsonb) AS never FROM read_model_overlay_segments
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, firstId])
      expect(row0?.never, 'control: never projected').toBe(true)
      expect((await report()).object.prefix, 'control: the empty segment is in P').toContain(firstId)
      const pool = database.pool
      let written = false
      const racing = {
        query: async (sql: unknown, params?: unknown) => {
          if (!written && typeof sql === 'string' && sql.includes('AS never_projected')) {
            written = true
            const handle = await writer.find<{ objects?: Record<string, Json> }>(firstUrl as AutomergeUrl)
            await handle.whenReady()
            handle.change((doc) => {
              if (!doc.objects) doc.objects = {}
              doc.objects['late-x'] = JSON.parse(JSON.stringify({ ...plan.objectAt(9), id: 'late-x', name: 'Late' }))
            })
            await writer.flush()
          }
          return (pool.query as (s: unknown, p?: unknown) => Promise<unknown>)(sql, params)
        },
        connect: pool.connect.bind(pool),
      } as unknown as pg.Pool
      const result = await applyStaticBaselineCompaction({
        db: racing, storage, repo: world.repo, workspace: key,
        staticFence: () => world.internal.modelEpochFence(key), sealedAt: 3, minSealed: 2,
      })
      expect(written, 'control: the race was run').toBe(true)
      expect(result.outcome).toBe('plan-moved')
      expect(result.reason).toMatch(/never projected/)
      expect(await q(`SELECT 1 FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2`)).toEqual([])
    } finally {
      await writer.shutdown().catch(() => undefined)
      await world.stop()
    }
  }, 120_000)

  // ── QA lens, round 4 (QA7) ──
  it('QA7-I4 the lock session lost INSIDE the step-6 transaction, after its last write: rolled back, inconclusive, nothing committed', async () => {
    const world = await live()
    try {
      await ready(world)
      const pool = database.pool
      let lockSession: pg.PoolClient | null = null
      let emitted = false
      const watching = {
        query: pool.query.bind(pool),
        connect: async () => {
          const client = await pool.connect()
          lockSession ??= client // the first connection is withTryKeys' session
          const query = client.query.bind(client) as (s: unknown, p?: unknown) => Promise<unknown>
          ;(client as unknown as { query: unknown }).query = async (sql: unknown, params?: unknown) => {
            const answer = await query(sql, params)
            if (!emitted && typeof sql === 'string' && sql.includes('INSERT INTO read_model_static_baseline_folds')) {
              emitted = true
              lockSession!.emit('error', new Error('terminating connection (simulated, inside the transaction)'))
            }
            return answer
          }
          const release = client.release.bind(client)
          ;(client as unknown as { release: unknown }).release = (error?: Error | boolean) => {
            ;(client as unknown as { query: unknown }).query = query
            return release(error as Error | undefined)
          }
          return client
        },
      } as unknown as pg.Pool
      const result = await applyStaticBaselineCompaction({
        db: watching, storage, repo: world.repo, workspace: key,
        staticFence: () => world.internal.modelEpochFence(key), sealedAt: 3, minSealed: 2,
      })
      expect(emitted, 'control: the loss was injected inside the transaction').toBe(true)
      expect(result.outcome).toBe('inconclusive')
      expect(result.reason).toMatch(/lost before the commit/)
      expect(await q(`SELECT 1 FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2`)).toEqual([])
      expect([...(await allowList()).values()].filter((kind) => kind.startsWith('superseded'))).toEqual([])
    } finally {
      await world.stop()
    }
  }, 120_000)
})
