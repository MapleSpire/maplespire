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

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, generateAutomergeUrl, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { isBaselineDocumentKind, setWorkspaceDocumentsRegistrationForTest } from '../rbac/docScope.js'
import { withLifecycleApplyLock } from '../maintenance/lifecycleApplyLock.js'
import { buildPromotionAllowList } from '../maintenance/promoteSummaryWorkspace.js'
import { readMetaUrl, readMetaUrls, writeMetaUrl, writeMetaUrls } from '../modelMetaUrls.js'
import { ensureReadModelSchema } from './schema.js'
import { startReadModelProjector } from './projectorService.js'
import { readProjectionAcknowledgement } from './compaction.js'
import { runWorkspaceCompaction, type WorkspaceCompactionDeps } from './workspaceCompaction.js'
import { modelEpochConfig } from './modelEpochConfig.js'
import { firstRollDate } from './modelEpochStep.js'
import { countModelEpochBlockers } from './modelEpochStore.js'
import { sweepModelEpochs, type ModelEpochSweepDeps } from './modelEpochSweep.js'
import { markStaticReadModelWorkspace } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import type { WorkspaceKey } from './projector.js'

/**
 * the summary-workspace work — `model-epoch-late-writes` on the STATIC plane.
 *
 * The scenario of the exit criterion, against real PostgreSQL storage: a
 * workspace ROLLS a ModelMeta epoch on the ordinary plane (a real compaction
 * pass), is then PROMOTED to the static plane (the promotion's allow-list
 * built by the real `buildPromotionAllowList`, its static row, the ordinary
 * projector released, the static projector holding the workspace), and
 * Marie, offline since before the roll, comes back: her edits land on the
 * SUPERSEDED epoch's base shard and ModelMeta.
 *
 * Before the summary-workspace work, nothing carried them: the epoch sweep needs a RESIDENT
 * ordinary projector for its write fence (`not_resident` for ever on a
 * static workspace), the promotion did not allow-list the superseded
 * documents (`resolveDurable` refuses an unlisted document of a static
 * workspace, so her sync could not even complete), and the promotion refused
 * the workspace outright while any of them was still live.
 *
 * Now the sweep runs under the STATIC plane's own fence, and the forwarder
 * routes a base entity into the static WRITE HEAD (a static baseline is
 * frozen: nothing projects a write into it), never into a base shard.
 *
 * Isolated schema, TEST_DATABASE_URL; skips without a database.
 */
const connection = process.env.TEST_DATABASE_URL
const suite = describe.skipIf(!connection)
const WS: WorkspaceKey = { landscapeId: 'ls-static-epoch', versionId: 'v1' }
let db: IsolatedSchemaDb

type Entity = { id: string; [field: string]: unknown }
type Meta = Record<string, unknown>
type Shard = { objects: Record<string, Entity> }
type ConnShard = { connections: Record<string, Entity> }

async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 20_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = await fn()
    if (ok(v)) return v
    if (Date.now() - start > ms) return v
    await new Promise((r) => setTimeout(r, 25))
  }
}
const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms))
const storageRepo = () => new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 60_000 })
const claim = (documentId: string) => db.pool.query(
  'INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
  [documentId, WS.landscapeId, WS.versionId])

/** The forwarder suite's workspace (`modelEpochForwarder.integration.test.ts`):
 * a base shard, an overlay head, a ModelMeta with a group, a registry, a root;
 * Marie's offline replicas of the base shard and the meta taken now. */
