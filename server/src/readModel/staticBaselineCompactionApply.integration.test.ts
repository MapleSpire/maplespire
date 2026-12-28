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
import { randomBytes } from 'node:crypto'
import * as A from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle, type DocumentId } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { readMetaUrl, readMetaUrls, writeMetaUrls } from '../modelMetaUrls.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE } from '../performanceSeed/types.js'
import type { PerformanceWorkspaceResult } from '../performanceSeed/workspace.js'
import { createSeededWorkspaceRoot } from '../testing/seededWorkspace.js'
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
import { runStaticPlaneReaper } from './staticPlaneReaper.js'
import { ensureMaintenanceSchema } from '../maintenance/schema.js'
import { gcOrphanedDocs } from '../gc.js'
import { acknowledgeDurableHeads } from '../durableHeads.js'
import { storageDurableHeads } from './modelEpochStore.js'
import type { WorkspaceKey } from './projector.js'
import { AutomergeResidencyLeases } from '../automergeResidency.js'
import { STATIC_COMPACTION_MEMORY_MODEL, estimateStaticCompactionMemory, type CompactionMemoryUsage } from './staticCompactionMemory.js'
import { cachedHandles } from '../automergeRepoCompat.js'
import { OVERLAY_CLEAR_MESSAGE } from './overlayClearRematerialize.js'
import { insertOverrides, listDuplicateOverrides } from './modelEpochOverrides.js'

/** the release as index.ts wires it (the residency's `evict`), and
 * room enough that the memory guard never refuses here: the guard's own
 * cases are below and in `staticCompactionMemory.test.ts`. */
const releaseThrough = (repo: Repo) => {
  const residency = new AutomergeResidencyLeases(repo)
  return (documentId: string, handle: DocHandle<unknown>) => residency.evict(documentId, handle)
}
const roomy = (): CompactionMemoryUsage => ({ wasmBytes: 0, heapUsedBytes: 0, heapLimitBytes: 64 * 1024 ** 3 })

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-compaction-apply'
type Json = Record<string, unknown>

