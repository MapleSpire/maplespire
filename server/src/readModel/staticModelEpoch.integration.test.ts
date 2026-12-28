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
 * the static-plane epoch — the ModelMeta EPOCH on the STATIC plane, rolled by the static baseline
 * compaction pass (`staticBaselineCompactionApply.ts`, `staticModelEpoch.ts`),
 * on a performance-seeded summary workspace (real PostgreSQL, real Automerge
 * storage) whose chain the REAL static projector produced — the fixture of
 * `staticBaselineCompactionApply.integration.test.ts`. Skips without
 * TEST_DATABASE_URL.
 *
 * What a user could see is pinned by `ro_objects` / `ro_connections`: the roll
 * must not move one row. What a peer could be refused is pinned by the
 * allow-list: the root never names a meta the allow-list does not.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import pg from 'pg'
import * as A from '@automerge/automerge'
import { generateAutomergeUrl, parseAutomergeUrl, Repo, type AutomergeUrl, type DocHandle, type DocumentId } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { readMetaUrl, readMetaUrls } from '../modelMetaUrls.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE } from '../performanceSeed/types.js'
import type { PerformanceWorkspaceResult } from '../performanceSeed/workspace.js'
import { createSeededWorkspaceRoot } from '../testing/seededWorkspace.js'
import { materializePerformanceReadModel, performanceWorkspaceTransportDocuments } from '../performanceSeed/readModel.js'
import { setWorkspaceDocumentsRegistrationForTest } from '../rbac/docScope.js'
import { ensureMaintenanceSchema } from '../maintenance/schema.js'
import { AutomergeResidencyLeases } from '../automergeResidency.js'
import { cachedHandles } from '../automergeRepoCompat.js'
import { ensureReadModelSchema } from './schema.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { reportStaticBaselineCompaction } from './staticBaselineCompaction.js'
import { applyStaticBaselineCompaction, type StaticCompactionApplyOptions } from './staticBaselineCompactionApply.js'
import { seedStaticBaseline, witnessStaticBaseline } from './staticBaselineSeed.js'
import { runStaticColdBuild } from './staticColdBuild.js'
import { firstRollDate } from './modelEpochStep.js'
import { ROLL_STEPS, type RollStep } from './modelEpochRoll.js'
import { sweepModelEpochs, type ModelEpochSweepDeps } from './modelEpochSweep.js'
import { staticEpochRollPorts, staticEpochSweepWorkspaces, swapStaticModelMeta, type StaticEpochOptions } from './staticModelEpoch.js'
import { WorkspaceDocIndex } from '../rbac/docScope.js'
import { applyEpochResolveRepointing } from './modelEpochResolveGuard.js'
import { acknowledgeDurableHeads } from '../durableHeads.js'
import type { CompactionMemoryUsage } from './staticCompactionMemory.js'
import type { WorkspaceKey } from './projector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-static-epoch'
type Json = Record<string, unknown>

const releaseThrough = (repo: Repo) => {
  const residency = new AutomergeResidencyLeases(repo)
  return (documentId: string, handle: DocHandle<unknown>) => residency.evict(documentId, handle)
}
const roomy = (): CompactionMemoryUsage => ({ wasmBytes: 0, heapUsedBytes: 0, heapLimitBytes: 64 * 1024 ** 3 })
const idOf = (url: string) => url.replace(/^automerge:/, '')

interface Internal {
  reloadDescriptors(): Promise<void>
  project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
  rotateOverlayHead(descriptor: Record<string, unknown>, kind: 'object' | 'connection'): Promise<void>
  descriptors: Map<string, Record<string, unknown>> & { modelMetaOf(key: WorkspaceKey): Record<string, unknown> | undefined }
  listened: Map<string, unknown>
  modelEpochFence(key: WorkspaceKey): ReturnType<StaticCompactionApplyOptions['staticFence']>
}

interface Live {
  repo: Repo
  projector: StaticDeltaProjector
  internal: Internal
  find<T>(url: string): Promise<DocHandle<T>>
  settle(): Promise<void>
  stop(): Promise<void>
}