async function workspace(repo: Repo) {
  const base = repo.create<Shard>({
    objects: {
      b: { id: 'b', name: 'Base B', type: 'system' },
      c: { id: 'c', name: 'Base C', type: 'system', tags: ['x'] },
    },
  })
  const head = repo.create({ objects: { h: { id: 'h', name: 'Head H', type: 'system' } }, writeBatchIds: [] })
  const connHead = repo.create({ connections: {}, writeBatchIds: [] })
  // A connection BASE shard (QA lens: the static routing and tombstones of
  // the connection collection had no case at all).
  const connBase = repo.create<ConnShard>({
    connections: { k1: { id: 'k1', fromId: 'b', toId: 'c', label: 'Base K1' } },
  })
  const meta = repo.create<Meta>({
    objectShardUrls: [base.url, head.url], connectionShardUrls: [connBase.url, connHead.url],
    editsObjectShardUrl: head.url, editsObjectShardUrls: [head.url],
    editsConnectionShardUrl: connHead.url, editsConnectionShardUrls: [connHead.url],
    groups: { g0: { id: 'g0', name: 'G0' } },
  })
  const registry = repo.create({ diagrams: {} })
  const root = repo.create<Meta>({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [registry.url] })
  const handles = [base, head, connHead, connBase, meta, registry, root]
  await Promise.all(handles.map((h) => h.whenReady()))
  await repo.flush()
  for (const handle of handles) await claim(String(handle.documentId))
  const marieBase = A.clone(base.doc() as A.Doc<Shard>, { actor: 'aa'.repeat(16) })
  const marieMeta = A.clone(meta.doc() as A.Doc<Meta>, { actor: 'aa'.repeat(16) })
  const marieConnBase = A.clone(connBase.doc() as A.Doc<ConnShard>, { actor: 'aa'.repeat(16) })
  return { repo, root, meta, base, head, connBase, registry, marieBase, marieMeta, marieConnBase }
}
type World = Awaited<ReturnType<typeof workspace>>

function projectorFleet(ws: World) {
  let instance: string | null = null
  let stop: (() => void) | null = null
  const startOne = async () => {
    stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS, undefined, 0, undefined, undefined, undefined,
      (id) => { instance = id })
  }
  const fleet: WorkspaceCompactionDeps['fleet'] = {
    isResident: () => stop !== null,
    ensure: async () => { if (!stop) await startOne(); return true },
    release: () => { stop?.(); stop = null },
    residentProjectorInstanceId: () => instance,
  }
  return { fleet, start: startOne, stop: () => { stop?.(); stop = null; instance = null } }
}

const passDeps = (ws: World, fleet: WorkspaceCompactionDeps['fleet']): WorkspaceCompactionDeps => ({
  repo: ws.repo, rootUrl: ws.root.url, db: db.pool, fleet, connect: () => db.pool.connect(),
  ownership: { owns: () => true }, isShuttingDown: () => false, log: () => {}, warn: () => {},
  modelEpochs: {
    config: modelEpochConfig({ AM_MODEL_EPOCHS: 'on' }),
    instanceId: 'cell-a',
    now: () => firstRollDate(WS, 30),
    withLifecycleLock: async (critical) => {
      const locked = await withLifecycleApplyLock(db.pool, WS, () => critical())
      return locked.granted ? { granted: true, value: locked.value } : { granted: false }
    },
  },
} as WorkspaceCompactionDeps)

const roData = async (id: string) => (await db.pool.query<{ data: Record<string, unknown> }>(
  'SELECT data FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3', [WS.landscapeId, WS.versionId, id],
)).rows[0]?.data

/** A real roll on the ORDINARY plane: epoch 1 published, the old base shard
 * and the old meta superseded (late-write sources). */
async function rolled(ws: World) {
  const projector = projectorFleet(ws)
  await projector.start()
  await until(() => readProjectionAcknowledgement(db.pool, WS), (ack) => ack.acknowledged)
  const outcome = await runWorkspaceCompaction(WS, passDeps(ws, projector.fleet))
  expect(outcome.epoch, 'anti-void: the ordinary plane rolled epoch 1').toMatchObject({ outcome: 'rolled', epochNo: 1 })
  await until(() => readProjectionAcknowledgement(db.pool, WS), (ack) => ack.acknowledged)
  const metaUrl = (ws.root.doc() as Meta).modelMetaUrl as string
  const currentMeta = await ws.repo.find<Meta>(metaUrl as AutomergeUrl)
  const currentBase = await ws.repo.find<Shard>(readMetaUrls(currentMeta.doc(), 'objectShardUrls')![0] as AutomergeUrl)
  const headUrl = readMetaUrl(currentMeta.doc(), 'editsObjectShardUrl')!
  const staticHead = await ws.repo.find<Shard>(headUrl as AutomergeUrl)
  return { projector, currentMeta, currentBase, staticHead }
}

/** Every superseded epoch document a client may still write: what the
 * promotion must allow-list (the predicate is the test's own, on purpose —
 * an independent reading of the protocol tables). */
async function supersededDocuments(): Promise<string[]> {
  const { rows } = await db.pool.query<{ document_id: string }>(
    `SELECT document_id FROM read_model_model_epoch_docs
      WHERE landscape_id = $1 AND version_id = $2 AND superseded_epoch IS NOT NULL
        AND state IN ('live', 'retiring', 'pinned') ORDER BY document_id`,
    [WS.landscapeId, WS.versionId])
  return rows.map((r) => r.document_id)
}