interface Internal {
  reloadDescriptors(): Promise<void>
  project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
  rotateOverlayHead(descriptor: Record<string, unknown>, kind: 'object' | 'connection'): Promise<void>
  descriptors: Map<string, Record<string, unknown>>
  docRuns: Map<string, { running: boolean; timer?: unknown; handle?: DocHandle<unknown>; run?: Promise<void> }>
  trigger(descriptor: Record<string, unknown>, handle: DocHandle<unknown>, immediate: boolean): Promise<void> | undefined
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
    // Step 5: what GC reads.
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS landscape_versions (
      id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, label TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'named', manifest JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await ensureMaintenanceSchema(database.pool)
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
    seeded = await createSeededWorkspaceRoot(storage, plan, { modelShardSize: 200, registryShardSize: 4 })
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
    /** Runs now the passes the projector armed for later, and waits for those
     * in flight. An overlay pass is held back 500 ms to group changes, and it
     * writes its segment row even when the queue owes nothing any more: an
     * empty queue alone is not quiet. */
    const finishPasses = async (): Promise<boolean> => {
      const owed = [...internal.docRuns].filter(([, run]) => run.running || run.timer)
      for (const [documentId, run] of owed) {
        const descriptor = internal.descriptors.get(documentId)
        if (run.running) await run.run
        else if (descriptor && run.handle) await internal.trigger(descriptor, run.handle, true)
      }
      return owed.length > 0
    }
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
        if (!rows.length) { quiet = await finishPasses() ? 0 : quiet + 1; continue }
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
   * new object in the first), then the head. Every write projected. `time`:
   * the second its FIRST round is dated, one more for each round after; the
   * clock's own by default. */
  async function age(world: Live, time?: number): Promise<string[]> {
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
      }, time === undefined ? {} : { time: time + round })
      await world.settle()
      await world.internal.rotateOverlayHead(world.internal.descriptors.get(headUrl.slice('automerge:'.length))!, 'object')
      await world.settle()
    }
    return (readMetaUrls(meta.doc() as never, 'editsObjectShardUrls') ?? []).map((url) => url.slice('automerge:'.length))
  }

  /** Aged, seeded and witnessed `complete`: what the pass requires. */
  async function ready(world: Live, time?: number): Promise<string[]> {
    const listed = await age(world, time)
    expect((await seedStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('seeded')
    expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
    expect((await report()).outcome, 'control: the plan').toBe('planned')
    // Quiet: the projector's own background writes are not the pass's.
    await world.settle()
    return listed
  }

  const apply = (world: Live, extra: Partial<StaticCompactionApplyOptions> = {}) => applyStaticBaselineCompaction({
    db: database.pool, storage, repo: world.repo, workspace: key,
    staticFence: () => world.internal.modelEpochFence(key), release: releaseThrough(world.repo), memoryUsage: roomy, instanceId: 'cell-a', sealedAt: 3, minSealed: 2, ...extra,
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

  // ── exit (2) of the static-plane ageing work: the dismissal rule and the clear-scan rule on the static plane (design §5 item 10) ──
  //
  // On the ORDINARY plane the compaction CLEARS a folded overlay entry, and the
  // server re-materialises the offline edits that clear erased: the clear-scan rule says from
  // which point a segment is scanned for them, the dismissal rule that a write she declined is
  // never written back. The STATIC fold clears nothing: P's segments keep their
  // content and their kind, and `forwardHistoricalOverlay` carries a late write
  // into them. "the dismissal rule and the clear-scan rule apply as they stand" is therefore pinned here as
  // what the user can observe on THIS fixture, a born-summary workspace:
  // nothing she wrote is lost to the static fold however late it arrives
  //, and nothing she declined
  // comes back. NOT covered here: a workspace PROMOTED from the ordinary
  // plane whose segments an ordinary clear erased before the promotion — the
  // ordinary repair steps aside once the workspace is static (correctness lens
  // B1, exit (2); see an internal measurement record).

  // Two entities of the oldest segment: one the seed also holds, and one BORN
  // in P (`brand-new`, no seed value). For the second the forward's merge base
  // can only be P's own projection: a fold that reclaimed P's snapshot would
  // lose her edit there and not on the seeded one (QA lens, mutant Q4).
  it.each([
    ['a seeded entity', () => plan.objectAt(2).id, 'Round 0'], // `Round 0` only: held by the oldest segment
    ['an entity born in P', () => 'brand-new', 'Brand new'],
  ] as const)('exit (2), the clear-scan rule on the static plane (%s): the fold clears nothing, so an edit made offline inside a P entry BEFORE the fold and received after it is served — and no scan starting point is owed', async (_which, idOf, name) => {
    const world = await live()
    try {
      const listed = await ready(world)
      const object = { id: idOf() }
      const segment = await world.find<{ objects: Record<string, Json> }>(`automerge:${listed[0]}`)
      // Marie's tab took the segment before the fold and edits it offline.
      const offline = A.change(A.clone(segment.doc()!, randomBytes(16).toString('hex')), (doc) => {
        doc.objects[object.id]!.description = 'Marie, offline across the fold'
      })
      const headsBefore = [...A.getHeads(segment.doc()!)].sort()

      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      expect(result.folded.object, 'control: the segment is in P').toContain(listed[0])

      for (const id of result.folded.object) {
        const doc = (await world.find<unknown>(`automerge:${id}`)).doc() as A.Doc<unknown>
        const clears = A.getAllChanges(doc).map((change) => A.decodeChange(change).message)
          .filter((message) => message === OVERLAY_CLEAR_MESSAGE)
        expect(clears, `no overlay clear in the folded segment ${id}`).toEqual([])
      }
      expect([...A.getHeads(segment.doc()!)].sort(), 'the fold wrote nothing into a folded segment').toEqual(headsBefore)
      expect(segment.doc()!.objects[object.id], 'its entry is still there').toBeDefined()
      expect(await q(`SELECT document_id FROM read_model_overlay_clear_scans WHERE landscape_id = $1 AND version_id = $2`),
        'nothing is cleared, so no first sighting is recorded and none can fail to be').toEqual([])

      // She reconnects: her change reaches the server after the fold.
      segment.update((doc) => A.merge(doc, offline))
      await world.settle()
      expect(await row(object.id), 'served: nothing she wrote was lost to the fold')
        .toEqual({ name, description: 'Marie, offline across the fold' })
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('exit (2), the dismissal rule on the static plane: a write she DECLINED is never written back by the fold, the value that beat it stays, and her later re-edit of the field is folded like any other', async () => {
    const world = await live()
    try {
      await ready(world)
      const object = plan.objectAt(1) // `Round 0` (another user's value) is served and folded
      const holder = await holderOf(world, object.id)
      expect(holder, 'control: a base holds the object').not.toBeNull()
      // An inherited epoch forward found her late rename beaten by the current
      // value (the field-merge rule); in the batch re-apply she UNCHECKED it (the re-apply rule).
      // The declined value lives ONLY in the override row: on this plane the
      // losing late write is stored in no document the fold reads (the fold
      // takes P from what is SERVED, `last_projected_snapshot`), so what this
      // pins is "the fold writes back only what is served" — the guard against
      // a future fold that re-materialises from the override rows the way the
      // ordinary pass does without honouring `dismissed` (mutant M4). The row
      // is shaped by `insertOverrides`; its target and its resolution (a raw
      // UPDATE, not `resolveOverrides`) are not read on this path.
      await insertOverrides(database.pool, key, [{
        journalId: 'journal-d75-static', sourceDoc: 'old-epoch-base', targetDoc: holder!.id,
        override: { target: ['objects', object.id, 'name'], late: 'Marie, declined', current: 'Round 0', reason: 'leaf' },
        currentHeadsAtForward: [], lateActors: ['marie-actor'],
      }])
      await q(`UPDATE read_model_model_epoch_overrides SET state = 'dismissed', batch_id = 'batch-d75', resolved_at = now(), resolved_by = 'marie'
        WHERE landscape_id = $1 AND version_id = $2 AND journal_id = 'journal-d75-static'`)
      const declined = 'Marie, declined'

      const first = await apply(world)
      expect(first.outcome).toBe('applied')
      await world.settle()
      expect((await row(object.id))?.name, 'served: the value that beat her write').toBe('Round 0')
      const [table] = await q<{ name: string }>(
        `SELECT data->>'name' AS name FROM read_model_static_baseline_entities
          WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
        [key.landscapeId, key.versionId, object.id])
      expect(table?.name, 'the baseline table').toBe('Round 0')
      for (const [id, kind] of await allowList()) {
        if (kind !== 'object-base' && kind !== 'object-overlay') continue
        const doc = (await world.find<{ objects?: Record<string, Json> }>(`automerge:${id}`)).doc()!
        for (const value of Object.values(doc.objects ?? {})) {
          if (value?.id === object.id) expect(value.name, `${kind} ${id} never holds the declined value`).not.toBe(declined)
        }
      }
      expect(await q(`SELECT state FROM read_model_model_epoch_overrides WHERE landscape_id = $1 AND version_id = $2 AND journal_id = 'journal-d75-static'`))
        .toEqual([{ state: 'dismissed' }])

      // Three new sealed segments (three entities each: `sealedAt`), `name`
      // set on the object in the oldest by `author`, then a fold.
      const meta = await metaOf(world)
      const tableName = async () => (await q<{ name: string }>(
        `SELECT data->>'name' AS name FROM read_model_static_baseline_entities
          WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
        [key.landscapeId, key.versionId, object.id]))[0]?.name
      let filler = 20
      const renameThenFold = async (name: string) => {
        for (let round = 0; round < 3; round += 1) {
          const headUrl = readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!
          const head = await world.find<{ objects: Record<string, Json> }>(headUrl)
          head.change((doc) => {
            if (round === 0) doc.objects[object.id] = JSON.parse(JSON.stringify({ ...object, name }))
            for (let n = 0; n < 3; n += 1, filler += 1) {
              const other = plan.objectAt(filler)
              doc.objects[other.id] = JSON.parse(JSON.stringify({ ...other, name: `Colleague ${filler}` }))
            }
          })
          await world.settle()
          await world.internal.rotateOverlayHead(world.internal.descriptors.get(headUrl.slice('automerge:'.length))!, 'object')
          await world.settle()
        }
        expect((await row(object.id))?.name, `control: ${name} is served`).toBe(name)
        expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
        expect((await report()).outcome, 'control: a fold is planned').toBe('planned')
        expect((await apply(world)).outcome).toBe('applied')
        await world.settle()
      }

      // third clause: a colleague's rename of the same field AFTER her
      // decline stays — the declined value does not cover it.
      await renameThenFold('Paul, after the decline')
      expect(await tableName(), 'the colleague\'s later value is folded').toBe('Paul, after the decline')
      expect((await row(object.id))?.name).toBe('Paul, after the decline')

      // The decline covers THAT write, not the field: her new rename is served
      // and the next fold carries it into the baseline.
      await renameThenFold('Marie, again')
      expect(await tableName(), 'her re-edit is folded').toBe('Marie, again')
      expect((await row(object.id))?.name).toBe('Marie, again')
    } finally {
      await world.stop()
    }
  }, 180_000)

  it.each([
    // `base-created` crashes after the FIRST base is claimed, durable
    // and released, with the others not yet built (the streamed order).
    ['built', 'apply'], ['base-created', 'apply'], ['created', 'apply'], ['committed', 'apply'], ['meta-changed', 'apply'],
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

  it('a base listed after the segments holds another value a user typed in the same second: offered before the fold, or no fold', async () => {
    const world = await live()
    try {
      const id = plan.objectAt(0).id
      const base = (await holderOf(world, id))!
      const handle = await world.find<{ objects: Record<string, Json> }>(`automerge:${base.id}`)
      // The first segment writes the same field in the SAME second: nothing says
      // which came last, so it is offered, whatever the later segments wrote. A second later they would win with no
      // message, and the clock would choose what this test sees.
      const time = Math.floor(Date.now() / 1000)
      handle.change((doc) => { doc.objects[base.mapKey]!.name = 'By the user' }, { time })
      await world.repo.flush()
      await ready(world, time)
      const meta = await metaOf(world)
      meta.change((doc) => { writeMetaUrls(doc, 'objectShardUrls', [...readMetaUrls(doc, 'objectShardUrls')!.filter((url) => url !== handle.url), handle.url]) })
      await world.settle()
      const offers = () => listDuplicateOverrides(database.pool, key)

      const before = await allowList()
      const refused = await apply(world, { staticFence: () => () => async () => { throw new Error('fence lost') } })
      expect(refused).toMatchObject({ outcome: 'contended', reason: expect.stringContaining('duplicate_repair_pending') })
      expect(await allowList()).toEqual(before)
      expect(await offers()).toEqual([])

      // A shard that lacks a part is not looked at: nothing is folded either.
      const ahead = A.change(A.change(A.clone(handle.doc()!), (doc) => { doc.objects[base.mapKey]!.status = 'one' }), (doc) => { doc.objects[base.mapKey]!.status = 'two' })
      const [first, second] = A.getChanges(handle.doc()!, ahead)
      handle.update((doc) => A.applyChanges(doc, [second!])[0])
      expect(await apply(world)).toMatchObject({ outcome: 'contended', reason: expect.stringContaining('documents with a part missing') })
      handle.update((doc) => A.applyChanges(doc, [first!])[0])
      await world.settle()

      const applied = await apply(world)
      expect(applied, String(applied.reason)).toMatchObject({ outcome: 'applied' })
      expect((await offers()).map((row) => [row.entityId, row.path.at(-1), row.lateValue])).toContainEqual([id, 'name', 'By the user'])
    } finally { await world.stop() }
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

  it('Owner decision: a pass that would not fit in this process: too-large BEFORE the locks, recorded for fsck, logged, nothing written', async () => {
    const world = await live()
    try {
      await ready(world)
      const before = await worldOf()
      const phases: StaticCompactionApplyPhase[] = []
      const lines: string[] = []
      // No wasm left past the margin: any planned fold is refused.
      const full = (): CompactionMemoryUsage => ({
        wasmBytes: STATIC_COMPACTION_MEMORY_MODEL.wasmCeilingBytes - STATIC_COMPACTION_MEMORY_MODEL.marginBytes,
        heapUsedBytes: 0, heapLimitBytes: 64 * 1024 ** 3,
      })
      const result = await apply(world, { memoryUsage: full, onPhase: (phase) => { phases.push(phase) }, log: (line) => { lines.push(line) } })
      expect(result.outcome).toBe('too-large')
      // The SHAPE of the refusal only. The 192 MiB fixed term alone matches
      // this regex, so it cannot show the estimate read real bytes: QA-S6-3
      // and QA-S6-4 check the estimator's inputs (QA lens, mutants M24-M27).
      expect(result.reason).toMatch(/^\d+ document\(s\), .* predicted wasm [1-9]\d* MiB for 0 MiB free/)
      expect(phases, 'refused before the locks: not even `planned`').toEqual([])
      expect(lines.filter((line) => line.includes(': too-large: '))).toHaveLength(1)
      const [recorded] = await q(`SELECT mode, outcome, reason FROM read_model_static_compaction_runs WHERE landscape_id = $1 AND version_id = $2`)
      expect(recorded, 'what fsck static-compaction-fits reads').toEqual({ mode: 'apply', outcome: 'too-large', reason: result.reason })
      expect(await worldOf()).toEqual(before)
      // Control: the same plan, with room, folds.
      expect((await apply(world)).outcome).toBe('applied')
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('Owner decision: every base the pass created goes back through `release` and none stays resident; a resident ModelMeta is left alone', async () => {
    const world = await live()
    try {
      await ready(world)
      const before = await served()
      const metaId = String((await metaOf(world)).documentId)
      const residency = new AutomergeResidencyLeases(world.repo)
      const released: string[] = []
      const result = await apply(world, {
        release: async (documentId, handle) => { released.push(documentId); return residency.evict(documentId, handle) },
      })
      expect(result.outcome).toBe('applied')
      const created = [...result.rewritten.map((entry) => entry.to), ...result.added]
      expect(created.length, 'control: the pass created bases').toBeGreaterThan(0)
      expect([...released].sort()).toEqual([...created].sort())
      expect(released, 'resident before the pass: not ours to release').not.toContain(metaId)
      const resident = cachedHandles(world.repo)
      for (const id of created) expect(resident[id as DocumentId], `${id} released`).toBeUndefined()
      // Released, not lost: durable at the heads the pass built, and served.
      for (const id of created) expect(await storageDurableHeads(database.pool, id)).not.toBeNull()
      await world.settle()
      expect(await served(), 'nothing a user sees moved').toEqual(before)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('Owner decision: a release the residency refuses leaves the handle resident and is LOGGED; the fold still lands', async () => {
    const world = await live()
    try {
      await ready(world)
      const lines: string[] = []
      const result = await apply(world, { release: async () => false, log: (line) => { lines.push(line) } })
      expect(result.outcome).toBe('applied')
      const created = [...result.rewritten.map((entry) => entry.to), ...result.added]
      for (const id of created) expect(lines).toContain(`[static-baseline-compaction] ${id}: left resident (the residency refused its release)`)
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('Owner decision: a caller without `release` is a TypeError, never a silent leak (vitest does not typecheck)', async () => {
    const options = { db: database.pool, storage, repo: {} as Repo, workspace: key, staticFence: () => null }
    await expect(applyStaticBaselineCompaction(options as never)).rejects.toThrow('`release` is required')
  })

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
        staticFence: () => world.internal.modelEpochFence(key), release: releaseThrough(world.repo), memoryUsage: roomy, sealedAt: 3, minSealed: 2,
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
        staticFence: () => world.internal.modelEpochFence(key), release: releaseThrough(world.repo), memoryUsage: roomy, sealedAt: 3, minSealed: 2,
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

      // Step 5: a superseded CONNECTION base is reaped too, once 30 days old.
      await q(`UPDATE read_model_static_baseline_folds SET committed_at = committed_at - interval '31 days'
                WHERE landscape_id = $1 AND version_id = $2 AND fold_id = $3`, [key.landscapeId, key.versionId, result.foldId])
      const reapReport = await runStaticPlaneReaper({ db: database.pool, storage, workspace: key, reapSupersededBases: true })
      expect(reapReport.candidates.find((c) => c.documentId === holder!.id), 'a 30-day-old superseded connection base')
        .toMatchObject({ collection: 'connection' })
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

  it('QA5-K3 two entities of P under ONE map key in a new base: blocked BEFORE anything is created (lenses B1), nothing committed', async () => {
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
      const claims = async () => (await q<{ n: string }>(
        `SELECT count(*)::text AS n FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2`))[0]!.n
      const claimedBefore = await claims()
      const phases: string[] = []
      const result = await apply(world, { onPhase: (phase) => { phases.push(phase) } })
      expect(result.outcome).toBe('blocked')
      // Streamed, a base is created before the next is built: the refusal
      // must come before the first, or each daily retry leaves orphans.
      expect(phases, 'refused in the read phase').not.toContain('base-created')
      expect(phases).not.toContain('built')
      expect(await claims(), 'no document claimed').toBe(claimedBefore)
      expect(await q(`SELECT 1 FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2`)).toEqual([])
    } finally {
      await world.stop()
    }
  }, 120_000)

  it('a base that gets a change between the read and its rewrite is rebuilt AT the heads it was read at (correctness lens N3)', async () => {
    const world = await live()
    try {
      await ready(world)
      const bases = [...(await allowList())].filter(([, kind]) => kind === 'object-base').map(([id]) => id)
      expect(bases.length, 'control: object bases exist').toBeGreaterThan(0)
      const phases: string[] = []
      const result = await apply(world, {
        onPhase: async (phase) => {
          phases.push(phase)
          if (phase !== 'built') return
          // After every key was read, before any base is rebuilt: each base
          // gets a new change (a root key the fold does not read).
          for (const id of bases) (await world.find<Json>(`automerge:${id}`)).change((doc) => { doc.movedAfterRead = true })
          await world.repo.flush()
        },
      })
      // The old fold read each base once and rebuilt that; streamed, the keys
      // and the rebuild come from two loads, and the rebuild is pinned to the
      // first load's heads. A write landing meanwhile is a late write to a
      // fenced baseline document, not the fold's to carry.
      expect(result.outcome).toBe('applied')
      expect(phases, 'control: the change landed after the read phase').toContain('built')
      expect(result.rewritten.length, 'control: bases were rebuilt').toBeGreaterThan(0)
      for (const { from, to } of result.rewritten) {
        expect(bases, 'control: a base the hook changed').toContain(from)
        expect(((await world.find<Json>(`automerge:${from}`)).doc() as Json).movedAfterRead, 'control: the old base has the change').toBe(true)
        expect(((await world.find<Json>(`automerge:${to}`)).doc() as Json).movedAfterRead, 'rebuilt at the read heads').toBeUndefined()
      }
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
        staticFence: () => world.internal.modelEpochFence(key), release: releaseThrough(world.repo), memoryUsage: roomy, sealedAt: 3, minSealed: 2,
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
        staticFence: () => world.internal.modelEpochFence(key), release: releaseThrough(world.repo), memoryUsage: roomy, sealedAt: 3, minSealed: 2,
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
        staticFence: () => world.internal.modelEpochFence(key), release: releaseThrough(world.repo), memoryUsage: roomy, sealedAt: 3, minSealed: 2,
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

  // ── Step 5 (the superseded-base rule): a superseded base is kept by AGE, then reaped ──────
  // The step 5 tests drive the base reaping that the base-reaping hold keeps OFF in production
  // (`reapSupersededBases`, held until the superseded-base retirement); the default is pinned below.
  const reap = (extra: Partial<Parameters<typeof runStaticPlaneReaper>[0]> = {}) => runStaticPlaneReaper({
    db: database.pool, storage, workspace: key, reapSupersededBases: true,
    coldBuild: async () => runStaticColdBuild({ db: database.pool, storage: new PostgresStorageAdapter({ db: database.pool }), workspace: key }),
    ...extra,
  })
  /** The fold committed `days` ago (its journal names the superseded bases). */
  const ageFold = async (foldId: string, days: number) => {
    await q(`UPDATE read_model_static_baseline_folds
                SET committed_at = committed_at - make_interval(days => $3), done_at = done_at - make_interval(days => $3)
              WHERE landscape_id = $1 AND version_id = $2 AND fold_id = $4`, [key.landscapeId, key.versionId, days, foldId])
  }
  const reapGc = async (options: { reportOnly: boolean; expectedCandidateDigest?: string }) => {
    const repo = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [] })
    try {
      return await gcOrphanedDocs(repo, {
        db: database.pool, minimumAgeMs: 24 * 60 * 60 * 1_000, includeCandidateDocumentIds: options.reportOnly, ...options,
      })
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }

  it('step 5 — the superseded-base rule: a superseded base is kept 30 days from its fold, then reaped: tombstoned, answered `overlayReaped`, freed by GC, nothing served moves', async () => {
    const world = await live()
    try {
      await ready(world)
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      const superseded = result.rewritten.map(({ from }) => from).sort()
      expect(superseded.length, 'control: the fold replaced bases').toBeGreaterThan(0)
      const before = await served()

      // Within the window: kept, by age.
      const young = await reap()
      expect(young.outcome).toMatch(/^(reported|nothing-to-reap)$/)
      for (const id of superseded) expect(young.candidates.map((c) => c.documentId), `kept young: ${id}`).not.toContain(id)
      expect(young.kept.retained ?? 0, 'control: kept as retained').toBeGreaterThanOrEqual(superseded.length)

      // A superseded base NO fold names (its age is unknown): kept for ever.
      const stray = '2p8m7Uy1nZstrayNoFoldXXXXXX'
      await q(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'superseded-object-base')`,
        [key.landscapeId, key.versionId, stray])
      await ageFold(result.foldId!, 31)

      // the base-reaping hold — PRODUCTION (the option unset): every 30-day-old superseded base
      // is HELD, reported as `superseded-held`, and an apply leaves it listed.
      const held = await reap({ reapSupersededBases: undefined })
      for (const id of superseded) expect(held.candidates.map((c) => c.documentId), `held by the base-reaping hold: ${id}`).not.toContain(id)
      expect(held.kept['superseded-held'] ?? 0, 'counted, never silent').toBe(superseded.length)
      const heldApply = await reap({ reapSupersededBases: undefined, apply: true, ...(held.digest ? { expectedDigest: held.digest } : {}) })
      expect(heldApply.outcome, JSON.stringify({ reason: heldApply.reason })).toMatch(/^(applied|nothing-to-reap)$/)
      const stillListed = await allowList()
      for (const id of superseded) expect(stillListed.get(id), `still listed after a production apply: ${id}`).toBe('superseded-object-base')

      // With the reaping ENABLED (the path the superseded-base retirement will turn on):
      const report = await reap()
      expect(report.outcome).toBe('reported')
      expect(report.candidates.map((c) => c.documentId), 'no fold names it: kept').not.toContain(stray)
      const candidates = report.candidates.filter((c) => superseded.includes(c.documentId))
      expect(candidates.map((c) => c.documentId).sort(), 'every superseded base is a candidate once 30 days old').toEqual(superseded)
      expect(candidates.every((c) => c.collection === 'object')).toBe(true)
      const [fold] = await q<{ until: string }>(
        `SELECT (committed_at + make_interval(days => 30))::text AS until FROM read_model_static_baseline_folds
          WHERE landscape_id = $1 AND version_id = $2 AND fold_id = $3`, [key.landscapeId, key.versionId, result.foldId])
      for (const c of candidates) expect(new Date(c.retainUntil).getTime(), 'retain_until = the fold + 30 days').toBe(new Date(fold!.until).getTime())

      const applied = await reap({ apply: true, expectedDigest: report.digest! })
      expect(applied.outcome, JSON.stringify({ reason: applied.reason, witness: applied.witness })).toBe('applied')
      expect(applied.witness).toEqual({ before: 'equal', after: 'equal' })
      const kinds = await allowList()
      for (const id of superseded) expect(kinds.has(id), `off the allow-list: ${id}`).toBe(false)
      expect(await q(`SELECT document_id FROM automerge_document_workspace WHERE document_id = ANY($1::text[])`, [superseded]),
        'no admission names them').toEqual([])
      const tombstones = await q<{ document_id: string; collection: string; released: boolean }>(
        `SELECT document_id, collection, released_at IS NOT NULL AS released FROM read_model_static_reaped_documents
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[]) ORDER BY document_id`,
        [key.landscapeId, key.versionId, superseded])
      expect(tombstones).toEqual(superseded.map((id) => ({ document_id: id, collection: 'object', released: true })))

      // A client returning after the reap is answered, never left waiting.
      const answers = await acknowledgeDurableHeads(world.repo, database.pool, key,
        superseded.map((documentId) => ({ documentId, heads: ['c'.repeat(64)] })))
      for (const id of superseded) expect(answers.find((a) => a.documentId === id)).toMatchObject({ durable: false, overlayReaped: true })

      // GC frees their storage (aged past its own minimum age first).
      await q(`UPDATE automerge_storage SET updated_at = now() - interval '2 days' WHERE split_part(key, '/', 1) = ANY($1::text[])`, [superseded])
      const gcReport = await reapGc({ reportOnly: true })
      expect(gcReport.aborted).toBe(false)
      for (const id of superseded) expect(gcReport.candidateDocumentIds ?? [], `GC frees ${id}`).toContain(id)

      expect(await coldBuildEqual()).toBe('equal')
      expect(await served(), 'nothing a user sees moved').toEqual(before)
      await world.settle()
      expect(await served(), 'nor after the next projection').toEqual(before)
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('step 5 — a superseded base is KEPT past 30 days while a fenced forward is owed, or while its fold is not done', async () => {
    const world = await live()
    try {
      await ready(world)
      const object = plan.objectAt(1)
      const holder = await holderOf(world, object.id)
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      expect(result.rewritten.map(({ from }) => from)).toContain(holder!.id)
      await ageFold(result.foldId!, 31)
      const control = await reap()
      expect(control.candidates.map((c) => c.documentId), 'control: reapable when nothing is owed').toContain(holder!.id)

      // A late write recorded on the fence, not yet forwarded.
      const edited = A.change(holder!.stale, (doc) => { doc.objects[holder!.mapKey]!.description = 'Owed forward' })
      expect(await recordFencedChanges(database.pool, holder!.id, decodeFencedChanges(A.getChanges(holder!.stale, edited))))
        .toMatchObject({ status: 'recorded' })
      const owed = await reap()
      expect(owed.candidates.map((c) => c.documentId), 'a forward is owed: kept').not.toContain(holder!.id)
      expect(owed.kept.forwarding ?? 0).toBeGreaterThan(0)
      expect(await world.internal.forwardFencedDocumentNow(key, holder!.id)).toBe(true)
      await world.settle()
      expect(await row(object.id), 'control: the forward landed').toMatchObject({ description: 'Owed forward' })
      expect((await reap()).candidates.map((c) => c.documentId), 'forwarded: reapable again').toContain(holder!.id)

      // The fold's journal not `done` (a crash between the commit and the ModelMeta change).
      await q(`UPDATE read_model_static_baseline_folds SET state = 'committed' WHERE landscape_id = $1 AND version_id = $2 AND fold_id = $3`,
        [key.landscapeId, key.versionId, result.foldId])
      const pending = await reap()
      expect(pending.candidates.map((c) => c.documentId), 'its fold is not done: kept').not.toContain(holder!.id)
      expect(pending.kept['protocol-row'] ?? 0).toBeGreaterThan(0)

      // Done again: reaped, and its fence state goes with it (kept in `restore`
      // until the after-witness releases the tombstone).
      await q(`UPDATE read_model_static_baseline_folds SET state = 'done' WHERE landscape_id = $1 AND version_id = $2 AND fold_id = $3`,
        [key.landscapeId, key.versionId, result.foldId])
      expect(await q(`SELECT 1 FROM read_model_fenced_documents WHERE document_id = $1`, [holder!.id]),
        'control: the fence recorded state for it').not.toEqual([])
      const report = await reap()
      const applied = await reap({ apply: true, expectedDigest: report.digest! })
      expect(applied.outcome).toBe('applied')
      expect(await q(`SELECT 1 FROM read_model_fenced_documents WHERE document_id = $1`, [holder!.id]), 'no fence state left').toEqual([])
      expect(await q(`SELECT 1 FROM read_model_fenced_changes WHERE document_id = $1`, [holder!.id]), 'no fenced change left').toEqual([])
      expect(await q(`SELECT 1 FROM read_model_static_reaped_documents WHERE document_id = $1 AND released_at IS NOT NULL`, [holder!.id]))
        .toHaveLength(1)
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('step 5 — lenses B1 (a): a fenced record IN PROGRESS when a page reaps its base: the page waits, sees the owed forward, and keeps the base', async () => {
    const world = await live()
    try {
      await ready(world)
      const holder = await holderOf(world, plan.objectAt(1).id)
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      await ageFold(result.foldId!, 31)
      // A forwarded change first: the fence row exists, nothing owed.
      const edited = A.change(holder!.stale, (doc) => { doc.objects[holder!.mapKey]!.description = 'Forwarded' })
      await fencedWrite(world, holder!.id, holder!.stale, edited)
      const report = await reap()
      expect(report.candidates.map((c) => c.documentId), 'control: reapable').toContain(holder!.id)

      // A record in progress: it holds the fence row and bumps the revision,
      // uncommitted, while the page runs.
      const recorder = await database.pool.connect()
      let applied: Awaited<ReturnType<typeof reap>> | null = null
      try {
        await recorder.query('BEGIN')
        await recorder.query(`UPDATE read_model_fenced_documents SET received_revision = received_revision + 1
                               WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, holder!.id])
        const running = reap({ apply: true, expectedDigest: report.digest! }).then((r) => { applied = r; return r })
        await new Promise((resolve) => setTimeout(resolve, 1_500))
        expect(applied, 'the page waits on the record').toBeNull()
        await recorder.query('COMMIT')
        await running
      } finally {
        recorder.release()
      }
      expect((await allowList()).get(holder!.id), 'kept: a forward is owed on it').toBe('superseded-object-base')
      expect(await q(`SELECT 1 FROM read_model_fenced_documents WHERE document_id = $1 AND received_revision > forwarded_revision`, [holder!.id]),
        'the owed forward is still there').toHaveLength(1)
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('step 5 — lenses B1 (b): a fenced record that read the allow-list BEFORE a reap and writes after it records nothing (gone: the writer reconnects)', async () => {
    const world = await live()
    try {
      await ready(world)
      const holder = await holderOf(world, plan.objectAt(1).id)
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      await ageFold(result.foldId!, 31)
      const report = await reap()
      expect(report.candidates.map((c) => c.documentId), 'control: reapable').toContain(holder!.id)

      // The record's first read (outside its transaction) finds the base
      // listed; the reap commits right after it, before the record's transaction.
      let reaped = false
      const pool = database.pool
      const racing = {
        connect: pool.connect.bind(pool),
        query: async (sql: string, params?: unknown[]) => {
          const answer = await pool.query(sql, params)
          if (!reaped && sql.includes('FROM read_model_static_documents document')) {
            reaped = true
            expect((await reap({ apply: true, expectedDigest: report.digest! })).outcome, 'control: reaped in between').toBe('applied')
          }
          return answer
        },
      } as unknown as pg.Pool
      const edited = A.change(holder!.stale, (doc) => { doc.objects[holder!.mapKey]!.description = 'Too late' })
      const outcome = await recordFencedChanges(racing, holder!.id, decodeFencedChanges(A.getChanges(holder!.stale, edited)))
      expect(reaped, 'control: the race ran').toBe(true)
      expect(outcome).toEqual({ status: 'gone', key })
      expect(await q(`SELECT 1 FROM read_model_fenced_documents WHERE document_id = $1`, [holder!.id]), 'no orphan owed row').toEqual([])
      expect(await q(`SELECT 1 FROM read_model_fenced_changes WHERE document_id = $1`, [holder!.id])).toEqual([])
    } finally {
      await world.stop()
    }
  }, 180_000)

  // ── QA8 (step 5 QA lens): the restore path and the keep reasons the step 5 tests do not drive ──
  it('QA8 — a failed after-witness puts a reaped superseded BASE back whole (allow-list kind, admission, fence state); its tombstone carries the fold window', async () => {
    const world = await live()
    try {
      await ready(world)
      const object = plan.objectAt(1)
      const holder = await holderOf(world, object.id)
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      const base = holder!.id
      expect(result.rewritten.map(({ from }) => from)).toContain(base)
      // Fence state with a recorded change, forwarded: nothing owed, rows present.
      const edited = A.change(holder!.stale, (doc) => { doc.objects[holder!.mapKey]!.description = 'QA8 forwarded' })
      await fencedWrite(world, base, holder!.stale, edited)
      await ageFold(result.foldId!, 31)
      const snapshot = async () => ({
        allow: await q(`SELECT kind, entity_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
          [key.landscapeId, key.versionId, base]),
        admission: await q(`SELECT landscape_id, version_id FROM automerge_document_workspace WHERE document_id = $1`, [base]),
        fencedDocuments: await q(`SELECT kind, received_revision::text AS received, forwarded_revision::text AS forwarded
                                    FROM read_model_fenced_documents WHERE document_id = $1`, [base]),
        fencedChanges: await q(`SELECT change_hash, encode(change, 'hex') AS change FROM read_model_fenced_changes
                                  WHERE document_id = $1 ORDER BY change_hash`, [base]),
      })
      const before = await snapshot()
      expect(before.allow, 'control: allow-listed as a superseded base').toMatchObject([{ kind: 'superseded-object-base' }])
      expect(before.admission, 'control: admitted').toHaveLength(1)
      expect(before.fencedDocuments, 'control: fence state').toHaveLength(1)
      expect(before.fencedChanges.length, 'control: fenced changes').toBeGreaterThan(0)
      const [fold] = await q<{ committed_at: Date; until: Date }>(
        `SELECT committed_at, committed_at + make_interval(days => 30) AS until FROM read_model_static_baseline_folds
          WHERE landscape_id = $1 AND version_id = $2 AND fold_id = $3`, [key.landscapeId, key.versionId, result.foldId])
      const report = await reap()
      expect(report.candidates.map((c) => c.documentId), 'control: a candidate').toContain(base)

      let calls = 0
      let tombstone: { collection: string; retired_at: Date | null; retain_until: Date | null; released: boolean } | undefined
      let allowDuringRun: unknown[] = []
      const failingAfter = async () => {
        calls += 1
        const witness = await runStaticColdBuild({ db: database.pool, storage: new PostgresStorageAdapter({ db: database.pool }), workspace: key })
        if (calls === 1) return witness
        tombstone = (await q<NonNullable<typeof tombstone>>(
          `SELECT collection, retired_at, retain_until, released_at IS NOT NULL AS released FROM read_model_static_reaped_documents
            WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, base]))[0]
        allowDuringRun = await q(`SELECT 1 FROM read_model_static_documents WHERE document_id = $1`, [base])
        return { outcome: 'differs', reason: 'QA8 injected after-witness failure' }
      }
      const failed = await reap({ apply: true, expectedDigest: report.digest!, coldBuild: failingAfter })
      expect(failed.outcome, JSON.stringify(failed.reason)).toBe('witness-failed')
      expect(allowDuringRun, 'control: the page did reap it').toEqual([])
      expect(tombstone, 'the tombstone, unreleased, names the collection').toMatchObject({ collection: 'object', released: false })
      expect(tombstone!.retired_at?.getTime(), 'retired_at = the fold commit').toBe(fold!.committed_at.getTime())
      expect(tombstone!.retain_until?.getTime(), 'retain_until = the fold + 30 days').toBe(fold!.until.getTime())
      expect(await snapshot(), 'put back whole').toEqual(before)
      expect(await q(`SELECT 1 FROM read_model_static_reaped_documents WHERE document_id = $1`, [base]), 'no tombstone left').toEqual([])
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('QA8 — a 30-day-old superseded base is KEPT while queued unprojected, admitted by another workspace, allow-listed by another workspace, or named by a root', async () => {
    const world = await live()
    try {
      await ready(world)
      const object = plan.objectAt(1)
      const holder = await holderOf(world, object.id)
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      const base = holder!.id
      await ageFold(result.foldId!, 31)
      const ids = async () => (await reap()).candidates.map((c) => c.documentId)
      expect(await ids(), 'control: reapable').toContain(base)

      // Unprojected: a queue revision above the projected one.
      const queued = await q(`SELECT 1 FROM read_model_static_document_queue WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
        [key.landscapeId, key.versionId, base])
      if (queued.length) {
        await q(`UPDATE read_model_static_document_queue SET revision = projected_revision + 1 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
          [key.landscapeId, key.versionId, base])
      } else {
        await q(`INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision) VALUES ($1, $2, $3, 2, 1)`,
          [key.landscapeId, key.versionId, base])
      }
      const unprojected = await reap()
      expect(unprojected.candidates.map((c) => c.documentId), 'queued unprojected: kept').not.toContain(base)
      expect(unprojected.kept.unprojected ?? 0).toBeGreaterThan(0)
      await q(`UPDATE read_model_static_document_queue SET projected_revision = revision WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
        [key.landscapeId, key.versionId, base])
      expect(await ids(), 'control: projected, reapable again').toContain(base)

      // Foreign admission: the document's admission names another workspace.
      await q(`UPDATE automerge_document_workspace SET landscape_id = 'qa8-other' WHERE document_id = $1`, [base])
      const foreign = await reap()
      expect(foreign.candidates.map((c) => c.documentId), 'admitted elsewhere: kept').not.toContain(base)
      expect(foreign.kept['foreign-admission'] ?? 0).toBeGreaterThan(0)
      await q(`UPDATE automerge_document_workspace SET landscape_id = $1 WHERE document_id = $2`, [key.landscapeId, base])
      expect(await ids(), 'control: admission back').toContain(base)

      // Another workspace allow-lists the same document.
      await q(`INSERT INTO read_model_static_workspaces (landscape_id, version_id, source) VALUES ('qa8-other', 'qa8-v', 'qa8') ON CONFLICT DO NOTHING`, [])
      await q(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ('qa8-other', 'qa8-v', $1, 'object-base')`, [base])
      const shared = await reap()
      expect(shared.candidates.map((c) => c.documentId), 'allow-listed elsewhere: kept').not.toContain(base)
      expect(shared.kept['unexpected-kind'] ?? 0).toBeGreaterThan(0)
      await q(`DELETE FROM read_model_static_documents WHERE landscape_id = 'qa8-other'`, [])
      await q(`DELETE FROM read_model_static_workspaces WHERE landscape_id = 'qa8-other'`, [])

      // A superseded base a named SNAPSHOT still names: the plan keeps it
      // (`snapshot`, a JS-side root the page's SQL re-check does not repeat),
      // and no page may reap it while reaping the others.
      // (A second superseded base, journalled by the same aged fold.)
      const named = '2p8m7Uy1nZqa8SnapshotNamedX'
      await q(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'superseded-object-base')`,
        [key.landscapeId, key.versionId, named])
      await q(`UPDATE read_model_static_baseline_folds
                  SET journal = jsonb_set(journal, '{rewritten}', (journal->'rewritten') || jsonb_build_array(jsonb_build_object('from', $3::text)))
                WHERE landscape_id = $1 AND version_id = $2 AND fold_id = $4`, [key.landscapeId, key.versionId, named, result.foldId])
      expect(await ids(), 'control: the second base is reapable before the snapshot names it').toContain(named)
      await q(`INSERT INTO landscape_versions (id, landscape_id, label, manifest) VALUES ('qa8-snapshot', $1, 'qa8', $2::jsonb)`,
        [key.landscapeId, JSON.stringify({ documents: [`automerge:${named}`] })])
      const listed = await reap()
      expect(listed.candidates.map((c) => c.documentId), 'named by a snapshot: kept').not.toContain(named)
      expect(listed.kept.snapshot ?? 0).toBeGreaterThan(0)
      expect(listed.candidates.map((c) => c.documentId), 'control: the others are reapable').toContain(base)
      let namedDuringRun: unknown[] = []
      let calls = 0
      const probe = async () => {
        calls += 1
        if (calls > 1) namedDuringRun = await q(`SELECT 1 FROM read_model_static_documents WHERE document_id = $1`, [named])
        return { outcome: 'equal' }
      }
      await reap({ apply: true, expectedDigest: listed.digest!, coldBuild: probe })
      expect(calls, 'control: the run reached its after-witness').toBe(2)
      expect(namedDuringRun, 'a root-named base is not reaped by the page that reaps the others').toHaveLength(1)
    } finally {
      await world.stop()
    }
  }, 180_000)

  // ── QA9 (step 5 QA lens, round 2): the B1 lock ORDER with the REAL record and the REAL page ──
  /** A pool whose checked-out clients stop AFTER the first statement `match`
   * accepts, until `open()`. `reached` resolves when one stopped there. */
  // Every gate is opened in the test's finally (correctness lens, r3, note 1):
  // a red assertion before `open()` must not leave a client parked holding locks.
  const parkedGates: Array<() => void> = []
  const openGates = () => { for (const open of parkedGates.splice(0)) open() }
  function gatedPool(match: (sql: string) => boolean) {
    let reach!: () => void
    const reached = new Promise<void>((resolve) => { reach = resolve })
    let open!: () => void
    const gate = new Promise<void>((resolve) => { open = resolve })
    let fired = false
    const pool = database.pool
    const wrapped = {
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await pool.connect()
        const original = client.query.bind(client) as (sql: unknown, params?: unknown) => Promise<unknown>
        return new Proxy(client, {
          get(target, prop) {
            if (prop === 'query') {
              return async (sql: unknown, params?: unknown) => {
                const answer = await original(sql, params)
                if (!fired && typeof sql === 'string' && match(sql)) {
                  fired = true
                  reach()
                  await gate
                }
                return answer
              }
            }
            const value = Reflect.get(target, prop) as unknown
            return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
          },
        })
      },
    } as unknown as pg.Pool
    parkedGates.push(open)
    return { pool: wrapped, reached, open }
  }
  const within = <T>(promise: Promise<T>, ms: number, what: string) => Promise.race([
    promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${what}`)), ms)),
  ])
  /** Some backend waits on a row lock (the race is engaged), or `settled` won first. */
  async function lockWaitOr(settled: Promise<unknown>): Promise<'waiting' | 'settled'> {
    let done = false
    void settled.then(() => { done = true }, () => { done = true })
    for (let i = 0; i < 100; i += 1) {
      if (done) return 'settled'
      const [waiting] = await q<{ n: string }>(`SELECT count(*)::text AS n FROM pg_locks WHERE NOT granted`, [])
      if (Number(waiting!.n) > 0) return 'waiting'
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return done ? 'settled' : 'waiting'
  }

  for (const stop of ['after its fence-row lock', 'after its allow-list re-read'] as const) {
    it(`QA9 — a REAL fenced record stopped ${stop} while a REAL page reaps its base: no deadlock, the record lands, the page keeps the base`, async () => {
      const world = await live()
      try {
        await ready(world)
        const holder = await holderOf(world, plan.objectAt(1).id)
        const result = await apply(world)
        expect(result.outcome).toBe('applied')
        await ageFold(result.foldId!, 31)
        // A forwarded change first: the fence row exists (the page has one to lock), nothing owed.
        const first = A.change(holder!.stale, (doc) => { doc.objects[holder!.mapKey]!.description = 'QA9 forwarded' })
        await fencedWrite(world, holder!.id, holder!.stale, first)
        const report = await reap()
        expect(report.candidates.map((c) => c.documentId), 'control: reapable').toContain(holder!.id)

        const gated = gatedPool(stop === 'after its fence-row lock'
          ? (sql) => sql.includes('FROM read_model_fenced_documents') && sql.includes('FOR UPDATE')
          : (sql) => sql.includes('read_model_static_documents'))
        const second = A.change(first, (doc) => { doc.objects[holder!.mapKey]!.description = 'QA9 in flight' })
        const recording = recordFencedChanges(gated.pool, holder!.id, decodeFencedChanges(A.getChanges(first, second)))
        void recording.catch(() => undefined)
        await within(gated.reached, 10_000, 'the record reached its stop')
        const paging = reap({ apply: true, expectedDigest: report.digest! })
        void paging.catch(() => undefined)
        expect(await lockWaitOr(paging), 'control: the page waits on the record').toBe('waiting')
        gated.open()
        const [recorded, paged] = await Promise.allSettled([within(recording, 30_000, 'record'), within(paging, 60_000, 'page')])
        expect(recorded, 'the record lands (no deadlock victim)').toMatchObject({ status: 'fulfilled', value: { status: 'recorded' } })
        expect(paged.status, `the page completes: ${paged.status === 'rejected' ? String(paged.reason) : ''}`).toBe('fulfilled')
        expect((await allowList()).get(holder!.id), 'kept: a forward is owed on it').toBe('superseded-object-base')
        expect(await q(`SELECT 1 FROM read_model_fenced_documents WHERE document_id = $1 AND received_revision > forwarded_revision`, [holder!.id]),
          'the owed forward is there').toHaveLength(1)
      } finally {
        openGates()
        await world.stop()
      }
    }, 180_000)
  }

  it('QA9 — a REAL page stopped after its allow-list lock; a REAL record of a base with NO fence row yet waits, then records nothing (gone: the writer reconnects)', async () => {
    const world = await live()
    try {
      await ready(world)
      const holder = await holderOf(world, plan.objectAt(1).id)
      const result = await apply(world)
      expect(result.outcome).toBe('applied')
      await ageFold(result.foldId!, 31)
      expect(await q(`SELECT 1 FROM read_model_fenced_documents WHERE document_id = $1`, [holder!.id]), 'control: no fence row').toEqual([])
      const report = await reap()
      expect(report.candidates.map((c) => c.documentId), 'control: reapable').toContain(holder!.id)

      const gated = gatedPool((sql) => sql.includes('FROM read_model_static_documents') && sql.includes('FOR UPDATE') && sql.includes('ANY($3'))
      const paging = reap({ db: gated.pool, apply: true, expectedDigest: report.digest! })
      void paging.catch(() => undefined)
      await within(gated.reached, 30_000, 'the page reached its allow-list lock')
      const edited = A.change(holder!.stale, (doc) => { doc.objects[holder!.mapKey]!.description = 'QA9 too late' })
      const recording = recordFencedChanges(database.pool, holder!.id, decodeFencedChanges(A.getChanges(holder!.stale, edited)))
      void recording.catch(() => undefined)
      expect(await lockWaitOr(recording), 'the record waits on the page (its allow-list re-read)').toBe('waiting')
      gated.open()
      const [paged, recorded] = await Promise.allSettled([within(paging, 60_000, 'page'), within(recording, 30_000, 'record')])
      expect(paged).toMatchObject({ status: 'fulfilled', value: { outcome: 'applied' } })
      expect(recorded).toMatchObject({ status: 'fulfilled', value: { status: 'gone', key } })
      expect((await allowList()).has(holder!.id), 'control: reaped').toBe(false)
      expect(await q(`SELECT 1 FROM read_model_fenced_documents WHERE document_id = $1`, [holder!.id]), 'no orphan owed row').toEqual([])
      expect(await q(`SELECT 1 FROM read_model_fenced_changes WHERE document_id = $1`, [holder!.id])).toEqual([])
    } finally {
      openGates()
      await world.stop()
    }
  }, 180_000)

  // ── QA lens, step 6: what the suite could not fail on ──
  it('QA-S6-1 a ModelMeta the pass made resident goes back through `release` once, and none stays resident (fold path)', async () => {
    const world = await live()
    const cold = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      await ready(world)
      const metaId = String((await metaOf(world)).documentId)
      expect(cachedHandles(cold)[metaId as DocumentId], 'control: the cold repo does not hold the ModelMeta').toBeUndefined()
      const residency = new AutomergeResidencyLeases(cold)
      const released: string[] = []
      const result = await apply(world, {
        repo: cold,
        release: async (documentId, handle) => { released.push(documentId); return residency.evict(documentId, handle) },
      })
      expect(result.outcome).toBe('applied')
      expect(released.filter((id) => id === metaId), 'made resident by the pass: released, once').toHaveLength(1)
      expect(cachedHandles(cold)[metaId as DocumentId], 'not left resident').toBeUndefined()
    } finally {
      await cold.shutdown().catch(() => undefined)
      await world.stop()
    }
  }, 120_000)

  it('QA-S6-2 a committed fold finished by a repo that does not hold the ModelMeta releases it (recovery path)', async () => {
    const world = await live()
    const cold = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      await ready(world)
      const metaId = String((await metaOf(world)).documentId)
      const crash = new Error('crash at committed')
      await expect(apply(world, { onPhase: (at) => { if (at === 'committed') throw crash } })).rejects.toBe(crash)
      const residency = new AutomergeResidencyLeases(cold)
      const released: string[] = []
      const next = await apply(world, {
        repo: cold, recoverOnly: true,
        release: async (documentId, handle) => { released.push(documentId); return residency.evict(documentId, handle) },
      })
      expect(next.outcome, 'control: the recovery path ran').toBe('recovered')
      expect(released).toEqual([metaId])
      expect(cachedHandles(cold)[metaId as DocumentId]).toBeUndefined()
    } finally {
      await cold.shutdown().catch(() => undefined)
      await world.stop()
    }
  }, 120_000)

  it('QA-S6-3 the guard counts a ModelMeta replay only when the live repo does not hold it', async () => {
    const world = await live()
    const cold = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      await ready(world)
      const full = (): CompactionMemoryUsage => ({
        wasmBytes: STATIC_COMPACTION_MEMORY_MODEL.wasmCeilingBytes - STATIC_COMPACTION_MEMORY_MODEL.marginBytes,
        heapUsedBytes: 0, heapLimitBytes: 64 * 1024 ** 3,
      })
      const held = await apply(world, { memoryUsage: full })
      expect(held.outcome).toBe('too-large')
      expect(held.reason, 'the live repo holds it: no replay').not.toContain('to replay')
      const notHeld = await apply(world, { repo: cold, memoryUsage: full })
      expect(notHeld.outcome).toBe('too-large')
      expect(notHeld.reason, 'not held: its replay counted').toContain('to replay')
    } finally {
      await cold.shutdown().catch(() => undefined)
      await world.stop()
    }
  }, 120_000)

  it('QA-S6-4 the memory estimate reads each folded document\'s stored bytes, the largest NON-meta one, and P\'s snapshots', async () => {
    const world = await live()
    try {
      await ready(world)
      // The ModelMeta made the heaviest document (incompressible padding, a
      // root key nothing reads), so a largest that counted it would show.
      const meta = await metaOf(world)
      meta.change((doc) => { doc.qaPadding = randomBytes(300_000).toString('base64') })
      await world.repo.flush()
      const pre = await report()
      const estimate = await estimateStaticCompactionMemory(database.pool, key, pre)
      // Independently of the estimator's SQL: the adapter's own range read.
      const sizeOf = async (id: string) => (await storage.loadRange([id])).reduce((sum, chunk) => sum + (chunk.data?.byteLength ?? 0), 0)
      const segments = [...(pre.object?.prefix ?? []), ...(pre.connection?.prefix ?? [])]
      const kinds = (['object', 'connection'] as const).filter((c) => (pre[c]?.prefix.length ?? 0) > 0).map((c) => `${c}-base`)
      const bases = [...(await allowList())].filter(([, kind]) => kinds.includes(kind)).map(([id]) => id)
      const segmentSizes = await Promise.all(segments.map(sizeOf))
      const baseSizes = await Promise.all(bases.map(sizeOf))
      const metaId = String((await metaOf(world)).documentId)
      expect(segments.length && bases.length, 'control: segments and bases to size').toBeTruthy()
      expect(estimate.segmentBytes).toBe(segmentSizes.reduce((a, b) => a + b, 0))
      expect(estimate.baseBytes).toBe(baseSizes.reduce((a, b) => a + b, 0))
      expect(estimate.metaDocumentId).toBe(metaId)
      expect(estimate.metaBytes).toBe(await sizeOf(metaId))
      expect(estimate.largestBytes).toBe(Math.max(...segmentSizes, ...baseSizes))
      expect(estimate.metaBytes, 'control: the ModelMeta outweighs the rest, so a largest counting it would show').toBeGreaterThan(estimate.largestBytes)
      expect(estimate.snapshotBytes, 'P\'s snapshots are counted').toBeGreaterThan(0)
      expect(estimate.documents).toBe(1 + segments.length + bases.length)
    } finally {
      await world.stop()
    }
  }, 120_000)
})