describe.skipIf(!CONNECTION)('the static-plane epoch — the ModelMeta epoch on the static plane (Postgres + Automerge)', () => {
  let database: IsolatedSchemaDb
  let storage: PostgresStorageAdapter
  let plan: PerformanceSeedPlan
  let seeded: PerformanceWorkspaceResult
  let run = 0
  let key: WorkspaceKey
  let restoreRegistration: () => void = () => undefined

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'staticEpoch:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_model_epoch')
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
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    await ensureMaintenanceSchema(database.pool)
    storage = new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true })
    plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE,
      tags: Array.from({ length: 4 }, (_, index) => ({
        tagId: `tag-${index}`, value: `Tag ${index}`, color: '#336699',
        groupId: `group-${index % 2}`, groupName: `Group ${index % 2}`, catalogRevision: 1,
      })),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 17,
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
    // Its own landscape id: the advisory lock keys are DATABASE-wide, and
    // `staticModelEpochs.integration.test.ts` runs in parallel on `ls-static-epoch`.
    key = { landscapeId: 'ls-static-epoch-roll', versionId: `v${run}` }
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

  const allowList = async () => new Map((await q<{ document_id: string; kind: string }>(
    `SELECT document_id, kind FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2`))
    .map((row) => [row.document_id, row.kind]))
  const metaRows = async () => (await q<{ document_id: string }>(
    `SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`))
    .map((row) => row.document_id)
  const epochs = async () => q<{ epoch_no: number; state: string; kind: string; meta_url: string | null }>(
    `SELECT epoch_no, state, kind, meta_url FROM read_model_model_epochs WHERE landscape_id = $1 AND version_id = $2 ORDER BY epoch_no`)
  const queued = async (documentId: string) => (await q(
    `SELECT 1 FROM read_model_static_document_queue WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
    [key.landscapeId, key.versionId, documentId])).length > 0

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
    // The projector's passes, as its listeners and its recovery tick would run
    // them — with the meta the ALLOW-LIST names now (it moves with a roll).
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
        const [metaId] = await metaRows()
        if (!rows.some((row) => row.kind === 'model-meta')) rows.unshift({ document_id: metaId!, kind: 'model-meta', entity_id: null })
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

  const rootOf = async (world: Live) => world.find<Json>(seeded.rootUrl)

  /**
   * THE COLD CLIENT after a server restart (coordinator, the static-plane epoch): a fresh durable
   * doc index (what a restarted server admits by, `resolveDurable`) must
   * place the root, the model, the ModelMeta the root names, every registry
   * shard and the active diagram in this workspace, and a fresh repo on fresh
   * storage (nothing resident) must load each one. Returns what it loaded.
   */
  async function coldClientWitness(label: string): Promise<string[]> {
    const cold = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [], saveDebounceRate: 0 })
    const restarted = new WorkspaceDocIndex(new Repo({ network: [] }), database.pool, { durable: true })
    try {
      const load = async <T>(url: string) => {
        const handle = await cold.find<T>(url as AutomergeUrl)
        await handle.whenReady()
        expect(handle.doc(), `${label}: ${url} loads cold`).toBeDefined()
        return handle.doc()!
      }
      const admitted = async (url: string, role: string) => {
        expect(await restarted.resolveDocWorkspace(idOf(url)), `${label}: the restarted server admits the ${role} ${url}`).toEqual(key)
      }
      const root = await load<Json>(seeded.rootUrl)
      await admitted(seeded.rootUrl, 'root')
      const wanted: Array<[string, string]> = [
        [String(root.modelUrl), 'model'],
        [String(root.modelMetaUrl), 'ModelMeta'],
        ...(root.shardUrls as string[]).map((url): [string, string] => [url, 'registry shard']),
        [seeded.diagramDocumentUrls[0]!, 'active diagram'],
      ]
      expect((root.shardUrls as string[]).length, `${label}: control: the root lists registry shards`).toBeGreaterThan(0)
      for (const [url, role] of wanted) {
        await admitted(url, role)
        await load<unknown>(url)
      }
      return wanted.map(([url]) => url)
    } finally {
      await cold.shutdown().catch(() => undefined)
    }
  }
  const metaOf = async (world: Live) => world.find<Json>(String((await rootOf(world)).doc()!.modelMetaUrl))

  /** Three retired heads, then the head; every write projected. */
  async function age(world: Live, rounds = 3): Promise<void> {
    for (let round = 0; round < rounds; round += 1) {
      const meta = await metaOf(world)
      const headUrl = readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!
      const head = await world.find<{ objects: Record<string, Json> }>(headUrl)
      head.change((doc) => {
        for (const at of [0, round * 2 + 1, round * 2 + 2]) {
          const object = plan.objectAt(at)
          doc.objects[object.id] = JSON.parse(JSON.stringify({ ...object, name: `Round ${round}` }))
        }
      })
      await world.settle()
      await world.internal.rotateOverlayHead(world.internal.descriptors.get(idOf(headUrl))!, 'object')
      await world.settle()
    }
  }

  async function ready(world: Live): Promise<void> {
    await age(world)
    expect((await seedStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('seeded')
    expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
    await world.settle()
  }

  /** The first-roll slot of this workspace: the epoch is due on that day. */
  // At least one period after the real clock: the first roll records the
  // legacy epoch as published NOW, and a retry after an abandoned attempt is
  // due one period after that (`epochDue`).
  const dueDay = () => firstRollDate(key, 30, new Date(Date.now() + 31 * 86_400_000))
  const notDueDay = () => new Date(dueDay().getTime() + 86_400_000)

  const epochOptions = (world: Live, extra: Partial<StaticEpochOptions> = {}): StaticEpochOptions => ({
    enabled: true, periodDays: 30, instanceId: 'cell-a', now: dueDay,
    follow: async () => { await world.projector.followModelMetaRepoint() },
    ...extra,
  })

  const apply = (world: Live, extra: Partial<StaticCompactionApplyOptions> = {}) => applyStaticBaselineCompaction({
    db: database.pool, storage, repo: world.repo, workspace: key,
    staticFence: () => world.internal.modelEpochFence(key), release: releaseThrough(world.repo), memoryUsage: roomy,
    sealedAt: 3, minSealed: 2, epoch: epochOptions(world), ...extra,
  })

  /** A pass, again while a key is held for a moment by the projector's own
   * background pass (`contended`): the next pass is what production runs. */
  async function settled(pass: () => ReturnType<typeof applyStaticBaselineCompaction>) {
    for (let attempt = 0; ; attempt += 1) {
      const result = await pass()
      if (result.outcome !== 'contended' || attempt >= 20) return result
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  async function coldBuildEqual(): Promise<string> {
    const built = await runStaticColdBuild({ db: database.pool, storage: new PostgresStorageAdapter({ db: database.pool }), workspace: key })
    return built.outcome === 'equal' ? 'equal' : `${built.outcome}: ${String(built.reason)}`
  }

  /** The one shape every finished roll leaves: the root, the published
   * epoch, the allow-list and the projector name the SAME new meta, the old
   * one is a writable epoch source, the queue knows the new one only. */
  async function expectRolledTo(world: Live, oldMetaId: string): Promise<string> {
    const rows = await epochs()
    expect(rows.filter((row) => ['preparing', 'prepared', 'repointing'].includes(row.state)), 'nothing in flight').toEqual([])
    const published = rows.find((row) => row.state === 'published')!
    expect(published.kind).toBe('meta')
    const newMetaId = idOf(published.meta_url!)
    expect(newMetaId).not.toBe(oldMetaId)
    expect(idOf(String((await rootOf(world)).doc()!.modelMetaUrl)), 'the root names the published meta').toBe(newMetaId)
    expect(await metaRows(), 'exactly one model-meta row: the new meta').toEqual([newMetaId])
    expect((await allowList()).get(oldMetaId), 'the old meta stays allow-listed, writable').toBe('model-epoch-source')
    expect(await queued(newMetaId), 'the new meta has its projection queue row').toBe(true)
    expect(await queued(oldMetaId), 'the old meta is no longer queued as a meta').toBe(false)
    return newMetaId
  }

  it('a pass with the epoch due folds, then rolls: the new meta is born small, allow-listed before the root names it, and nothing served moves', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMeta = await metaOf(world)
      const oldMetaId = String(oldMeta.documentId)
      const oldHistory = A.getAllChanges(oldMeta.doc() as A.Doc<unknown>).length
      const before = await served()
      // The allow-list as the root moves: sampled at every root change.
      const rootSeen: Array<{ named: string; kind: string | undefined }> = []
      const root = await rootOf(world)
      root.on('change', () => {
        const named = idOf(String(root.doc()!.modelMetaUrl))
        void allowList().then((list) => rootSeen.push({ named, kind: list.get(named) }))
      })

      const listenerBefore = world.internal.listened.get(oldMetaId)
      const result = await apply(world)
      expect(result).toMatchObject({ outcome: 'applied', reason: null })
      expect(result.epoch).toMatchObject({ outcome: 'rolled', kind: 'meta' })
      const newMetaId = await expectRolledTo(world, oldMetaId)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(rootSeen.length, 'control: the root changed').toBeGreaterThan(0)
      for (const seen of rootSeen) expect(seen.kind, `the root named ${seen.named} only once it was model-meta`).toBe('model-meta')

      const newMeta = await world.find<Json>(`automerge:${newMetaId}`)
      expect(A.getAllChanges(newMeta.doc() as A.Doc<unknown>).length, 'born without the history').toBeLessThan(oldHistory)
      // Same lists as the old meta at the cut (after the fold's step 7).
      for (const field of ['editsObjectShardUrls', 'objectShardUrls', 'editsConnectionShardUrls', 'connectionShardUrls'] as const) {
        expect(readMetaUrls(newMeta.doc() as never, field), field).toEqual(readMetaUrls(oldMeta.doc() as never, field))
      }
      expect(readMetaUrl(newMeta.doc() as never, 'editsObjectShardUrl')).toBe(readMetaUrl(oldMeta.doc() as never, 'editsObjectShardUrl'))

      // The projector followed: its meta is the new one, and the superseded
      // one is no longer projected AS the meta — a write to it (a stale tab)
      // waits for the epoch forwarder; its listener, were it still bound to
      // the `model-meta` descriptor, would apply it at once.
      expect(String(world.internal.descriptors.modelMetaOf(key)?.documentId)).toBe(newMetaId)
      expect(world.internal.descriptors.get(oldMetaId)?.kind).toBe('model-epoch-source')
      expect(world.internal.listened.has(newMetaId), 'the new meta is listened to').toBe(true)
      // QA lens (M2 survived a 1 s wait): the listener bound to the old
      // `model-meta` descriptor is gone, not merely slow to fire. A later
      // `attach` may listen again, but it reads the CURRENT descriptor
      // (`model-epoch-source`) and installs a NEW entry; without the detach,
      // `attach` keeps the old entry (same handle) and its stale closure.
      expect(listenerBefore, 'control: the old meta was listened to as the meta').toBeDefined()
      expect(world.internal.listened.get(oldMetaId), 'the listener bound as the meta is gone').not.toBe(listenerBefore)
      const victim = plan.objectAt(42).id
      oldMeta.change((doc) => {
        if (!Array.isArray(doc.deletedObjectIds)) doc.deletedObjectIds = []
        ;(doc.deletedObjectIds as string[]).push(victim)
      })
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      await world.settle()
      expect(before[`ro_objects:${victim}`], 'control: served before').toBeDefined()
      expect(await served(), 'nothing a user sees moved — the stale tombstone included').toEqual(before)
      expect(await coldBuildEqual(), 'the cold build composes the same rows from the new meta').toBe('equal')
      expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('a rotation after the roll writes into the NEW meta, and the superseded one does not move', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMetaId = String((await metaOf(world)).documentId)
      expect((await apply(world)).epoch).toMatchObject({ outcome: 'rolled' })
      const newMetaId = await expectRolledTo(world, oldMetaId)
      const oldHeads = A.getHeads((await world.find<Json>(`automerge:${oldMetaId}`)).doc() as A.Doc<unknown>)
      const listedBefore = readMetaUrls((await world.find<Json>(`automerge:${newMetaId}`)).doc() as never, 'editsObjectShardUrls')!.length

      await age(world, 1)
      const newMeta = (await world.find<Json>(`automerge:${newMetaId}`)).doc() as never
      expect(readMetaUrls(newMeta, 'editsObjectShardUrls')!.length, 'the rotated head joined the new meta').toBe(listedBefore + 1)
      expect(A.getHeads((await world.find<Json>(`automerge:${oldMetaId}`)).doc() as A.Doc<unknown>), 'the old meta took no write').toEqual(oldHeads)
      expect(await metaRows()).toEqual([newMetaId])
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('not due: the pass folds and rolls nothing; with nothing to fold either, it takes no lock at all', async () => {
    const world = await live()
    try {
      await ready(world)
      const first = await apply(world, { epoch: epochOptions(world, { now: notDueDay }) })
      expect(first).toMatchObject({ outcome: 'applied', epoch: null })
      expect(await epochs()).toEqual([])
      const second = await apply(world, { epoch: epochOptions(world, { now: notDueDay }) })
      expect(second).toMatchObject({ outcome: 'nothing-to-compact', epoch: null, exclusionProven: null })
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('AM_MODEL_EPOCHS off: nothing is rolled even when due', async () => {
    const world = await live()
    try {
      await ready(world)
      const result = await apply(world, { epoch: epochOptions(world, { enabled: false }) })
      expect(result).toMatchObject({ outcome: 'applied', epoch: null })
      expect(await epochs()).toEqual([])
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('nothing to fold but the epoch due: the pass takes the locks for the roll alone and reports the fold\'s answer', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMetaId = String((await metaOf(world)).documentId)
      expect(await apply(world, { epoch: epochOptions(world, { now: notDueDay }) })).toMatchObject({ outcome: 'applied', epoch: null })
      const result = await settled(() => apply(world))
      expect(result).toMatchObject({ outcome: 'nothing-to-compact' })
      expect(result.epoch).toMatchObject({ outcome: 'rolled' })
      expect(result.exclusionProven, 'the locks were taken').toBe(true)
      await expectRolledTo(world, oldMetaId)
    } finally {
      await world.stop()
    }
  }, 180_000)

  // THE CRASH BATTERY: a crash right after each step's durable action, then
  // the next pass. Before S6a nothing left the process: abandoned, and the
  // still-due epoch rolled again. From S6a on, rolled forward. Either way the
  // end state is the one shape, and nothing served moves.
  for (const crashAt of [...ROLL_STEPS, 'swap'] as Array<RollStep | 'swap'>) {
    it(`a crash after ${crashAt}, then the next pass: one published epoch, one model-meta, nothing served moves`, async () => {
      const world = await live()
      try {
        await ready(world)
        const oldMetaId = String((await metaOf(world)).documentId)
        const before = await served()
        const crash = (step: RollStep) => { if (step === crashAt) throw new Error(`crash after ${crashAt}`) }
        const afterSwap = () => { if (crashAt === 'swap') throw new Error('crash after swap') }
        await expect(apply(world, { epoch: epochOptions(world, { hooks: { afterStep: crash }, afterSwap }) })).rejects.toThrow(`crash after ${crashAt}`)
        const inFlight = (await epochs()).find((row) => row.state !== 'published' && row.state !== 'legacy')
        if (['S1'].includes(crashAt)) expect(inFlight, 'S1 writes no row').toBeUndefined()
        // The root never names a meta the allow-list refuses. Between the swap
        // and the root change it names the old meta, already a writable
        // `model-epoch-source`: admitted, not projected as the meta (the
        // window the epoch sweep's recovery closes, below).
        const named = idOf(String((await rootOf(world)).doc()!.modelMetaUrl))
        expect((await allowList()).get(named), `after ${crashAt}: the root's meta is allow-listed`)
          .toBe(crashAt === 'swap' ? 'model-epoch-source' : 'model-meta')
        if (crashAt === 'swap') {
          expect(named, 'the root still names the old meta').toBe(oldMetaId)
          expect(await staticEpochSweepWorkspaces(database.pool), 'the epoch sweep sees the roll in flight')
            .toContainEqual({ key, inFlight: true })
        }
        // A restart HERE, before any recovery: a cold client loads everything.
        await coldClientWitness(`after ${crashAt}, restarted before recovery`)

        // Report mode first: recovery runs there too, and rolls nothing new.
        const recovered = await settled(() => apply(world, { recoverOnly: true }))
        if (['S6a', 'swap', 'S6b'].includes(crashAt)) {
          expect(recovered.epoch, 'rolled forward in report mode').toMatchObject({ outcome: 'recovered' })
          await expectRolledTo(world, oldMetaId)
        }
        if (['S6a', 'swap', 'S6b', 'S7'].includes(crashAt)) {
          // S8 redone by the RECOVERY itself, in report mode, not left to the
          // next due roll (whose `ensureSuccessorHint` would mask its absence
          // below; QA mutant O2).
          const published = (await epochs()).find((row) => row.state === 'published')!
          const hinted = (await world.find<Json>(`automerge:${oldMetaId}`)).doc() as Record<string, unknown>
          expect(idOf(String(hinted.epochSuccessorRef ?? '')), `after ${crashAt}: S8 redone by the recovery pass`)
            .toBe(idOf(String(published.meta_url)))
        }
        const next = await settled(() => apply(world))
        expect(['S1', 'S2', 'S3', 'S4', 'S5'].includes(crashAt) ? next.epoch?.outcome : 'n/a')
          .toBe(['S1', 'S2', 'S3', 'S4', 'S5'].includes(crashAt) ? 'rolled' : 'n/a')
        await expectRolledTo(world, oldMetaId)
        // S8 was done, whichever step crashed (QA lens: nothing asserted it
        // after a crash at S7, so a recovery that skipped S8 survived). The
        // old meta's successor is the FIRST epoch after the legacy one: from
        // S6a on, the recovered epoch is published at the real clock while
        // the test's clock stays on `dueDay`, so the next pass rolls a second
        // epoch, whose own hint goes to the first epoch's meta.
        const rolled = (await epochs()).filter((row) => row.kind !== 'legacy' && row.state !== 'abandoned')
        expect(rolled.length, `after ${crashAt}: epochs rolled (the mechanism above)`)
          .toBe(['S6a', 'swap', 'S6b', 'S7', 'S8'].includes(crashAt) ? 2 : 1)
        const successor = rolled[0]!
        const hint = (await world.find<Json>(`automerge:${oldMetaId}`)).doc() as Record<string, unknown>
        expect(idOf(String(hint.epochSuccessorRef ?? '')), `after ${crashAt}: the old meta names its successor (S8)`)
          .toBe(idOf(String(successor.meta_url)))
        const { rows: hashed } = await database.pool.query<{ hashes: number }>(
          `SELECT COALESCE(cardinality(server_change_hashes), 0) AS hashes FROM read_model_model_epochs
            WHERE landscape_id = $1 AND version_id = $2 AND epoch_no = $3`, [key.landscapeId, key.versionId, successor.epoch_no])
        expect(hashed[0]?.hashes, `after ${crashAt}: the hint's change hash is recorded`).toBeGreaterThan(0)
        const abandoned = (await epochs()).filter((row) => row.state === 'abandoned')
        expect(abandoned.length, 'an attempt before S6a is abandoned, never published').toBe(['S2', 'S3', 'S4', 'S5'].includes(crashAt) ? 1 : 0)
        await world.settle()
        expect(await served()).toEqual(before)
        expect(await staticEpochSweepWorkspaces(database.pool), 'nothing left in flight').toContainEqual({ key, inFlight: false })
        // And after the recovery and the next roll, restarted again.
        const loaded = await coldClientWitness(`after ${crashAt}, recovered`)
        expect(loaded.map(idOf), 'the cold client loads the published meta').toContain(idOf(String((await rootOf(world)).doc()!.modelMetaUrl)))
      } finally {
        await world.stop()
      }
    }, 240_000)
  }

  it('a recovery after a restart gives back the predecessor meta it loads to redo S8', async () => {
    let world = await live()
    let oldMetaId: string
    try {
      await ready(world)
      oldMetaId = String((await metaOf(world)).documentId)
      const crash = (step: RollStep) => { if (step === 'S6b') throw new Error('crash after S6b') }
      await expect(apply(world, { epoch: epochOptions(world, { hooks: { afterStep: crash } }) })).rejects.toThrow('crash after S6b')
    } finally {
      await world.stop()
    }
    // The restart: a fresh process that holds neither meta of the old roll.
    world = await live()
    try {
      expect(cachedHandles(world.repo)[oldMetaId as DocumentId], 'control: the restarted process does not hold the old meta').toBeUndefined()
      const hashes = async () => (await database.pool.query<{ hashes: number }>(
        `SELECT COALESCE(cardinality(server_change_hashes), 0) AS hashes FROM read_model_model_epochs
          WHERE landscape_id = $1 AND version_id = $2 AND state = 'published'`, [key.landscapeId, key.versionId])).rows[0]?.hashes ?? 0
      expect(await hashes(), 'control: S8 is still owed before the recovery').toBe(0)
      // A BYSTANDER (delta lens F1): another caller loads, unleased, a
      // document the recovery has nothing to do with, inside the recovery's
      // awaits (its follow, after S7). The recovery must not give it back.
      let bystander: string | null = null
      const followed: boolean[] = []
      const follow = async () => {
        followed.push(await world.projector.followModelMetaRepoint())
        const shards = ((await rootOf(world)).doc()!.shardUrls as string[]).map(idOf)
        bystander = shards.find((id) => cachedHandles(world.repo)[id as DocumentId] === undefined) ?? null
        if (bystander) await world.find<Json>(`automerge:${bystander}`)
      }
      const recovered = await settled(() => apply(world, { recoverOnly: true, epoch: epochOptions(world, { follow }) }))
      expect(recovered.epoch, 'S7 and S8 redone by the recovery').toMatchObject({ outcome: 'recovered' })
      // The RECOVERY's follow, too, runs outside the rotation keys (QA lens
      // M6: without the deferral on this path it waited out its 30 s ceiling
      // and no assertion saw it).
      expect(followed, 'the recovery\'s follow completed, not its ceiling').toEqual([true])
      expect(await hashes(), 'control: S8 wrote the successor hint, so the recovery loaded the old meta').toBeGreaterThan(0)
      expect(cachedHandles(world.repo)[oldMetaId as DocumentId], 'the recovery gave the old meta back').toBeUndefined()
      expect(bystander, 'control: a registry shard was not resident when the follow ran').not.toBeNull()
      expect(cachedHandles(world.repo)[bystander! as DocumentId], 'the bystander loaded during the recovery stays').toBeDefined()
      const newMetaId = await expectRolledTo(world, oldMetaId)
      expect(cachedHandles(world.repo)[newMetaId as DocumentId], 'the meta the root names stays (the projector follows it)').toBeDefined()
    } finally {
      await world.stop()
    }
  }, 240_000)

  it('an open epoch forward journal: contended, nothing folded, nothing rolled', async () => {
    const world = await live()
    try {
      await ready(world)
      await database.pool.query(
        `INSERT INTO read_model_model_epoch_forwards (id, landscape_id, version_id, source_document_id, from_heads, to_heads, owner_instance)
         VALUES ('j-open', $1, $2, 'some-source', '{}', '{}', 'cell-b')`, [key.landscapeId, key.versionId])
      const result = await apply(world)
      expect(result.outcome).toBe('contended')
      expect(result.reason).toMatch(/epoch_forward_pending/)
      expect(await epochs()).toEqual([])
      expect(await q(`SELECT 1 FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2`)).toEqual([])
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('a fold interrupted after its commit is finished BEFORE the roll: the new meta does not list the folded segments', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMetaId = String((await metaOf(world)).documentId)
      const prefix = (await reportStaticBaselineCompaction({ db: database.pool, storage, workspace: key, sealedAt: 3, minSealed: 2 })).object.prefix
      expect(prefix.length, 'control: a prefix to fold').toBeGreaterThan(0)
      await expect(apply(world, { onPhase: (phase) => { if (phase === 'committed') throw new Error('crash after the commit') } }))
        .rejects.toThrow('crash after the commit')
      expect(await epochs(), 'the crash came before the roll').toEqual([])
      const result = await apply(world)
      expect(result.recovered).toBe(true)
      expect(result.epoch).toMatchObject({ outcome: 'rolled' })
      const newMetaId = await expectRolledTo(world, oldMetaId)
      const listed = readMetaUrls((await world.find<Json>(`automerge:${newMetaId}`)).doc() as never, 'editsObjectShardUrls')!.map(idOf)
      for (const id of prefix) expect(listed, `folded ${id} is not in the new meta`).not.toContain(id)
    } finally {
      await world.stop()
    }
  }, 180_000)

  // THE FOLLOW RUNS OUTSIDE THE ROTATION KEYS (CI 2026-12-14). The follow
  // projects the new ModelMeta, whose publish takes the `overlay-rotation:`
  // key with a BLOCKING `pg_advisory_xact_lock` (`synchronizeOverlaySegments`).
  // Awaited by the roll UNDER those keys, the two waited on each other until
  // the projector's 30 s ceiling: `followModelMetaRepoint` answered false
  // after 30 002 ms, and a compaction meanwhile was `contended`.
  it('a roll\'s follow COMPLETES, after the compaction gives back its rotation keys, well inside its ceiling', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMetaId = String((await metaOf(world)).documentId)
      const follows: Array<{ followed: boolean; ms: number }> = []
      const result = await apply(world, { epoch: epochOptions(world, {
        follow: async () => {
          const startedAt = Date.now()
          follows.push({ followed: await world.projector.followModelMetaRepoint(), ms: Date.now() - startedAt })
        },
      }) })
      expect(result.epoch).toMatchObject({ outcome: 'rolled' })
      await expectRolledTo(world, oldMetaId)
      expect(follows, 'one follow, after the publish').toHaveLength(1)
      expect(follows[0]!.followed, `the follow completed, not its ceiling (${follows[0]!.ms} ms)`).toBe(true)
      // A literal, not the constant under test (review-lenses).
      expect(follows[0]!.ms, 'well inside the 30 s ceiling').toBeLessThan(10_000)
    } finally {
      await world.stop()
    }
  }, 180_000)

  // A ROTATION BETWEEN THE SWAP AND THE FOLLOW'S RELOAD (architect lens,
  // 2026-12-14). The projector's descriptors still name the superseded meta;
  // a rotation then would list its child on that meta only, which the epoch
  // forwarder does not carry (overlay lists and heads are not adopted). The
  // window is reproduced as the roll's swap leaves it: the allow-list says
  // the meta is no longer `model-meta`, the descriptors were not reloaded.
  it('a rotation whose ModelMeta the allow-list no longer names stands down: no child, the meta unchanged; the control rotates', async () => {
    const world = await live()
    try {
      await ready(world)
      const meta = await metaOf(world)
      const metaId = String(meta.documentId)
      const headOf = () => String((meta.doc() as Record<string, unknown>).editsObjectShardUrl)
      // The allow-list AND the workspace claims (QA lens G4: standing down
      // after creating and claiming the child would leak an orphan).
      const documents = async () => Number((await q<{ n: string }>(
        `SELECT (SELECT count(*) FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2)
              + (SELECT count(*) FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2) AS n`))[0]!.n)
      const head = headOf()
      const before = await documents()
      const setMetaKind = (kind: string) => database.pool.query(
        `UPDATE read_model_static_documents SET kind = $4 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
        [key.landscapeId, key.versionId, metaId, kind])
      await setMetaKind('model-epoch-source')
      // No settle in between: a reload would re-read the allow-list and close
      // the window this reproduces.
      await world.internal.rotateOverlayHead(world.internal.descriptors.get(idOf(head))!, 'object')
      expect(headOf(), 'the superseded meta still names the same head').toBe(head)
      expect(await documents(), 'no child was registered').toBe(before)
      // The meta's row GONE from the allow-list (QA lens G7): the same.
      await setMetaKind('model-meta')
      const { rows: saved } = await database.pool.query<{ row: Json }>(
        `DELETE FROM read_model_static_documents d WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3
         RETURNING to_jsonb(d) AS row`, [key.landscapeId, key.versionId, metaId])
      expect(saved, 'control: the meta had its row').toHaveLength(1)
      await world.internal.rotateOverlayHead(world.internal.descriptors.get(idOf(head))!, 'object')
      expect(headOf(), 'no row: the meta still names the same head').toBe(head)
      expect(await documents(), 'no row: no child was registered').toBe(before - 1)
      await database.pool.query(
        `INSERT INTO read_model_static_documents SELECT * FROM jsonb_populate_record(NULL::read_model_static_documents, $1::jsonb)`,
        [JSON.stringify(saved[0]!.row)])
      // Control: the same rotation, the meta named again, does rotate.
      await world.settle()
      await world.internal.rotateOverlayHead(world.internal.descriptors.get(idOf(head))!, 'object')
      await world.settle()
      expect(headOf(), 'control: the rotation runs when the meta is current').not.toBe(head)
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('a committed fold naming a ModelMeta the root no longer names is refused, loudly, and stays committed', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMetaId = String((await metaOf(world)).documentId)
      expect((await apply(world)).epoch).toMatchObject({ outcome: 'rolled' })
      await expectRolledTo(world, oldMetaId)
      await database.pool.query(
        `INSERT INTO read_model_static_baseline_folds (landscape_id, version_id, fold_id, state, journal)
         VALUES ($1, $2, 'stale-fold', 'committed', $3::jsonb)`,
        [key.landscapeId, key.versionId, JSON.stringify({
          metaUrl: `automerge:${oldMetaId}`, folded: { object: [], connection: [] }, rewritten: [], added: [],
          listsBases: { object: false, connection: false }, seedId: 'fold:stale', plan: {},
        })])
      const lines: string[] = []
      const result = await apply(world, { recoverOnly: true, log: (line) => lines.push(line) })
      expect(result.outcome).toBe('blocked')
      expect(lines.some((line) => line.includes('ALERT') && line.includes('stale-fold')), 'logged as an alert').toBe(true)
      expect((await q<{ state: string }>(`SELECT state FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2 AND fold_id = 'stale-fold'`))[0]?.state).toBe('committed')
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('a follow that fails does not undo a published epoch: logged as an alert, and the next reload follows', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMetaId = String((await metaOf(world)).documentId)
      const events: Array<Record<string, unknown>> = []
      const result = await apply(world, { epoch: epochOptions(world, { follow: async () => { throw new Error('follow lost') }, log: (event) => events.push(event) }) })
      expect(result.epoch).toMatchObject({ outcome: 'rolled' })
      expect(events.some((event) => event.event === 'model_epoch.static.follow_failed' && event.alert === true)).toBe(true)
      const newMetaId = await expectRolledTo(world, oldMetaId)
      await world.internal.reloadDescriptors()
      expect(String(world.internal.descriptors.modelMetaOf(key)?.documentId)).toBe(newMetaId)
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('the memory bound for the epoch alone: nothing to fold, the epoch due, and no room for the ModelMeta replay: too-large, nothing rolled', async () => {
    const world = await live()
    try {
      await ready(world)
      expect(await apply(world, { epoch: epochOptions(world, { now: notDueDay }) })).toMatchObject({ outcome: 'applied', epoch: null })
      // Control: the same pass with room rolls (below), so the refusal is the memory's.
      const tight = (): CompactionMemoryUsage => ({ wasmBytes: 3.9 * 1024 ** 3, heapUsedBytes: 0, heapLimitBytes: 64 * 1024 ** 3 })
      const lines: string[] = []
      const refused = await apply(world, { memoryUsage: tight, log: (line) => lines.push(line) })
      expect(refused.outcome).toBe('too-large')
      expect(refused.reason).toMatch(/^model epoch: /)
      expect(refused.epoch).toBeNull()
      expect(await epochs(), 'nothing rolled').toEqual([])
      expect(lines.some((line) => line.includes('model epoch too-large'))).toBe(true)
      expect((await apply(world)).epoch, 'control: with room it rolls').toMatchObject({ outcome: 'rolled' })
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('due when planned, no longer due under the locks: the pass folds and rolls nothing', async () => {
    const world = await live()
    try {
      await ready(world)
      // The clock the pass reads: due at the pre-lock read, past it under the locks.
      let reads = 0
      const now = () => (reads++ === 0 ? dueDay() : notDueDay())
      const result = await apply(world, { epoch: epochOptions(world, { now }) })
      expect(reads, 'control: read before and under the locks').toBeGreaterThanOrEqual(2)
      expect(result).toMatchObject({ outcome: 'applied', epoch: null })
      expect(await epochs()).toEqual([])
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('the operator door epoch:resolve-repointing refuses a static workspace (it would skip the allow-list swap)', async () => {
    const world = await live()
    try {
      const refused = await applyEpochResolveRepointing({
        db: database.pool, connect: () => database.pool.connect(), key, repo: world.repo, rootUrl: seeded.rootUrl,
        config: { enabled: true, retain: 3, periodDays: 30 } as never,
        withLifecycleLock: async () => { throw new Error('control: never reached on a static workspace') },
      }, 'repoint')
      expect(refused).toMatchObject({ outcome: 'refused_static' })
    } finally {
      await world.stop()
    }
  }, 120_000)

  /** The periodic sweep of the cell that holds the workspace on the static plane. */
  const sweepDeps = (repo: Repo, world: Live): ModelEpochSweepDeps => ({
    repo, db: database.pool, connect: () => database.pool.connect(),
    residentProjectorInstanceId: () => null,
    staticFence: () => world.internal.modelEpochFence(key),
    owns: () => true, isShuttingDown: () => false, instanceId: 'cell-a',
    retire: { retain: 3, periodDays: 30 },
  } as unknown as ModelEpochSweepDeps)
  /** A sweep, again while the projector's own pass holds a rotation key for
   * a moment: the periodic sweep (10 min) is what production runs. */
  async function sweep(repo: Repo, world: Live, extra: Partial<ModelEpochSweepDeps> = {}) {
    for (let attempt = 0; ; attempt += 1) {
      const outcome = await sweepModelEpochs(key, { ...sweepDeps(repo, world), ...extra } as ModelEpochSweepDeps)
      const forwarded = (outcome as { forwarded?: { outcome?: string } }).forwarded?.outcome
      if (forwarded !== 'overlay_rotation_lock_contended' || attempt >= 50) return outcome
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  const sourceOutcome = (outcome: unknown, documentId: string) => (outcome as {
    forwarded?: { sources?: Array<{ documentId: string; outcome: string }> }
  }).forwarded?.sources?.find((source) => source.documentId === documentId)?.outcome

  it('an old client without intents writes a tombstone to the SUPERSEDED meta: forwarded to the new meta, and the static plane stops serving it', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMeta = await metaOf(world)
      const oldMetaId = String(oldMeta.documentId)
      // The old tab's copy, taken before the roll: it knows nothing of epochs.
      const stale = A.clone(oldMeta.doc() as A.Doc<Json>)
      expect((await apply(world)).epoch).toMatchObject({ outcome: 'rolled' })
      const newMetaId = await expectRolledTo(world, oldMetaId)
      const victim = plan.objectAt(40).id
      expect(await q(`SELECT 1 FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`, [key.landscapeId, key.versionId, victim]),
        'control: served').toHaveLength(1)
      const edited = A.change(stale, (doc) => {
        if (!Array.isArray(doc.deletedObjectIds)) doc.deletedObjectIds = []
        ;(doc.deletedObjectIds as string[]).push(victim)
      })
      oldMeta.update((local) => A.merge(local, A.clone(edited)))
      await world.repo.flush()
      const outcome = await sweep(world.repo, world)
      expect(sourceOutcome(outcome, oldMetaId)).toBe('forwarded')
      const newMeta = (await world.find<Json>(`automerge:${newMetaId}`)).doc()!
      expect(newMeta.deletedObjectIds as string[], 'the tombstone reached the current meta').toContain(victim)
      await world.settle()
      expect(await q(`SELECT 1 FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`, [key.landscapeId, key.versionId, victim]),
        'no longer served').toHaveLength(0)
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('an old client appending a shard URL to the superseded meta: not adopted on the static plane, and the source stays owed (never silent)', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMeta = await metaOf(world)
      const oldMetaId = String(oldMeta.documentId)
      const stale = A.clone(oldMeta.doc() as A.Doc<Json>)
      expect((await apply(world)).epoch).toMatchObject({ outcome: 'rolled' })
      const newMetaId = await expectRolledTo(world, oldMetaId)
      const stray = 'automerge:2N6ZfmmkGcDtExNeXTbxQ8jFmMPy'
      const edited = A.change(stale, (doc) => {
        const list = doc.objectShardUrls as unknown[]
        list.push(stray)
      })
      oldMeta.update((local) => A.merge(local, A.clone(edited)))
      await world.repo.flush()
      const events: Array<Record<string, unknown>> = []
      const outcome = await sweep(world.repo, world, { log: (event: Record<string, unknown>) => events.push(event) } as Partial<ModelEpochSweepDeps>)
      expect(sourceOutcome(outcome, oldMetaId)).not.toBe('forwarded')
      const newMeta = (await world.find<Json>(`automerge:${newMetaId}`)).doc()!
      expect(readMetaUrls(newMeta as never, 'objectShardUrls') ?? [], 'not adopted').not.toContain(stray)
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('the epoch sweep does not load an UNCHANGED superseded meta it does not hold; a late write still reaches it', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMetaId = String((await metaOf(world)).documentId)
      expect((await apply(world)).epoch).toMatchObject({ outcome: 'rolled' })
      const newMetaId = await expectRolledTo(world, oldMetaId)
      await world.repo.flush()
      // A repo that holds nothing: what a cell sees after idle eviction.
      const fresh = () => new Repo({ storage: new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true }), network: [], saveDebounceRate: 0 })
      // Until the source is found UNCHANGED (S8's own hint first advances
      // its cursor): that pass LOADS it, and records the fingerprint.
      let found = ''
      for (let pass = 0; pass < 4 && found !== 'unchanged'; pass += 1) {
        const first = fresh()
        found = String(sourceOutcome(await sweep(first, world), oldMetaId))
        if (found === 'unchanged') expect(cachedHandles(first)[oldMetaId as DocumentId], 'control: that pass loaded it').toBeDefined()
        await first.shutdown().catch(() => undefined)
      }
      expect(found, 'control: the source settles to unchanged').toBe('unchanged')

      const second = fresh()
      expect(sourceOutcome(await sweep(second, world), oldMetaId)).toBe('unchanged')
      expect(cachedHandles(second)[oldMetaId as DocumentId], 'the second pass never loaded it').toBeUndefined()
      await second.shutdown().catch(() => undefined)

      // The record is bound to the CURSOR (QA survivor O9): storage unchanged,
      // but the cursor moved by another writer — here to a head the document
      // does not hold, which writes nothing — is never skipped on the stale
      // record. Then the cursor goes back.
      const cursorOf = async () => (await database.pool.query<{ forward_cursor: string[] }>(
        'SELECT forward_cursor FROM read_model_model_epoch_docs WHERE document_id = $1', [oldMetaId])).rows[0]!.forward_cursor
      const cursor = await cursorOf()
      await database.pool.query('UPDATE read_model_model_epoch_docs SET forward_cursor = $2::text[] WHERE document_id = $1', [oldMetaId, ['f'.repeat(64)]])
      const moved = fresh()
      expect(sourceOutcome(await sweep(moved, world), oldMetaId), 'a moved cursor is not skipped').toBe('missing-cursor-heads')
      await moved.shutdown().catch(() => undefined)
      await database.pool.query('UPDATE read_model_model_epoch_docs SET forward_cursor = $2::text[] WHERE document_id = $1', [oldMetaId, cursor])
      expect(await cursorOf(), 'control: the cursor is back').toEqual(cursor)

      // A late write lands in storage (another cell's repo): seen, forwarded.
      const writer = fresh()
      const oldMeta = await writer.find<Json>(`automerge:${oldMetaId}` as AutomergeUrl)
      await oldMeta.whenReady()
      const victim = plan.objectAt(41).id
      oldMeta.change((doc) => {
        if (!Array.isArray(doc.deletedObjectIds)) doc.deletedObjectIds = []
        ;(doc.deletedObjectIds as string[]).push(victim)
      })
      await writer.flush()
      await writer.shutdown().catch(() => undefined)
      const third = fresh()
      expect(sourceOutcome(await sweep(third, world), oldMetaId), 'the change is seen').toBe('forwarded')
      const newMeta = (await third.find<Json>(`automerge:${newMetaId}` as AutomergeUrl))
      await newMeta.whenReady()
      expect(newMeta.doc()!.deletedObjectIds as string[]).toContain(victim)
      await third.shutdown().catch(() => undefined)
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('a RESIDENT superseded meta never records the storage fingerprint: another process\'s write in storage is forwarded once the handle is gone', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMetaId = String((await metaOf(world)).documentId)
      expect((await apply(world)).epoch).toMatchObject({ outcome: 'rolled' })
      const newMetaId = await expectRolledTo(world, oldMetaId)
      await world.repo.flush()
      // This cell holds the superseded meta, its cursor caught up.
      await world.find<Json>(`automerge:${oldMetaId}`)
      let found = ''
      for (let pass = 0; pass < 4 && found !== 'unchanged'; pass += 1) {
        found = String(sourceOutcome(await sweep(world.repo, world), oldMetaId))
      }
      expect(found, 'control: caught up').toBe('unchanged')
      // Another process (a stale cell, an offline CLI) saves a late write.
      const other = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [], saveDebounceRate: 0 })
      const victim = plan.objectAt(43).id
      try {
        const stale = await other.find<Json>(`automerge:${oldMetaId}` as AutomergeUrl)
        await stale.whenReady()
        stale.change((doc) => {
          if (!Array.isArray(doc.deletedObjectIds)) doc.deletedObjectIds = []
          ;(doc.deletedObjectIds as string[]).push(victim)
        })
        await other.flush()
      } finally {
        await other.shutdown().catch(() => undefined)
      }
      // This cell's resident handle does not see it: unchanged, and it must
      // NOT record a fingerprint that covers that write.
      expect(sourceOutcome(await sweep(world.repo, world), oldMetaId), 'resident: heads still at the cursor').toBe('unchanged')
      expect((await q<{ unchanged_storage_key: string | null }>(
        'SELECT unchanged_storage_key FROM read_model_model_epoch_docs WHERE document_id = $1', [oldMetaId]))[0]?.unchanged_storage_key ?? null,
      'nothing recorded from a resident handle').toBeNull()
      // The handle gone (idle eviction, a restart): the write is seen and forwarded.
      const fresh = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true }), network: [], saveDebounceRate: 0 })
      try {
        expect(sourceOutcome(await sweep(fresh, world), oldMetaId), 'forwarded, not skipped').toBe('forwarded')
        const newMeta = await fresh.find<Json>(`automerge:${newMetaId}` as AutomergeUrl)
        await newMeta.whenReady()
        expect(newMeta.doc()!.deletedObjectIds as string[]).toContain(victim)
      } finally {
        await fresh.shutdown().catch(() => undefined)
      }
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('a client offline PAST RETENTION re-uploads the superseded meta: admitted, never forwarded, and told epochRetired, never acknowledged durable', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMeta = await metaOf(world)
      const oldMetaId = String(oldMeta.documentId)
      // The offline tab's copy, taken before the roll.
      const offline = A.clone(oldMeta.doc() as A.Doc<Json>)
      expect((await apply(world)).epoch).toMatchObject({ outcome: 'rolled' })
      const newMetaId = await expectRolledTo(world, oldMetaId)
      // Retention reached it: the end of the retirement walk (GC swept it,
      // the row says `retired`). Driven here by its row; the walk itself is
      // modelEpochRetire's, tested on the shared tables.
      await world.repo.flush()
      await database.pool.query("UPDATE read_model_model_epoch_docs SET state = 'retired' WHERE document_id = $1", [oldMetaId])
      // The tab comes back with an edit made offline.
      const victim = plan.objectAt(44).id
      const edited = A.change(offline, (doc) => {
        if (!Array.isArray(doc.deletedObjectIds)) doc.deletedObjectIds = []
        ;(doc.deletedObjectIds as string[]).push(victim)
      })
      // Admitted: still allow-listed, writable (a restarted server agrees).
      expect((await allowList()).get(oldMetaId)).toBe('model-epoch-source')
      const restarted = new WorkspaceDocIndex(new Repo({ network: [] }), database.pool, { durable: true })
      expect(await restarted.resolveDocWorkspace(oldMetaId), 'admitted, not refused').toEqual(key)
      oldMeta.update((local) => A.merge(local, A.clone(edited)))
      await world.repo.flush()
      // What the tab asks for its edit: NOT durable, and epochRetired — the
      // signal on which it collects its differences and offers the export
      // (src/lib/automerge/epochRetiredDiff.ts, the field-merge rule). Never a silent "synced".
      const [answer] = await acknowledgeDurableHeads(world.repo, database.pool, key,
        [{ documentId: oldMetaId, heads: A.getHeads(edited) }])
      expect(answer).toMatchObject({ documentId: oldMetaId, durable: false, epochRetired: true })
      // And nothing carries it into the current meta: a retired document is
      // not a forwarding source.
      const outcome = await sweep(world.repo, world)
      expect(sourceOutcome(outcome, oldMetaId), 'not a source').toBeUndefined()
      expect(((await world.find<Json>(`automerge:${newMetaId}`)).doc()!.deletedObjectIds as string[] | undefined) ?? []).not.toContain(victim)
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('a stuck roll (the root repointed by a non-epoch writer mid-roll) fails every pass LOUDLY, and moves nothing', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMetaId = String((await metaOf(world)).documentId)
      const crash = (step: RollStep) => { if (step === 'S6a') throw new Error('crash after S6a') }
      await expect(apply(world, { epoch: epochOptions(world, { hooks: { afterStep: crash } }) })).rejects.toThrow('crash after S6a')
      expect((await epochs()).some((row) => row.state === 'repointing'), 'control: a roll in flight past S6a').toBe(true)
      // A non-epoch writer (a script's mistake) points the root elsewhere.
      const stray = world.repo.create<Json>({ stray: true })
      const root = await rootOf(world)
      root.change((doc) => { doc.modelMetaUrl = stray.url })
      await world.repo.flush()
      const before = await served()
      const allowed = await allowList()
      for (const mode of [{ recoverOnly: true }, {}] as const) {
        const lines: string[] = []
        await expect(apply(world, { ...mode, log: (line) => lines.push(line) })).rejects.toThrow(/root names/)
        expect(lines.some((line) => line.includes('ALERT') && line.includes('model epoch recovery stuck')), `ALERT logged (${JSON.stringify(mode)})`).toBe(true)
      }
      expect(await epochs().then((rows) => rows.find((row) => row.state === 'repointing')), 'still in flight: the gauge stays up').toBeDefined()
      expect(await staticEpochSweepWorkspaces(database.pool)).toContainEqual({ key, inFlight: true })
      expect(await served(), 'nothing served moved').toEqual(before)
      expect(await allowList(), 'nothing allow-listed moved').toEqual(allowed)
      expect(await q(`SELECT 1 FROM read_model_static_baseline_folds WHERE landscape_id = $1 AND version_id = $2 AND state = 'committed'`), 'no fold ran').toEqual([])
      expect(oldMetaId).not.toBe(stray.documentId)
    } finally {
      await world.stop()
    }
  }, 180_000)

  // QA survivors O1, O7, O3: each pins a guard no test reached.
  it('AM_MODEL_EPOCHS turned off with a roll in flight: the pass still recovers it, and rolls nothing new', async () => {
    const world = await live()
    try {
      await ready(world)
      const oldMetaId = String((await metaOf(world)).documentId)
      const crash = (step: RollStep) => { if (step === 'S6a') throw new Error('crash after S6a') }
      await expect(apply(world, { epoch: epochOptions(world, { hooks: { afterStep: crash } }) })).rejects.toThrow('crash after S6a')
      expect((await epochs()).some((row) => row.state === 'repointing'), 'control: a roll in flight past S6a').toBe(true)
      const off = await settled(() => apply(world, { epoch: epochOptions(world, { enabled: false }) }))
      expect(off.epoch, 'recovered with the flag off').toMatchObject({ outcome: 'recovered' })
      await expectRolledTo(world, oldMetaId)
      expect((await epochs()).filter((row) => row.kind !== 'legacy' && row.state !== 'abandoned').length, 'nothing new rolled').toBe(1)
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('a recovery the pass may not write (the static fence lost under the locks) refuses the pass: not-owned, nothing folded or rolled', async () => {
    const world = await live()
    try {
      await ready(world)
      const crash = (step: RollStep) => { if (step === 'S6a') throw new Error('crash after S6a') }
      await expect(apply(world, { epoch: epochOptions(world, { hooks: { afterStep: crash } }) })).rejects.toThrow('crash after S6a')
      const rowsBefore = await epochs()
      // The fence holds for the pass's entry check, and is gone by the time
      // the recovery asks (`mayWrite`, its first question): the recovery
      // answers `skipped`. The control below fails if any read comes between.
      let asked = 0
      const result = await settled(() => {
        asked = 0
        return apply(world, { staticFence: () => (++asked <= 1 ? world.internal.modelEpochFence(key) : null) })
      })
      expect(result.epoch, 'control: the recovery itself was refused the write').toMatchObject({ outcome: 'skipped', reason: 'not_owned' })
      expect(result.outcome, 'refused').toBe('not-owned')
      expect(String(result.reason)).toMatch(/model epoch recovery: not_owned/)
      expect(await epochs(), 'no epoch row moved').toEqual(rowsBefore)
    } finally {
      await world.stop()
    }
  }, 180_000)

  it('the roll\'s durability check reads storage: heads it does not hold, or a document it never stored, are NOT durable', async () => {
    const world = await live()
    let refused: MockInstance<typeof storage.save> | undefined
    try {
      await ready(world)
      const meta = await metaOf(world)
      await world.repo.flush()
      const root = await rootOf(world)
      const ports = staticEpochRollPorts({
        repo: world.repo, db: database.pool, key, rootUrl: String(root.url), fenced: (fn) => fn(database.pool),
        mayWrite: () => true, sessionAlive: () => true, options: epochOptions(world),
      })
      const heads = A.getHeads(meta.doc() as A.Doc<unknown>)
      expect(await ports.verifyDurable([{ documentId: meta.documentId, heads }]), 'control: stored at its heads').toBe(true)
      expect(await ports.verifyDurable([{ documentId: meta.documentId, heads: ['0'.repeat(64)] }]), 'other heads').toBe(false)
      // Kept out of storage for certain: this Repo saves a new document by
      // itself, at once, so "not flushed yet" was only a matter of speed.
      const { documentId: neverStored } = parseAutomergeUrl(generateAutomergeUrl())
      const save = storage.save.bind(storage)
      refused = vi.spyOn(storage, 'save').mockImplementation(async (chunk, data) => {
        if (chunk[0] !== neverStored) await save(chunk, data)
      })
      const unsaved = world.repo.import<Json>(A.save(A.from({ never: 'stored' })), { docId: neverStored })
      await world.repo.flush([neverStored])
      expect(refused.mock.calls.some(([chunk]) => chunk[0] === neverStored), 'control: the Repo did try to save it').toBe(true)
      expect((await database.pool.query(`SELECT 1 FROM automerge_storage WHERE split_part(key, '/', 1) = $1`, [neverStored])).rows).toEqual([])
      expect(await ports.verifyDurable([{ documentId: unsaved.documentId, heads: A.getHeads(unsaved.doc()!) }]), 'never stored').toBe(false)
    } finally {
      refused?.mockRestore()
      await world.stop()
    }
  }, 180_000)

  it('the swap is idempotent, and refuses to leave two model-meta rows', async () => {
    const world = await live()
    try {
      const oldMetaId = String((await metaOf(world)).documentId)
      const fence = world.internal.modelEpochFence(key)!
      const client = await database.pool.connect()
      try {
        const fenced = fence(client)
        await fenced((tx) => swapStaticModelMeta(tx, key, oldMetaId, 'new-meta-doc'))
        const once = await allowList()
        await fenced((tx) => swapStaticModelMeta(tx, key, oldMetaId, 'new-meta-doc'))
        expect(await allowList(), 'run twice: the same allow-list').toEqual(once)
        expect(once.get('new-meta-doc')).toBe('model-meta')
        expect(once.get(oldMetaId)).toBe('model-epoch-source')
        await database.pool.query(
          `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, 'third-meta', 'model-meta')`,
          [key.landscapeId, key.versionId])
        await expect(fenced((tx) => swapStaticModelMeta(tx, key, oldMetaId, 'new-meta-doc'))).rejects.toThrow(/2 model-meta/)
      } finally {
        client.release()
      }
    } finally {
      await world.stop()
    }
  }, 120_000)
})