/** What the promotion leaves: the allow-list (the real builder), the static
 * row, the state row's fence held by the lifecycle transition, the ordinary
 * projector released, and a static projector that knows the workspace's root
 * and ModelMeta (its descriptor reload). */
async function promoted(ws: World, r: Awaited<ReturnType<typeof rolled>>, options: { markStatic?: boolean } = {}) {
  r.projector.stop()
  await settle(200)
  const writeHead = ws.repo.create({ diagrams: {} })
  await writeHead.whenReady()
  const sources = await supersededDocuments()
  const { entries } = buildPromotionAllowList({
    rootUrl: ws.root.url,
    root: ws.root.doc() as Record<string, unknown>,
    modelMeta: r.currentMeta.doc() as Record<string, unknown>,
    registries: [ws.registry.doc() as Record<string, unknown>],
    writeHeadUrl: writeHead.url,
    diagramDocUrls: new Map(),
    epochLateWriteSources: sources,
  } as Parameters<typeof buildPromotionAllowList>[0])
  await db.pool.query(
    `INSERT INTO read_model_projection_state (landscape_id, version_id, write_fence)
     VALUES ($1, $2, 'lifecycle:promote:under-test')
     ON CONFLICT (landscape_id, version_id) DO UPDATE SET write_fence = EXCLUDED.write_fence`,
    [WS.landscapeId, WS.versionId])
  if (options.markStatic !== false) {
    await markStaticReadModelWorkspace(db.pool, WS, 'promoted', entries as never)
  }
  const statik = new StaticDeltaProjector(ws.repo, db.pool)
  const internal = statik as unknown as { descriptors: Map<string, Record<string, unknown>> }
  const describe = (handle: DocHandle<unknown>, kind: string) => {
    internal.descriptors.set(handle.documentId, { ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null })
  }
  describe(ws.root as DocHandle<unknown>, 'root')
  describe(r.currentMeta as DocHandle<unknown>, 'model-meta')
  describe(r.staticHead as DocHandle<unknown>, 'object-overlay')
  return { statik, entries, sources }
}

/** Marie's offline session arrives on the OLD epoch's documents (a sync merge). */
function marieSyncs(ws: World, base: (d: Shard) => void, meta?: (m: Meta) => void) {
  const nextBase = A.change(ws.marieBase, base)
  ws.base.update((local) => A.merge(local, A.clone(nextBase)))
  if (meta) {
    const nextMeta = A.change(ws.marieMeta, meta)
    ws.meta.update((local) => A.merge(local, A.clone(nextMeta)))
  }
}

/** Marie's offline edit of the old connection base shard, synced. */
function marieSyncsConnection(ws: World, edit: (d: ConnShard) => void) {
  const next = A.change(ws.marieConnBase, edit)
  ws.connBase.update((local) => A.merge(local, A.clone(next)))
}

/** The periodic sweep of a cell that owns the workspace and holds it on the
 * STATIC plane: no ordinary projector is resident. */
function sweepDeps(ws: World, statik: StaticDeltaProjector, over: Partial<ModelEpochSweepDeps> = {}): ModelEpochSweepDeps {
  return {
    repo: ws.repo, db: db.pool, connect: () => db.pool.connect(),
    residentProjectorInstanceId: () => null,
    staticFence: (key: WorkspaceKey) => (statik as unknown as {
      modelEpochFence(key: WorkspaceKey): unknown
    }).modelEpochFence?.(key) ?? null,
    owns: () => true, isShuttingDown: () => false, instanceId: 'cell-a',
    retire: { retain: 3, periodDays: 30 },
    ...over,
  } as ModelEpochSweepDeps
}

/** The static projector's passes over the ModelMeta and the head, as their
 * change listeners would run them. */
async function projectStatic(statik: StaticDeltaProjector, handles: Array<[DocHandle<unknown>, string]>, revision: number) {
  const internal = statik as unknown as { project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void> }
  for (const [handle, kind] of handles) {
    await db.pool.query(
      `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE SET revision = EXCLUDED.revision`,
      [WS.landscapeId, WS.versionId, handle.documentId, revision])
    await internal.project({ ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null }, handle)
  }
}

const sourceOutcome = (outcome: unknown, documentId: string) => (outcome as {
  forwarded?: { sources?: Array<{ documentId: string; outcome: string }> }
}).forwarded?.sources?.find((s) => s.documentId === documentId)?.outcome

suite('model epoch late writes on the static plane (real roll, promotion, static projector)', () => {
  beforeAll(async () => {
    db = await createIsolatedSchemaDb(connection!, 'static_model_epochs')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query(`CREATE TABLE scopes (kind TEXT, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    await db.pool.query(`CREATE TABLE landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL)`)
    await db.pool.query(`CREATE TABLE versions (id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, label TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB)`)
    await db.pool.query(`INSERT INTO landscapes VALUES ('ls-static-epoch', 'f')`)
    await db.pool.query(`INSERT INTO versions VALUES ('v1', 'ls-static-epoch', 'v', 'automerge:root')`)
  })
  afterAll(async () => { await settle(500); await db?.teardown() })
  let restoreRegistration: () => void = () => {}
  beforeEach(async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await db.pool.query(`TRUNCATE automerge_storage, automerge_document_workspace, ro_objects, ro_connections, ro_groups,
          read_model_projection_state, read_model_change_events, read_model_overlay_batch_acks,
          read_model_overlay_entity_bases, read_model_ordinary_head_retirements, read_model_document_watermarks,
          read_model_ordinary_chain_folds, read_model_model_epochs, read_model_model_epoch_docs, read_model_model_epoch_forwards,
          read_model_model_epoch_forward_writes, read_model_model_epoch_overrides, read_model_model_epoch_discards,
          read_model_static_workspaces, read_model_static_documents, read_model_static_document_queue CASCADE`)
        break
      } catch (error) {
        if ((error as { code?: string }).code !== '40P01' || attempt >= 5) throw error
        await settle(200)
      }
    }
    restoreRegistration = setWorkspaceDocumentsRegistrationForTest(async ({ landscapeId, versionId, documentIds }) => {
      for (const documentId of documentIds) {
        await db.pool.query(
          'INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [documentId, landscapeId, versionId])
      }
      return { claimed: documentIds, alreadyOurs: [], foreign: [], missingVersion: false }
    })
  })
  afterEach(() => { restoreRegistration() })

  // THE EXIT CRITERION (3) at the unit of the server: a roll before the
  // promotion, an offline edit replayed after it, visible. The mutant that
  // takes the forwarding away (the sweep `not_resident` on a static
  // workspace, as before) leaves the static head empty and `ro_objects` on
  // the base value.
  it('Marie\'s late base edit after the promotion reaches the static write head and ro_objects; the frozen base shard is untouched', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    expect(r.staticHead.doc()!.objects.c, 'anti-void: the static head does not hold c before the late write').toBeUndefined()
    const baseHeadsBefore = [...A.getHeads(r.currentBase.doc() as A.Doc<unknown>)]
    marieSyncs(ws, (d) => { d.objects.c!.name = 'Marie C (offline)' })
    await ws.repo.flush([ws.base.documentId])

    // An ordinary projector still RESIDENT (pinned) on the workspace promoted
    // underneath it (review lenses): the static fence must still be chosen.
    const outcome = await sweepModelEpochs(WS, sweepDeps(ws, statik, { residentProjectorInstanceId: () => 'ordinary-still-resident' }))
    expect(outcome.outcome, 'the sweep runs on a static workspace').toBe('swept')
    expect(sourceOutcome(outcome, String(ws.base.documentId))).toBe('forwarded')
    expect(r.staticHead.doc()!.objects.c, 'the whole entity, the late field over the served base value')
      .toEqual({ id: 'c', name: 'Marie C (offline)', type: 'system', tags: ['x'] })
    expect([...A.getHeads(r.currentBase.doc() as A.Doc<unknown>)], 'the frozen baseline shard is never written')
      .toEqual(baseHeadsBefore)
    const { rows: cursor } = await db.pool.query<{ forward_cursor: string[] }>(
      'SELECT forward_cursor FROM read_model_model_epoch_docs WHERE document_id = $1', [String(ws.base.documentId)])
    expect([...cursor[0]!.forward_cursor].sort(), 'the cursor moved to what was carried')
      .toEqual([...A.getHeads(ws.base.doc() as A.Doc<unknown>)].sort())

    await projectStatic(statik, [[r.currentMeta as DocHandle<unknown>, 'model-meta'], [r.staticHead as DocHandle<unknown>, 'object-overlay']], 1)
    expect(await roData('c'), 'the static plane serves Marie\'s value').toMatchObject({ name: 'Marie C (offline)' })

    // Nothing new: a second sweep writes nothing.
    const headHeads = [...A.getHeads(r.staticHead.doc() as A.Doc<unknown>)]
    await sweepModelEpochs(WS, sweepDeps(ws, statik))
    expect([...A.getHeads(r.staticHead.doc() as A.Doc<unknown>)]).toEqual(headHeads)
    statik.stop()
  }, 60_000)

  // The field-merge rule on the static plane: an entity the static plane DELETED (a
  // tombstone in the current ModelMeta) is not resurrected by a late edit; the
  // edit is an override offered for re-application.
  it('a late edit of an entity the static plane tombstoned is not resurrected: it is recorded as an override', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    // An OLDER overlay segment still holding `c` (written before the delete):
    // without the tombstone check it would be the served value, copied into
    // the head (mutant A3, round 2 — the lazy baseline no longer loads a
    // tombstoned path, so the baseline alone cannot witness it).
    const older = ws.repo.create<Shard>({ objects: { c: { id: 'c', name: 'C in an older segment' } } } as unknown as Shard)
    await ws.repo.flush([older.documentId])
    r.currentMeta.change((m) => {
      (m as Meta).deletedObjectIds = ['c']
      writeMetaUrls(m as object, 'editsObjectShardUrls', [older.url, r.staticHead.url])
    })
    marieSyncs(ws, (d) => { d.objects.c!.name = 'Marie C (offline)' })
    await ws.repo.flush()

    const outcome = await sweepModelEpochs(WS, sweepDeps(ws, statik))
    expect(outcome.outcome).toBe('swept')
    expect(r.staticHead.doc()!.objects.c, 'not copied into the head from the frozen base').toBeUndefined()
    const { rows } = await db.pool.query<{ entity_id: string; reason: string; target_doc: string }>(
      'SELECT entity_id, reason, target_doc FROM read_model_model_epoch_overrides WHERE landscape_id = $1 AND version_id = $2',
      [WS.landscapeId, WS.versionId])
    expect(rows.map((row) => [row.entity_id, row.reason]), 'the edit is offered back, not dropped').toEqual([['c', 'entity-deleted']])
    expect(rows[0]!.target_doc).toBe(String(r.staticHead.documentId))
    statik.stop()
  }, 60_000)

  // Review lens B1: a late DELETE of a baseline entity. The head never held
  // `c`, so a head delete alone nets nothing and the frozen baseline keeps
  // serving it; the delete must land as the ModelMeta tombstone a summary
  // client writes, and the static plane stops serving `c`.
  it('a late delete of a baseline entity is carried as a ModelMeta tombstone and the static plane stops serving it', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    await projectStatic(statik, [[r.currentMeta as DocHandle<unknown>, 'model-meta'], [r.staticHead as DocHandle<unknown>, 'object-overlay']], 1)
    expect(await roData('c'), 'anti-void: the baseline serves c before the late delete').toMatchObject({ id: 'c' })
    marieSyncs(ws, (d) => { delete d.objects.c })
    await ws.repo.flush([ws.base.documentId])

    const outcome = await sweepModelEpochs(WS, sweepDeps(ws, statik))
    expect(outcome.outcome).toBe('swept')
    expect(sourceOutcome(outcome, String(ws.base.documentId))).toBe('forwarded')
    expect((r.currentMeta.doc() as Meta).deletedObjectIds, 'the delete is the ModelMeta tombstone').toEqual(['c'])
    await projectStatic(statik, [[r.currentMeta as DocHandle<unknown>, 'model-meta'], [r.staticHead as DocHandle<unknown>, 'object-overlay']], 2)
    expect(await roData('c'), 'the static plane no longer serves c').toBeFalsy()

    // A second pass carries nothing again: one tombstone, not two.
    await sweepModelEpochs(WS, sweepDeps(ws, statik))
    expect((r.currentMeta.doc() as Meta).deletedObjectIds).toEqual(['c'])
    statik.stop()
  }, 60_000)

  // The summary client that deleted `c` offline ALSO wrote its tombstone into
  // the ModelMeta it knew; the forwarded delete must not list `c` twice.
  it('a late delete whose tombstone the current ModelMeta already holds is not listed twice', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    r.currentMeta.change((m) => { (m as Meta).deletedObjectIds = ['c'] })
    marieSyncs(ws, (d) => { delete d.objects.c })
    await ws.repo.flush()
    const outcome = await sweepModelEpochs(WS, sweepDeps(ws, statik))
    expect(sourceOutcome(outcome, String(ws.base.documentId)), 'anti-void: the delete was forwarded').toBe('forwarded')
    expect((r.currentMeta.doc() as Meta).deletedObjectIds).toEqual(['c'])
    statik.stop()
  }, 60_000)

  // QA lens (M33): a late CONNECTION edit is routed to the connection write
  // head of the current epoch — never to the object head, never to the
  // frozen connection baseline.
  it('a late connection edit reaches the static CONNECTION write head; the object head and the baseline are untouched', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    const connHeadUrl = readMetaUrl(r.currentMeta.doc(), 'editsConnectionShardUrl')!
    const connHead = await ws.repo.find<ConnShard>(connHeadUrl as AutomergeUrl)
    expect(connHead.doc()!.connections.k1, 'anti-void: the connection head lacks k1').toBeUndefined()
    marieSyncsConnection(ws, (d) => { d.connections.k1!.label = 'Marie K1 (offline)' })
    await ws.repo.flush([ws.connBase.documentId])

    const outcome = await sweepModelEpochs(WS, sweepDeps(ws, statik))
    expect(sourceOutcome(outcome, String(ws.connBase.documentId))).toBe('forwarded')
    expect(connHead.doc()!.connections.k1, 'the whole connection, the late field over the served base value')
      .toEqual({ id: 'k1', fromId: 'b', toId: 'c', label: 'Marie K1 (offline)' })
    expect((r.staticHead.doc() as unknown as Record<string, unknown>).connections, 'not into the OBJECT head').toBeUndefined()
    statik.stop()
  }, 60_000)

  // QA lens (M35): the connection tombstone list is read for connections.
  it('a late edit of a connection the static plane tombstoned is not resurrected: an override', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    r.currentMeta.change((m) => { (m as Meta).deletedConnectionIds = ['k1'] })
    marieSyncsConnection(ws, (d) => { d.connections.k1!.label = 'Marie K1 (offline)' })
    await ws.repo.flush()

    await sweepModelEpochs(WS, sweepDeps(ws, statik))
    const connHead = await ws.repo.find<ConnShard>(readMetaUrl(r.currentMeta.doc(), 'editsConnectionShardUrl')! as AutomergeUrl)
    expect(connHead.doc()!.connections.k1, 'not copied into the head from the frozen base').toBeUndefined()
    const { rows } = await db.pool.query<{ entity_id: string; reason: string }>(
      'SELECT entity_id, reason FROM read_model_model_epoch_overrides WHERE landscape_id = $1 AND version_id = $2',
      [WS.landscapeId, WS.versionId])
    expect(rows.map((row) => [row.entity_id, row.reason])).toEqual([['k1', 'entity-deleted']])
    statik.stop()
  }, 60_000)

  // QA lens (M28): an entity an overlay segment serves is served by that
  // segment, not by the older frozen baseline.
  it('a late edit of an entity an overlay segment holds starts from the overlay value, not the baseline', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    const older = ws.repo.create<Shard>({ objects: { c: { id: 'c', name: 'Overlay C', type: 'system', tags: ['x'] } } })
    await ws.repo.flush([older.documentId])
    r.currentMeta.change((m) => { writeMetaUrls(m as object, 'editsObjectShardUrls', [older.url, r.staticHead.url]) })
    marieSyncs(ws, (d) => { d.objects.c!.tags = ['x', 'y'] })
    await ws.repo.flush()

    await sweepModelEpochs(WS, sweepDeps(ws, statik))
    expect(r.staticHead.doc()!.objects.c, 'the overlay name, the late tags')
      .toEqual({ id: 'c', name: 'Overlay C', type: 'system', tags: ['x', 'y'] })
    statik.stop()
  }, 60_000)

  // QA lens (M34): no connection write head on the static workspace — the
  // source is REFUSED and stays owed (cursor unmoved, nothing written).
  it('no connection write head: the late connection edit is refused and stays owed', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    const { rows: before } = await db.pool.query<{ forward_cursor: string[] | null }>(
      'SELECT forward_cursor FROM read_model_model_epoch_docs WHERE document_id = $1', [String(ws.connBase.documentId)])
    expect(before.length, 'anti-void: the connection base is a superseded source').toBe(1)
    r.currentMeta.change((m) => { writeMetaUrl(m as object, 'editsConnectionShardUrl', undefined) })
    marieSyncsConnection(ws, (d) => { d.connections.k1!.label = 'Marie K1 (offline)' })
    await ws.repo.flush()

    const outcome = await sweepModelEpochs(WS, sweepDeps(ws, statik)).catch((error: unknown) => ({ thrown: String(error) }))
    expect(sourceOutcome(outcome, String(ws.connBase.documentId))).not.toBe('forwarded')
    const { rows: after } = await db.pool.query<{ forward_cursor: string[] | null }>(
      'SELECT forward_cursor FROM read_model_model_epoch_docs WHERE document_id = $1', [String(ws.connBase.documentId)])
    expect(after[0]!.forward_cursor, 'the cursor did not move past the late edit').toEqual(before[0]!.forward_cursor)
    expect((await db.pool.query('SELECT 1 FROM read_model_model_epoch_forwards')).rows, 'no journal').toEqual([])
    statik.stop()
  }, 60_000)

  // QA lens (M31, M32): the CURRENT ModelMeta's frozen text mirror. An old
  // client appends a shard URL there; on the static plane it is neither
  // adopted into the ruling list (no admission path) nor forgotten (the
  // mirror cursor stays, so every pass alerts again).
  it('a shard url an old client appends to the current meta text mirror is not adopted on static, and the mirror cursor stays', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    await sweepModelEpochs(WS, sweepDeps(ws, statik)) // the mirror cursor starts at birth; nothing to adopt
    const mirrorCursor = async () => (await db.pool.query<{ mirror_cursor: string[] | null }>(
      'SELECT mirror_cursor FROM read_model_model_epoch_docs WHERE document_id = $1', [String(r.currentMeta.documentId)])).rows[0]?.mirror_cursor ?? null
    const cursorBefore = await mirrorCursor()
    const overflow = ws.repo.create<Shard>({ objects: { q: { id: 'q', name: 'Old-client shard', type: 'system' } } })
    await ws.repo.flush([overflow.documentId])
    r.currentMeta.change((m) => { ;((m as Meta).objectShardUrls as string[]).push(overflow.url) })
    await ws.repo.flush()
    const events: Array<Record<string, unknown>> = []
    await sweepModelEpochs(WS, sweepDeps(ws, statik, { log: (event: Record<string, unknown>) => { events.push(event) } } as Partial<ModelEpochSweepDeps>))
    expect(readMetaUrls(r.currentMeta.doc(), 'objectShardUrls'), 'not adopted into the ruling list').not.toContain(overflow.url)
    expect(events.some((e) => e.event === 'model_epoch.forward.static_adoption_refused'), 'alerted').toBe(true)
    expect(await mirrorCursor(), 'the mirror cursor did not move past the append').toEqual(cursorBefore)
    const { rows } = await db.pool.query('SELECT 1 FROM read_model_model_epoch_docs WHERE document_id = $1', [String(overflow.documentId)])
    expect(rows, 'no adopted row').toEqual([])
    statik.stop()
  }, 60_000)

  // A ModelMeta late write (a group) is forwarded into the CURRENT ModelMeta,
  // which the static projector projects (its `metadata` publish).
  it('a late group on the superseded ModelMeta reaches the current ModelMeta on the static plane', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    marieSyncs(ws, () => {}, (m) => { (m.groups as Record<string, unknown>).g1 = { id: 'g1', name: 'Marie G1' } })
    await ws.repo.flush()
    const outcome = await sweepModelEpochs(WS, sweepDeps(ws, statik))
    expect(outcome.outcome).toBe('swept')
    expect(((r.currentMeta.doc()!.groups as Record<string, { name: string }>).g1)?.name).toBe('Marie G1')
    statik.stop()
  }, 60_000)

  // URL ADOPTION is refused on the static plane: a shard url a client
  // appended to the superseded ModelMeta is NOT carried into the current one
  // (on static, an unlisted document never resolves durably, so adopting it
  // would publish a pointer to a document nobody can load).
  it('a shard url appended offline to the superseded ModelMeta is not adopted on the static plane', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    const listedBefore = [...(readMetaUrls(r.currentMeta.doc(), 'objectShardUrls') ?? [])]
    const stray = generateAutomergeUrl()
    marieSyncs(ws, () => {}, (m) => { (m.objectShardUrls as string[]).push(stray) })
    await ws.repo.flush()
    const outcome = await sweepModelEpochs(WS, sweepDeps(ws, statik))
    expect(outcome.outcome, 'anti-void: the pass ran').toBe('swept')
    expect(sourceOutcome(outcome, String(ws.meta.documentId)), 'the source is not reported forwarded').not.toBe('forwarded')
    expect(readMetaUrls(r.currentMeta.doc(), 'objectShardUrls'), 'nothing adopted into the current ModelMeta').toEqual(listedBefore)
    statik.stop()
  }, 60_000)

  // The promotion's allow-list: every superseded document a client may still
  // write is LISTED (`resolveDurable` refuses an unlisted document of a static
  // workspace) and WRITABLE (not a baseline kind the fence freezes).
  it('the promotion allow-lists the superseded epoch documents, writable', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { entries, sources, statik } = await promoted(ws, r)
    expect(sources, 'anti-void: the roll left the old meta and the old base shards superseded')
      .toEqual([String(ws.base.documentId), String(ws.connBase.documentId), String(ws.meta.documentId)].sort())
    for (const id of sources) {
      const entry = entries.find((e) => e.documentId === id)
      expect(entry, `${id} is allow-listed`).toBeDefined()
      expect(isBaselineDocumentKind(entry!.kind), `${id} is writable (kind ${entry!.kind})`).toBe(false)
    }
    statik.stop()
  }, 60_000)

  // Exit (2): the refusal is TRANSIENT. Superseded documents still live no
  // longer block a promotion (the static plane carries their late writes);
  // a roll in flight still does, and so does an open forward journal.
  it('model-epoch-late-writes is transient: live superseded documents alone do not block; a roll in flight does', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    r.projector.stop()
    expect((await supersededDocuments()).length, 'anti-void: three live late-write sources').toBe(3)
    expect(await countModelEpochBlockers(db.pool, WS)).toBe(0)
    await db.pool.query(
      `INSERT INTO read_model_model_epochs (landscape_id, version_id, epoch_no, kind, state, predecessor_epoch)
       VALUES ($1, $2, 2, 'meta', 'preparing', 1)`, [WS.landscapeId, WS.versionId])
    expect(await countModelEpochBlockers(db.pool, WS)).toBe(1)
  }, 60_000)

  // The static fence is a fence: on a workspace that is NOT static (no
  // static row), a sweep wired with the static fence writes nothing.
  it('the static fence refuses a workspace that is not on the static plane: nothing is written', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r, { markStatic: false })
    marieSyncs(ws, (d) => { d.objects.c!.name = 'Marie C (offline)' })
    await ws.repo.flush()
    const headHeads = [...A.getHeads(r.staticHead.doc() as A.Doc<unknown>)]
    // The pass stops on the refused fence (its failure bookkeeping is fenced
    // too), exactly as on the ordinary plane when its write fence is lost.
    const outcome = await sweepModelEpochs(WS, sweepDeps(ws, statik)).catch((error: unknown) => error)
    expect(outcome instanceof Error ? outcome.name : 'no throw', 'refused by the plane check').toBe('ReadModelPlaneError')
    expect([...A.getHeads(r.staticHead.doc() as A.Doc<unknown>)]).toEqual(headHeads)
    const { rows } = await db.pool.query('SELECT 1 FROM read_model_model_epoch_forwards')
    expect(rows.length, 'no journal committed past a refused fence').toBe(0)
    statik.stop()
  }, 60_000)

  // Retirement runs on the static plane too: a superseded document that is
  // quiet and old enough walks to `retiring` under the static fence.
  it('retirement walks a quiet superseded document to retiring on the static plane', async () => {
    const ws = await workspace(storageRepo())
    const r = await rolled(ws)
    const { statik } = await promoted(ws, r)
    const outcome = await sweepModelEpochs(WS, sweepDeps(ws, statik, { retire: { retain: 0, periodDays: 30 } }))
    expect(outcome.outcome).toBe('swept')
    const { rows } = await db.pool.query<{ document_id: string; state: string }>(
      'SELECT document_id, state FROM read_model_model_epoch_docs WHERE superseded_epoch IS NOT NULL ORDER BY document_id')
    expect(rows.map((row) => row.state), 'every superseded document retires').toEqual(['retiring', 'retiring', 'retiring'])
    statik.stop()
  }, 60_000)
})
