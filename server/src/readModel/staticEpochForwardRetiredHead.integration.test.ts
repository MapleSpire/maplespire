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

import { isDeepStrictEqual } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { AutomergeResidencyLeases } from '../automergeResidency.js'
import { syncedHandle } from '../automergeRepoCompat.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { setWorkspaceDocumentsRegistrationForTest } from '../rbac/docScope.js'
import { withLifecycleApplyLock } from '../maintenance/lifecycleApplyLock.js'
import { buildPromotionAllowList } from '../maintenance/promoteSummaryWorkspace.js'
import { forwardMessage } from '../modelEpochForward.js'
import { readMetaUrl, readMetaUrls } from '../modelMetaUrls.js'
import { OVERLAY_SEGMENT_SIZE } from '../overlaySegments.js'
import { ensureReadModelSchema } from './schema.js'
import { startReadModelProjector } from './projectorService.js'
import { readProjectionAcknowledgement } from './compaction.js'
import { runWorkspaceCompaction, type WorkspaceCompactionDeps } from './workspaceCompaction.js'
import { modelEpochConfig } from './modelEpochConfig.js'
import { collectAutomergeEntityConflicts } from './overlayHistoryProtocol.js'
import { firstRollDate } from './modelEpochStep.js'
import { forwardModelEpochLateWrites } from './modelEpochForwarder.js'
import { sweepModelEpochs, type ModelEpochSweepDeps } from './modelEpochSweep.js'
import { markStaticReadModelWorkspace } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { withWriteLedger } from '../durableWrites.js'
import { ModelSession } from '../ai/core/modelOps.js'
import { executeAiTool } from '../ai/core/toolRegistry.js'
import type { AiToolCtx } from '../ai/core/toolContext.js'
import { writeModelChanges, type WriteChangesArgs } from '../gitSync/modelWriter.js'
import { fsckWorkspace, OVERLAY_HEAD_CEILING } from '../maintenance/workspaceFsck.js'
import { TagRepository } from '../tags/repository.js'
import { TechnologyRepository } from '../technologies/repository.js'
import { overlaySegmentForwardBase, recordEpochForwardEntityBases } from './overlayHistoryStore.js'
import type { WorkspaceKey } from './projector.js'

/**
 * The model-epoch forwarder on the STATIC plane, its write landing
 * in a head a static rotation retired before that head's own pass: replayed
 * there after a crash or a ceiling, or simply overtaken by the rotation.
 *
 * Every step is the shipped code's own: a real roll on the ordinary plane, the
 * real promotion allow-list, real PostgreSQL storage (whose saves enqueue the
 * static queue), and `StaticDeltaProjector.start()` — the rotation is the one
 * its boot recovery owes to an over-full head; where a scenario needs the
 * ORDER, only its debounce is cut (`rotateNow`). A
 * "process life" is one Repo and one projector; a restart takes both away, so
 * nothing survives in memory. Only the crash is injected
 * (`beforeTargetWrite`: the journal is committed, the target not written).
 *
 * Isolated schema, TEST_DATABASE_URL; skips without a database.
 */
const connection = process.env.TEST_DATABASE_URL
const suite = describe.skipIf(!connection)

type Entity = { id: string; [field: string]: unknown }
type Meta = Record<string, unknown>
type Shard = { objects: Record<string, Entity> }
type Head = Shard & { writeBatchIds?: string[]; forwardedBatchIds?: string[]; writeHeadVersion?: number }

const LATE = 'Marie C (offline)'
const NEVER_MS = 3_600_000
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

suite('an epoch forward replayed into a retired static head', () => {
  let db: IsolatedSchemaDb
  let serial = 0
  let WS: WorkspaceKey = { landscapeId: 'ls-epoch-forward-0', versionId: 'v0' }
  let lives: StaticDeltaProjector[] = []
  let restoreRegistration: () => void = () => {}

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(connection!, 'static_epoch_retired')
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
  })
  afterAll(async () => { await settle(300); await db?.teardown() })

  beforeEach(async () => {
    serial += 1
    WS = { landscapeId: `ls-epoch-forward-${serial}`, versionId: `v${serial}` }
    lives = []
    await db.pool.query(`INSERT INTO landscapes VALUES ($1, 'f')`, [WS.landscapeId])
    await db.pool.query(`INSERT INTO versions VALUES ($1, $2, 'v', 'automerge:root')`, [WS.versionId, WS.landscapeId])
    restoreRegistration = setWorkspaceDocumentsRegistrationForTest(async ({ landscapeId, versionId, documentIds }) => {
      for (const documentId of documentIds) await claim(documentId, landscapeId, versionId)
      return { claimed: documentIds, alreadyOurs: [], foreign: [], missingVersion: false }
    })
  })
  afterEach(async () => {
    for (const life of lives) await life.stop()
    restoreRegistration()
  })

  const key = () => [WS.landscapeId, WS.versionId]
  const claim = (documentId: string, landscapeId = WS.landscapeId, versionId = WS.versionId) => db.pool.query(
    'INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [documentId, landscapeId, versionId])
  /** As `automergeServer.ts` builds it under READ_MODEL=on: a save of an
   * allow-listed document enqueues its static pass in the same statement. */
  const storageRepo = () => new Repo({
    storage: new PostgresStorageAdapter({ db: db.pool, trackStaticReadModel: true }), network: [], saveDebounceRate: 50,
  })

  async function until(what: string, ok: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!(await ok())) {
      if (Date.now() > deadline) throw new Error(`control not reached: ${what}`)
      await settle(25)
    }
  }
  const served = async (id: string) => (await db.pool.query<{ data: Entity }>(
    'SELECT data FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3', [...key(), id])).rows[0]?.data
  const queue = async () => (await db.pool.query<{ document_id: string; revision: string; projected: string }>(
    `SELECT document_id, revision::text, projected_revision::text AS projected
       FROM read_model_static_document_queue WHERE landscape_id = $1 AND version_id = $2 ORDER BY document_id`, key())).rows
  const queueOf = async (documentId: string) => (await queue()).find((row) => row.document_id === documentId)
  const journals = async () => (await db.pool.query<{ id: string; targets: string[] }>(
    `SELECT id, ARRAY(SELECT part->>'documentId' FROM jsonb_array_elements(parts) part) AS targets
       FROM read_model_model_epoch_forwards WHERE landscape_id = $1 AND version_id = $2`, key())).rows
  const unsettledBatches = async (ids: readonly string[]) => {
    const { rows } = await db.pool.query<{ batch_id: string }>(
      `SELECT batch_id FROM read_model_overlay_batch_acks
        WHERE landscape_id = $1 AND version_id = $2 AND status = 'projected'`, key())
    const done = new Set(rows.map((row) => row.batch_id))
    return ids.filter((id) => !done.has(id))
  }
  const rotationOf = async (documentId: string) => (await db.pool.query<{ next: string }>(
    `SELECT new_document_id AS next FROM read_model_overlay_rotations
      WHERE landscape_id = $1 AND version_id = $2 AND old_document_id = $3 AND status = 'published'`,
    [...key(), documentId])).rows[0]?.next
  /** Every queued revision projected, and nothing moving for 1.5 s (five
   * reload ticks of 300 ms). */
  async function stable(): Promise<void> {
    let last = ''
    let since = Date.now()
    await until('the static queue is caught up and still', async () => {
      const rows = await queue()
      // Never vacuous: the saves of this scenario do enqueue.
      if (rows.length === 0) return false
      const now = JSON.stringify(rows)
      if (now !== last || rows.some((row) => Number(row.projected) < Number(row.revision))) { last = now; since = Date.now() }
      return Date.now() - since >= 1_500
    }, 40_000)
  }
  /** Read by a Repo of its own: storage, never a process's memory. */
  async function stored<T>(documentId: string): Promise<A.Doc<T>> {
    return (await storageRepo().find<T>(`automerge:${documentId}` as AutomergeUrl)).doc() as A.Doc<T>
  }

  interface Life { repo: Repo; statik: StaticDeltaProjector; stop: () => Promise<void> }
  async function boot(repo: Repo, rotates: boolean): Promise<Life> {
    // Its own workspace only: `rotateNow` would run every earlier one's owed
    // rotation at once, on a pool of five.
    const own = WS.landscapeId
    const statik = new StaticDeltaProjector(
      repo, db.pool, 250, 300, (workspace) => workspace.landscapeId === own, undefined, undefined, undefined, undefined,
      rotates ? 50 : NEVER_MS, rotates ? 100 : NEVER_MS,
    )
    lives.push(statik)
    await statik.start()
    return { repo, statik, stop: () => statik.stop() }
  }
  const sweep = (life: Life, instanceId: string) => sweepModelEpochs(WS, {
    repo: life.repo, db: db.pool, connect: () => db.pool.connect(),
    residentProjectorInstanceId: () => null,
    staticFence: (k: WorkspaceKey) => life.statik.modelEpochFence(k),
    owns: () => true, isShuttingDown: () => false, instanceId,
    retire: { retain: 3, periodDays: 30 },
  } as ModelEpochSweepDeps)
  const sourceOutcome = (outcome: unknown, documentId: string) => (outcome as {
    forwarded?: { sources?: Array<{ documentId: string; outcome: string }> }
  }).forwarded?.sources?.find((s) => s.documentId === documentId)?.outcome

  /** A workspace rolled on the ordinary plane, then promoted; Marie's offline
   * replica of the superseded base shard; the static process's first life with
   * an over-full head H whose content is projected. */
  async function promotedWorkspace(declaresBatchIds: boolean, fillers = OVERLAY_SEGMENT_SIZE) {
    const repo = storageRepo()
    const base = repo.create<Shard>({ objects: {
      b: { id: 'b', name: 'Base B', type: 'system' },
      c: { id: 'c', name: 'Base C', type: 'system', tags: ['x'] },
    } })
    const firstHead = repo.create<Head>({ objects: { h: { id: 'h', name: 'Head H', type: 'system' } }, writeBatchIds: [] })
    const connHead = repo.create({ connections: {}, writeBatchIds: [] })
    const connBase = repo.create({ connections: { k: { id: 'k', fromId: 'b', toId: 'c', label: 'base' } } })
    const meta = repo.create<Meta>({
      objectShardUrls: [base.url, firstHead.url], connectionShardUrls: [connBase.url, connHead.url],
      editsObjectShardUrl: firstHead.url, editsObjectShardUrls: [firstHead.url],
      editsConnectionShardUrl: connHead.url, editsConnectionShardUrls: [connHead.url],
      groups: {},
    })
    const registry = repo.create({ diagrams: {} })
    const root = repo.create<Meta>({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [registry.url] })
    await repo.flush()
    for (const handle of [base, firstHead, connHead, connBase, meta, registry, root]) await claim(String(handle.documentId))
    const marie = A.clone(base.doc() as A.Doc<Shard>, { actor: 'aa'.repeat(16) })

    // The roll: a real compaction pass on the ordinary plane.
    let instance: string | null = null
    let stopOrdinary: (() => void) | null = null
    const ensure = async () => {
      stopOrdinary ??= await startReadModelProjector(repo, root.url, db.pool, WS, undefined, 0, undefined, undefined, undefined,
        (id) => { instance = id })
      return true
    }
    const release = () => { stopOrdinary?.(); stopOrdinary = null }
    await ensure()
    const acknowledged = async () => (await readProjectionAcknowledgement(db.pool, WS)).acknowledged
    await until('the ordinary projection', acknowledged)
    const pass = await runWorkspaceCompaction(WS, {
      repo, rootUrl: root.url, db: db.pool, connect: () => db.pool.connect(),
      fleet: { isResident: () => stopOrdinary !== null, ensure, release, residentProjectorInstanceId: () => instance },
      ownership: { owns: () => true }, isShuttingDown: () => false, log: () => {}, warn: () => {},
      modelEpochs: {
        config: modelEpochConfig({ AM_MODEL_EPOCHS: 'on' }), instanceId: 'cell-a', now: () => firstRollDate(WS, 30),
        withLifecycleLock: async (critical: () => Promise<unknown>) => {
          const locked = await withLifecycleApplyLock(db.pool, WS, () => critical())
          return locked.granted ? { granted: true, value: locked.value } : { granted: false }
        },
      },
    } as unknown as WorkspaceCompactionDeps)
    expect(pass.epoch, 'control: epoch 1 rolled').toMatchObject({ outcome: 'rolled', epochNo: 1 })
    await until('the projection after the roll', acknowledged)
    release()
    await settle(200)

    // The promotion: its allow-list, the lifecycle fence, the static row.
    const metaUrl = (root.doc() as Meta).modelMetaUrl as AutomergeUrl
    const currentMeta = await repo.find<Meta>(metaUrl)
    const writeHead = repo.create({ diagrams: {} })
    await repo.flush()
    const { rows: sources } = await db.pool.query<{ document_id: string }>(
      `SELECT document_id FROM read_model_model_epoch_docs
        WHERE landscape_id = $1 AND version_id = $2 AND superseded_epoch IS NOT NULL AND state = 'live'`, key())
    expect(sources.map((row) => row.document_id), 'control: Marie\'s shard is a late-write source').toContain(String(base.documentId))
    const { entries } = buildPromotionAllowList({
      rootUrl: root.url, root: root.doc() as Meta, modelMeta: currentMeta.doc() as Meta,
      registries: [registry.doc() as Meta], writeHeadUrl: writeHead.url, diagramDocUrls: new Map(),
      epochLateWriteSources: sources.map((row) => row.document_id),
    } as Parameters<typeof buildPromotionAllowList>[0])
    await db.pool.query(
      `INSERT INTO read_model_projection_state (landscape_id, version_id, write_fence)
       VALUES ($1, $2, 'lifecycle:promote:under-test')
       ON CONFLICT (landscape_id, version_id) DO UPDATE SET write_fence = EXCLUDED.write_fence`, key())
    await markStaticReadModelWorkspace(db.pool, WS, 'promoted', entries as never)
    root.change((doc) => { doc.registrySummaryOnly = true })
    await repo.flush([root.documentId])

    // First life of the static process. Its rotation waits (it is debounced
    // in production too); the over-full head is owed one after the restart.
    const life = await boot(repo, false)
    const H = await repo.find<Head>(readMetaUrl(currentMeta.doc(), 'editsObjectShardUrl') as AutomergeUrl)
    const headId = String(H.documentId)
    expect(H.doc()!.objects.c, 'control: H does not hold c').toBeUndefined()
    const batchIds = declaresBatchIds ? Array.from({ length: OVERLAY_SEGMENT_SIZE }, (_, i) => `b-${WS.landscapeId}-${i}`) : []
    H.change((doc) => {
      for (let i = 0; i < fillers; i += 1) doc.objects[`f${i}`] = { id: `f${i}`, name: `Filler ${i}`, type: 'system' }
      if (!doc.writeBatchIds) doc.writeBatchIds = []
      for (const id of batchIds) doc.writeBatchIds.push(id)
    })
    await repo.flush([H.documentId])
    await until('H\'s own content is served', async () => (await served('f0'))?.name === 'Filler 0')
    await stable()
    expect(await queueOf(headId), 'control: H\'s save enqueued its pass').toBeDefined()
    expect(H.doc()!.writeBatchIds ?? [], 'control: what H declares').toEqual(batchIds)
    expect(await unsettledBatches(batchIds), 'control: every batch H declares is settled').toEqual([])
    expect(readMetaUrl(currentMeta.doc(), 'editsObjectShardUrl'), 'control: H is current').toBe(H.url)

    // Marie's offline session arrives on the superseded base shard.
    const late = A.change(marie, (doc) => { doc.objects.c!.name = LATE })
    base.update((local) => A.merge(local, A.clone(late)))
    await repo.flush([base.documentId])
    return { rootUrl: root.url, life, H, headId, connBaseId: String(connBase.documentId), baseId: String(base.documentId), metaId: String(currentMeta.documentId) }
  }
  type World = Awaited<ReturnType<typeof promotedWorkspace>>

  /** The forward dies between its journal and its target write. */
  async function crashBeforeTheWrite(w: World): Promise<string> {
    const reached: string[] = []
    const client = await db.pool.connect()
    try {
      const heads = [...A.getHeads(w.H.doc() as A.Doc<unknown>)]
      await expect(forwardModelEpochLateWrites({
        repo: w.life.repo, key: WS, db: db.pool, connect: () => db.pool.connect(),
        fenced: w.life.statik.modelEpochFence(WS)!(client), instanceId: 'process-1', mayWrite: () => true, plane: 'static',
        beforeTargetWrite: (documentId) => { reached.push(documentId); throw new Error('process killed') },
      })).rejects.toThrow('process killed')
      expect([...A.getHeads(w.H.doc() as A.Doc<unknown>)], 'crash point: H was not written').toEqual(heads)
    } finally { client.release() }
    expect(reached, 'crash point: about to write H').toEqual([w.headId])
    const open = await journals()
    expect(open.map((journal) => journal.targets), 'crash point: the journal is committed and names H').toEqual([[w.headId]])
    // Another process replays an open journal once its lease (30 s) expired.
    await db.pool.query(`UPDATE read_model_model_epoch_forwards SET heartbeat_at = heartbeat_at - interval '31 seconds'
      WHERE landscape_id = $1 AND version_id = $2`, key())
    expect((await stored<Head>(w.headId)).objects.c, 'crash point: nothing of it in storage').toBeUndefined()
    return open[0]!.id
  }

  async function awaitRotation(headId: string): Promise<string> {
    await until('the boot recovery rotated the over-full head', async () => (await rotationOf(headId)) !== undefined)
    return (await rotationOf(headId))!
  }
  /** The rotation an over-full head owes, NOW: its debounce (5 s quiet, 30 s
   * at most in production) is cut to nothing and the reload tick's own
   * recovery called. The ORDER is forced; the rotation is the shipped one. */
  async function rotateNow(life: Life, headId: string): Promise<string> {
    const internal = life.statik as unknown as {
      overlayRotationQuietMs: number; overlayRotationMaxDelayMs: number
      recoverCurrentOverlayRotationObligations(): Promise<void>
    }
    internal.overlayRotationQuietMs = 0
    internal.overlayRotationMaxDelayMs = 0
    await internal.recoverCurrentOverlayRotationObligations()
    return awaitRotation(headId)
  }
  const conflicts = async () => (await db.pool.query<{ entity_id: string; conflict_paths: string[] }>(
    `SELECT entity_id, conflict_paths FROM read_model_overlay_conflicts WHERE landscape_id = $1 AND version_id = $2`, key())).rows
  const overrides = async () => (await db.pool.query<{ entity_id: string; path: unknown; reason: string }>(
    `SELECT entity_id, path, reason FROM read_model_model_epoch_overrides WHERE landscape_id = $1 AND version_id = $2`, key())).rows
  const acks = async () => (await db.pool.query<{ batch_id: string; status: string }>(
    `SELECT batch_id, status FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2 ORDER BY batch_id`, key())).rows
  /** Crash after the journal, restart, H rotated; the journal still open. */
  async function crashedAndRotated(w: World, repo = storageRepo(), journal = crashBeforeTheWrite) {
    const journalId = await journal(w)
    await w.life.stop()
    const life = await boot(repo, true)
    const nextId = await awaitRotation(w.headId)
    await stable()
    await expectRetired(w, nextId)
    return { life, nextId, journalId }
  }
  async function expectRetired(w: World, nextId: string): Promise<void> {
    const meta = await stored<Meta>(w.metaId)
    expect(readMetaUrl(meta, 'editsObjectShardUrl'), 'H is retired: another head is current').toBe(`automerge:${nextId}`)
    expect(readMetaUrls(meta, 'editsObjectShardUrls'), 'H stays listed').toContain(`automerge:${w.headId}`)
  }
  async function replayInto(w: World, life: Life, journalId: string): Promise<void> {
    const outcome = await sweep(life, 'process-2')
    expect(sourceOutcome(outcome, w.baseId), 'replay: the source is forwarded').toBe('forwarded')
    expect(await journals(), 'replay: the journal is closed').toEqual([])
    const doc = await stored<Head>(w.headId)
    expect(doc.objects.c, 'replay: the value was written into the RECORDED head H, in storage').toMatchObject({ name: LATE })
    expect(A.getChangesMetaSince(doc, []).filter((change) => change.message === forwardMessage(journalId, w.headId)),
      'replay: by the journal\'s own change').toHaveLength(1)
  }
  /** Where the value is once every pass has run. */
  async function outcome(nextId: string) {
    await stable()
    return { ro: (await served('c'))?.name, newHead: (await stored<Head>(nextId)).objects.c?.name }
  }
  const ARRIVED = { ro: LATE, newHead: LATE }

  it('RED/GREEN: crash after the journal, H rotated, replay into H: the value reaches ro_objects and the new head', async () => {
    const w = await promotedWorkspace(true)
    const journalId = await crashBeforeTheWrite(w)
    await w.life.stop()

    const second = await boot(storageRepo(), true)
    const nextId = await awaitRotation(w.headId)
    await stable()
    await expectRetired(w, nextId)
    const before = Number((await queueOf(w.headId))!.projected)
    await replayInto(w, second, journalId)
    const afterReplay = await outcome(nextId)
    expect(Number((await queueOf(w.headId))!.projected), 'H\'s own pass ran after the replay').toBeGreaterThan(before)
    // The sweep has nothing left to forward: nobody retries.
    expect(sourceOutcome(await sweep(second, 'process-2'), w.baseId)).toBe('unchanged')
    await second.stop()
    const third = await boot(storageRepo(), true)
    const afterRestart = await outcome(nextId)

    // WITNESS that the passes of H do forward: a change of H that adds an id
    // and NO value (before the fix, what it took for the value to arrive).
    const h = await third.repo.find<Head>(`automerge:${w.headId}` as AutomergeUrl)
    h.change((doc) => { doc.forwardedBatchIds = [`probe-${WS.landscapeId}`] })
    await third.repo.flush([h.documentId])
    const afterAnId = await outcome(nextId)

    expect(afterAnId, 'witness: with an id, the same value is carried').toEqual(ARRIVED)
    expect({ afterReplay, afterRestart }).toEqual({ afterReplay: ARRIVED, afterRestart: ARRIVED })
  }, 120_000)

  it('control, no crash: the forward writes H while it is current, H is projected, then rotated', async () => {
    const w = await promotedWorkspace(true)
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    await stable()
    await w.life.stop()
    await boot(storageRepo(), true)
    const nextId = await awaitRotation(w.headId)
    await stable()
    await expectRetired(w, nextId)
    // Served from H, a retired segment that WAS projected with the value.
    expect((await outcome(nextId)).ro).toBe(LATE)
  }, 120_000)

  it('control, crash but replay BEFORE the rotation: H projects the value as the current head', async () => {
    const w = await promotedWorkspace(true)
    const journalId = await crashBeforeTheWrite(w)
    await w.life.stop()
    const second = await boot(storageRepo(), false)
    await stable()
    await replayInto(w, second, journalId)
    await stable()
    await second.stop()
    await boot(storageRepo(), true)
    const nextId = await awaitRotation(w.headId)
    await stable()
    await expectRetired(w, nextId)
    expect((await outcome(nextId)).ro).toBe(LATE)
  }, 120_000)

  it('variant: same crash and rotation, H declaring no CLIENT batch id (protocol v1)', async () => {
    const w = await promotedWorkspace(false)
    const journalId = await crashBeforeTheWrite(w)
    await w.life.stop()
    const second = await boot(storageRepo(), true)
    const nextId = await awaitRotation(w.headId)
    await stable()
    await expectRetired(w, nextId)
    await replayInto(w, second, journalId)
    expect(await outcome(nextId)).toEqual(ARRIVED)
  }, 120_000)

  it('X1, no crash: a forward stopped at its CEILING leaves its journal open; H rotates before the next sweep', async () => {
    const w = await promotedWorkspace(true)
    const client = await db.pool.connect()
    try {
      const report = await forwardModelEpochLateWrites({
        repo: w.life.repo, key: WS, db: db.pool, connect: () => db.pool.connect(),
        fenced: w.life.statik.modelEpochFence(WS)!(client), instanceId: 'process-2', mayWrite: () => true, plane: 'static',
        ceilingMs: -1,
      })
      expect(sourceOutcome({ forwarded: report }, w.baseId)).toBe('ceiling')
    } finally { client.release() }
    const open = await journals()
    expect(open.map((journal) => journal.targets)).toEqual([[w.headId]])
    const nextId = await rotateNow(w.life, w.headId)
    await stable()
    await expectRetired(w, nextId)
    await replayInto(w, w.life, open[0]!.id)
    expect(await outcome(nextId)).toEqual(ARRIVED)
  }, 120_000)

  it('X2, no crash and no journal left: H rotates between the forward and the pass it triggers (order FORCED)', async () => {
    const w = await promotedWorkspace(true)
    const before = (await queueOf(w.headId))!.projected
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    expect(await journals()).toEqual([])
    const nextId = await rotateNow(w.life, w.headId)
    expect((await queueOf(w.headId))!.projected, 'control: H\'s pass had not run when it was retired').toBe(before)
    expect(await outcome(nextId)).toEqual(ARRIVED)
  }, 120_000)

  it('X3: after the replay, the chain fold, another edit and a restart keep the value', async () => {
    const w = await promotedWorkspace(true)
    const { life, nextId, journalId } = await crashedAndRotated(w)
    await replayInto(w, life, journalId)
    await stable()
    const next = await life.repo.find<Head>(`automerge:${nextId}` as AutomergeUrl)
    next.change((doc) => {
      for (let i = 0; i < OVERLAY_SEGMENT_SIZE; i += 1) doc.objects[`g${i}`] = { id: `g${i}`, name: `G ${i}`, type: 'system' }
      doc.writeBatchIds!.push(`g-${WS.landscapeId}`)
    })
    await life.repo.flush([next.documentId])
    const lastId = await awaitRotation(nextId)
    await stable()
    ;(life.statik as unknown as { overlayFoldMinChain: number }).overlayFoldMinChain = 2
    await until('the fold replaced H', async () => !(readMetaUrls(await stored<Meta>(w.metaId), 'editsObjectShardUrls') ?? []).includes(`automerge:${w.headId}`))
    await stable()
    const afterFold = (await served('c'))?.name
    const last = await life.repo.find<Head>(`automerge:${lastId}` as AutomergeUrl)
    last.change((doc) => { doc.objects.z = { id: 'z', name: 'Z', type: 'system' }; doc.writeBatchIds!.push(`z-${WS.landscapeId}`) })
    await life.repo.flush([last.documentId])
    await until('the other edit is served', async () => (await served('z'))?.name === 'Z')
    await life.stop()
    await boot(storageRepo(), false)
    await stable()
    expect({ afterFold, afterRestart: (await served('c'))?.name }).toEqual({ afterFold: LATE, afterRestart: LATE })
  }, 180_000)

  // "The next head wins" is about the SAME field. The value the forward copied into H
  // before the late field is the merge base; without it the new head's entity
  // and H's read as two unrelated creations and the late field is dropped.
  const inNextHead = async (life: Life, nextId: string, fields: Record<string, unknown>) => {
    const next = await life.repo.find<Head>(`automerge:${nextId}` as AutomergeUrl)
    next.change((doc) => {
      doc.objects.c = { id: 'c', name: 'Base C', type: 'system', tags: ['x'], ...fields }
      doc.writeBatchIds!.push(`n-${WS.landscapeId}`)
    })
    await life.repo.flush([next.documentId])
  }
  it('X4: the next head already holds c with ANOTHER field edited: both fields are served, no conflict', async () => {
    const w = await promotedWorkspace(true)
    const { life, nextId } = await crashedAndRotated(w)
    await inNextHead(life, nextId, { description: 'edited in the next head' })
    await stable()
    expect(sourceOutcome(await sweep(life, 'process-2'), w.baseId)).toBe('forwarded')
    await stable()
    expect(await served('c')).toMatchObject({ name: LATE, description: 'edited in the next head' })
    expect((await stored<Head>(nextId)).objects.c).toMatchObject({ name: LATE, description: 'edited in the next head' })
    expect(await conflicts()).toEqual([])
  }, 120_000)

  it('X4 after X2: c is edited in the next head once H holds the forward, before H\'s pass: both fields are served', async () => {
    const w = await promotedWorkspace(true)
    const internal = w.life.statik as unknown as { project(d: { documentId: string }, h: unknown): Promise<void> }
    const real = internal.project
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    let held = 0
    internal.project = async function (d, h) {
      if (d.documentId === w.headId) { held += 1; await gate }
      return real.call(this, d, h)
    }
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    const nextId = await rotateNow(w.life, w.headId)
    await inNextHead(w.life, nextId, { description: 'edited in the next head' })
    await until('the next head projected the edit', async () => (await served('c'))?.description === 'edited in the next head')
    await until('control: H\'s pass is held', () => held > 0)
    release()
    await stable()
    expect(await served('c')).toMatchObject({ name: LATE, description: 'edited in the next head' })
    expect(await conflicts()).toEqual([])
  }, 120_000)

  it('X4, a pass of H in flight: it sampled H before the forward and commits after it: both fields are served', async () => {
    const w = await promotedWorkspace(true)
    const internal = w.life.statik as unknown as {
      project(d: { documentId: string }, h: unknown): Promise<void>
      projectEffectiveOverlay(d: { documentId: string }, ...rest: unknown[]): Promise<void>
    }
    const gate = () => {
      let open: () => void = () => {}
      return { wait: new Promise<void>((resolve) => { open = resolve }), open: () => open() }
    }
    const inFlight = gate()
    const later = gate()
    const { project, projectEffectiveOverlay } = internal
    let sampled = 0
    let committed = 0
    let heldLater = 0
    internal.projectEffectiveOverlay = async function (d, ...rest) {
      if (d.documentId !== w.headId || sampled > 0) return projectEffectiveOverlay.call(this, d, ...rest)
      sampled += 1
      await inFlight.wait
      await projectEffectiveOverlay.call(this, d, ...rest)
      committed += 1
    }
    internal.project = async function (d, h) {
      if (d.documentId === w.headId && sampled > 0) { heldLater += 1; await later.wait }
      return project.call(this, d, h)
    }
    w.H.change((doc) => { doc.objects.k = { id: 'k', name: 'Unrelated', type: 'system' }; doc.writeBatchIds!.push(`k-${WS.landscapeId}`) })
    await w.life.repo.flush([w.H.documentId])
    await until('a pass of H has sampled it', () => sampled > 0)
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    inFlight.open()
    await until('that pass committed', () => committed > 0)
    expect((await served('k'))?.name, 'control: with what it sampled').toBe('Unrelated')
    expect((await served('c'))?.name, 'control: and without the forward').toBe('Base C')
    const nextId = await rotateNow(w.life, w.headId)
    await inNextHead(w.life, nextId, { description: 'edited in the next head' })
    await until('the next head projected the edit', async () => (await served('c'))?.description === 'edited in the next head')
    await until('control: the next pass of H is held', () => heldLater > 0)
    later.open()
    await stable()
    expect(await served('c')).toMatchObject({ name: LATE, description: 'edited in the next head' })
    expect(await conflicts()).toEqual([])
  }, 120_000)

  it('X4, the SAME field: the next head wins and the late value is offered back as an override', async () => {
    const w = await promotedWorkspace(true)
    const { life, nextId } = await crashedAndRotated(w)
    await inNextHead(life, nextId, { name: 'Renamed in the next head' })
    await stable()
    expect(sourceOutcome(await sweep(life, 'process-2'), w.baseId)).toBe('forwarded')
    await stable()
    expect((await served('c'))?.name).toBe('Renamed in the next head')
    expect((await stored<Head>(nextId)).objects.c?.name).toBe('Renamed in the next head')
    expect((await overrides()).map((row) => row.entity_id)).toEqual(['c'])
  }, 120_000)

  it('UPGRADE: the previous build wrote H with no id and died with its journal open: the replay still carries the value', async () => {
    const w = await promotedWorkspace(true)
    const journalId = await crashBeforeTheWrite(w)
    // What the previous build's write is: the served entity, the late field,
    // the journal's message, and no batch id.
    w.H.change((doc) => { doc.objects.c = { id: 'c', name: LATE, type: 'system', tags: ['x'] } }, { message: forwardMessage(journalId, w.headId) })
    await w.life.repo.flush([w.H.documentId])
    const nextId = await rotateNow(w.life, w.headId)
    await w.life.stop()
    const life = await boot(storageRepo(), true)
    await stable()
    expect((await served('c'))?.name, 'control: H\'s pass did not carry it').toBe('Base C')
    await replayInto(w, life, journalId)
    expect(await outcome(nextId)).toEqual(ARRIVED)
  }, 120_000)

  it('STABLE ID: a replay writes the id its journal recorded, once; everything is settled in the end', async () => {
    const w = await promotedWorkspace(true)
    // Dies between the record of the id and the write: the authority is lost
    // at the check made right before the change.
    const client = await db.pool.connect()
    let recorded = false
    try {
      await expect(forwardModelEpochLateWrites({
        repo: w.life.repo, key: WS, db: db.pool, connect: () => db.pool.connect(),
        fenced: w.life.statik.modelEpochFence(WS)!(client), instanceId: 'process-1', plane: 'static',
        mayWrite: () => !recorded, beforeTargetWrite: () => { recorded = true },
      })).rejects.toThrow('lost before a write')
    } finally { client.release() }
    const recordedId = async () => (await db.pool.query<{ id: string; batch: string }>(
      `SELECT id, parts->0->>'batchId' AS batch FROM read_model_model_epoch_forwards WHERE landscape_id = $1 AND version_id = $2`, key())).rows[0]!
    const first = await recordedId()
    expect(first.batch ?? 'none recorded').toContain(first.id)
    expect((await stored<Head>(w.headId)).objects.c, 'control: H was not written').toBeUndefined()
    const nextId = await rotateNow(w.life, w.headId)
    await stable()
    // The replay writes, then dies before it closes the journal.
    const again = await db.pool.connect()
    try {
      await expect(forwardModelEpochLateWrites({
        repo: w.life.repo, key: WS, db: db.pool, connect: () => db.pool.connect(),
        fenced: w.life.statik.modelEpochFence(WS)!(again), instanceId: 'process-1', mayWrite: () => true, plane: 'static',
        afterTargetWrite: () => { throw new Error('process killed') },
      })).rejects.toThrow('process killed')
    } finally { again.release() }
    expect((await recordedId()).batch, 'the id is the recorded one').toBe(first.batch)
    // A third pass finds the write: nothing more is written into H.
    const heads = A.getHeads(await stored<Head>(w.headId))
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    expect(A.getHeads(await stored<Head>(w.headId))).toEqual(heads)
    const h = await stored<Head>(w.headId)
    expect(h.forwardedBatchIds?.map(String)).toEqual([first.batch])
    expect(A.getChangesMetaSince(h, []).filter((change) => change.message === forwardMessage(first.id, w.headId))).toHaveLength(1)
    expect(await outcome(nextId)).toEqual(ARRIVED)
    const rows = await acks()
    expect(rows.filter((row) => row.batch_id.startsWith('epoch-'))).toEqual([{ batch_id: first.batch, status: 'forwarded' }])
    expect(rows.filter((row) => !['projected', 'forwarded'].includes(row.status)), 'no dead acknowledgement').toEqual([])
  }, 120_000)

  it('PROTOCOL v1: no id is left in a head that declares none, so a later id-less late write is still carried', async () => {
    const w = await promotedWorkspace(false)
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    const nextId = await rotateNow(w.life, w.headId)
    expect(await outcome(nextId)).toEqual(ARRIVED)
    expect((await stored<Head>(w.headId)).forwardedBatchIds).toBeUndefined()
    const h = await w.life.repo.find<Head>(`automerge:${w.headId}` as AutomergeUrl)
    h.change((doc) => { doc.objects.v1 = { id: 'v1', name: 'Old client', type: 'system' } })
    await w.life.repo.flush([h.documentId])
    await stable()
    expect((await served('v1'))?.name).toBe('Old client')
  }, 120_000)

  // WHY `checkDuplicatesOf` WRITES NO ID. On a static head a forward is never
  // aligned, so its plan holds no sequence op and a duplicate can only owe a
  // COUNTER revert; and an entity holding a Counter keeps its whole segment
  // from projecting at all (nothing in the product writes one). If the second
  // half ever turns red, the compensation needs a batch id.
  it('DUPLICATE: unreachable, a segment whose entity holds a Counter does not project', () => {
    const doc = A.from({ objects: { c: { id: 'c', n: new A.Counter(1) } } })
    expect(() => collectAutomergeEntityConflicts(doc.objects)).toThrow('must be the document root')
  })

  // Each condition of the fix, alone.
  let nextKeyForBases = 0
  const recordedBatch = async () => (await db.pool.query<{ batch: string | null }>(
    `SELECT parts->0->>'batchId' AS batch FROM read_model_model_epoch_forwards WHERE landscape_id = $1 AND version_id = $2`, key())).rows[0]?.batch ?? null
  const settleBatch = (id: string) => db.pool.query(`INSERT INTO read_model_overlay_batch_acks (landscape_id, version_id, batch_id, document_id, collection, source_revision, status)
      VALUES ($1, $2, $3, 'x', 'object', 1, 'projected') ON CONFLICT (landscape_id, version_id, batch_id) DO UPDATE SET status = 'projected'`, [...key(), id])
  async function forwardWith(w: World, life: Life, over: Record<string, unknown>) {
    const client = await db.pool.connect()
    try {
      return await forwardModelEpochLateWrites({
        repo: life.repo, key: WS, db: db.pool, connect: () => db.pool.connect(), fenced: life.statik.modelEpochFence(WS)!(client),
        instanceId: 'process-1', mayWrite: () => true, plane: 'static', ...over } as never)
    } finally { client.release() }
  }
  async function previousBuildWrote(w: World) {
    const journalId = await crashBeforeTheWrite(w)
    w.H.change((doc) => { doc.objects.c = { id: 'c', name: LATE, type: 'system', tags: ['x'] } }, { message: forwardMessage(journalId, w.headId) })
    await w.life.repo.flush([w.H.documentId])
    return journalId
  }
  // A retired head has no lease: the idle sweep may take it at any await of the
  // forward. What it calls is called here, at each of them.
  describe('H evicted during its replay', () => {
    const evict = (life: Life, w: World) => new AutomergeResidencyLeases(life.repo).evict(w.headId)
    /** A pass whose first transaction with H resolved and its id journalled
     * is answered once H is evicted, and loaded again if `reloaded`. */
    async function evictedInWindow(life: Life, w: World, reloaded: boolean) {
      const client = await db.pool.connect()
      const real = life.statik.modelEpochFence(WS)!(client) as unknown as (f: unknown) => Promise<unknown>
      const find = life.repo.find
      let resolved = false
      let evicted = false
      let dropped: { handle: DocHandle<unknown>; heads: A.Heads } | undefined
      life.repo.find = (function (this: Repo, ...args: Parameters<typeof find>) {
        if (String(args[0]).includes(w.headId)) resolved = true
        return find.apply(this, args)
      }) as typeof find
      try {
        const report = await forwardWith(w, life, { instanceId: 'process-2', fenced: async (f: unknown) => {
          const answer = await real(f)
          if (resolved && !evicted && await recordedBatch()) {
            const handle = syncedHandle(life.repo, w.headId)!
            dropped = { handle, heads: A.getHeads(handle.doc() as A.Doc<unknown>) }
            evicted = await evict(life, w)
            if (reloaded) await find.call(life.repo, `automerge:${w.headId}` as AutomergeUrl)
          }
          return answer
        } })
        expect(evicted, 'control: evicted in the window').toBe(true)
        expect(A.getHeads(dropped!.handle.doc() as A.Doc<unknown>), 'nothing goes into the dropped copy').toEqual(dropped!.heads)
        return report
      } finally { life.repo.find = find; client.release() }
    }
    /** One change of the journal and one id in H, whatever the passes before. */
    async function arrivedOnce(w: World, w2: { life: Life; nextId: string; journalId: string }, batch: string) {
      await replayInto(w, w2.life, w2.journalId)
      expect((await stored<Head>(w.headId)).forwardedBatchIds?.map(String)).toEqual([batch])
      expect(await outcome(w2.nextId)).toEqual(ARRIVED)
    }

    for (const [point, journal] of [['before the write', undefined], ['before a found write gets its id', async (w: World) => {
      const journalId = await previousBuildWrote(w)
      await rotateNow(w.life, w.headId)
      return journalId
    }]] as const) {
      it(`${point}: refused twice, the journal open under the same id; the next pass carries the value once`, async () => {
        const w = await promotedWorkspace(true)
        const w2 = await crashedAndRotated(w, storageRepo(), journal)
        expect((await served('c'))?.name, 'control: not carried yet').toBe('Base C')
        const ids: Array<string | null> = []
        for (let pass = 0; pass < 2; pass += 1) {
          const heads = A.getHeads(await stored<Head>(w.headId))
          const report = await evictedInWindow(w2.life, w, pass === 1)
          expect(sourceOutcome({ forwarded: report }, w.baseId)).toBe('failed')
          expect((await journals()).map((open) => open.id)).toEqual([w2.journalId])
          await settle(200)
          expect(A.getHeads(await stored<Head>(w.headId)), 'nothing was written').toEqual(heads)
          ids.push(await recordedBatch())
        }
        expect(ids[0]).toContain('epoch-')
        expect(ids[1], 'the id of the first pass').toBe(ids[0])
        await arrivedOnce(w, w2, ids[0]!)
      }, 120_000)
    }

    it('while its write is being saved, then once saved: that pass ends, the value stored', async () => {
      const w = await promotedWorkspace(true)
      const w2 = await crashedAndRotated(w)
      const flush = w2.life.repo.flush.bind(w2.life.repo)
      let evictions = 0
      const gone = async () => { if (await evict(w2.life, w)) evictions += 1 }
      w2.life.repo.flush = (async (ids?: string[]) => {
        const saving = flush(ids as never)
        if (evictions === 0 && ids?.includes(w.headId)) await gone()
        await saving
      }) as never
      let batch: string | null = null
      const report = await forwardWith(w, w2.life, { instanceId: 'process-2', afterTargetWrite: async () => {
        batch = await recordedBatch()
        await w2.life.repo.find(`automerge:${w.headId}` as AutomergeUrl)
        await gone()
      } })
      expect(evictions, 'control: evicted at both points').toBe(2)
      expect(sourceOutcome({ forwarded: report }, w.baseId)).toBe('forwarded')
      const h = await stored<Head>(w.headId)
      expect(h.objects.c?.name).toBe(LATE)
      expect(h.forwardedBatchIds?.map(String)).toEqual([batch])
      expect(await outcome(w2.nextId)).toEqual(ARRIVED)
    }, 120_000)

    /** Storage whose saves of `id` fail, or are lost without a word. */
    class Faulty extends PostgresStorageAdapter {
      id = ''
      fault: 'fails' | 'lost' | null = null
      hits = 0
      override async save(k: string[], data: Uint8Array) {
        if (this.fault && k[0] === this.id && k[1] !== 'sync-state') {
          this.hits += 1
          if (this.fault === 'lost') return
          throw new Error('storage refused the save')
        }
        return super.save(k, data)
      }
      /** A lost save keeps what was stored before it. */
      override async remove(k: string[]) { if (!(this.fault === 'lost' && k[0] === this.id)) await super.remove(k) }
    }
    const faulty = () => {
      const storage = new Faulty({ db: db.pool, trackStaticReadModel: true })
      return { storage, repo: new Repo({ storage, network: [], saveDebounceRate: 3_600_000 }) }
    }
    it('a write found in MEMORY, its save refused: the journal stays open until it is stored', async () => {
      const w = await promotedWorkspace(true)
      const { storage, repo } = faulty()
      const w2 = await crashedAndRotated(w, repo)
      storage.id = w.headId; storage.fault = 'fails'
      expect(sourceOutcome({ forwarded: await forwardWith(w, w2.life, { instanceId: 'process-2' }) }, w.baseId)).toBe('failed')
      const batch = await recordedBatch()
      const h = await repo.find<Head>(`automerge:${w.headId}` as AutomergeUrl)
      expect(h.doc()!.objects.c?.name, 'control: in memory').toBe(LATE)
      expect((await stored<Head>(w.headId)).objects.c, 'control: not in storage').toBeUndefined()
      expect(sourceOutcome({ forwarded: await forwardWith(w, w2.life, { instanceId: 'process-2' }) }, w.baseId)).toBe('failed')
      expect(await journals()).toHaveLength(1)
      expect(storage.hits, 'control: each pass tried the save').toBeGreaterThan(1)
      storage.fault = null
      await arrivedOnce(w, w2, batch!)
    }, 120_000)
    for (const when of ['before', 'after'] as const) it(`a write found in MEMORY only, H evicted just ${when} the last read of it: the journal stays open`, async () => {
      const w = await promotedWorkspace(true)
      const { storage, repo } = faulty()
      const w2 = await crashedAndRotated(w, repo)
      storage.id = w.headId; storage.fault = 'fails'
      expect(sourceOutcome({ forwarded: await forwardWith(w, w2.life, { instanceId: 'process-2' }) }, w.baseId)).toBe('failed')
      const batch = await recordedBatch()
      const find = repo.find
      let reads = 0
      let evictAt = 0
      let evicted = false
      repo.find = (async function (this: Repo, ...args: Parameters<typeof find>) {
        const last = String(args[0]).includes(w.headId) && (reads += 1) === evictAt
        if (last && when === 'before') evicted = await evict(w2.life, w)
        const handle = await find.apply(this, args)
        if (last && when === 'after') evicted = await evict(w2.life, w)
        return handle
      }) as typeof find
      // The same pass, once to count its reads (it fails at the last flush), once evicted at the last.
      expect(sourceOutcome({ forwarded: await forwardWith(w, w2.life, { instanceId: 'process-2' }) }, w.baseId)).toBe('failed')
      evictAt = reads; reads = 0
      expect(sourceOutcome({ forwarded: await forwardWith(w, w2.life, { instanceId: 'process-2' }) }, w.baseId)).toBe('failed')
      expect(evicted, 'control: evicted at that read').toBe(true)
      expect(await journals()).toHaveLength(1)
      repo.find = find
      storage.fault = null
      await arrivedOnce(w, w2, batch!)
    }, 120_000)
    it('its write gone from storage when the pass reads it again: the journal stays open', async () => {
      const w = await promotedWorkspace(true)
      const { storage, repo } = faulty()
      const w2 = await crashedAndRotated(w, repo)
      storage.id = w.headId; storage.fault = 'lost'
      const report = await forwardWith(w, w2.life, { instanceId: 'process-2', afterTargetWrite: () => evict(w2.life, w) })
      expect(storage.hits, 'control: a save was lost').toBeGreaterThan(0)
      expect(sourceOutcome({ forwarded: report }, w.baseId)).toBe('failed')
      expect(await journals()).toHaveLength(1)
      const batch = await recordedBatch()
      storage.fault = null
      await arrivedOnce(w, w2, batch!)
    }, 120_000)
  })
  it('a journalled id already settled is renewed, or the replay would be read as carried', async () => {
    const w = await promotedWorkspace(true)
    let recorded = false
    await expect(forwardWith(w, w.life, { mayWrite: () => !recorded, beforeTargetWrite: () => { recorded = true } })).rejects.toThrow('lost before a write')
    await settleBatch((await recordedBatch())!)
    const nextId = await rotateNow(w.life, w.headId)
    await stable()
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    expect(await outcome(nextId)).toEqual(ARRIVED)
  }, 120_000)
  it('UPGRADE on a protocol-v1 head: no id is written', async () => {
    const w = await promotedWorkspace(false)
    await previousBuildWrote(w)
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    expect(w.H.doc()!.forwardedBatchIds).toBeUndefined()
  }, 120_000)
  it('a head that declares forwarded ids only gets one too', async () => {
    const w = await promotedWorkspace(false)
    const w2 = await crashedAndRotated(w)
    const h = await w2.life.repo.find<Head>(`automerge:${w.headId}` as AutomergeUrl)
    h.change((doc) => { doc.forwardedBatchIds = [`x-${WS.landscapeId}`] })
    await w2.life.repo.flush([h.documentId]); await stable()
    expect((h.doc() as Head).forwardedBatchIds, 'control: a retired head keeps it').toHaveLength(1)
    await replayInto(w, w2.life, w2.journalId)
    expect(await outcome(w2.nextId)).toEqual(ARRIVED)
  }, 120_000)
  it('UPGRADE: the id given to a found write is flushed before its journal closes', async () => {
    const w = await promotedWorkspace(true)
    await previousBuildWrote(w)
    const internal = w.life.statik as unknown as { project(d: { documentId: string }, h: unknown): Promise<void> }
    const real = internal.project
    internal.project = async function (d, h) { if (d.documentId !== w.headId) return real.call(this, d, h) }
    const flushed: string[] = []
    const flush = w.life.repo.flush.bind(w.life.repo)
    w.life.repo.flush = (async (ids?: string[]) => {
      if (ids?.includes(w.headId) && (w.H.doc() as Head).forwardedBatchIds?.length) flushed.push(w.headId)
      return flush(ids as never)
    }) as never
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    expect(flushed.length, 'flushed with its id before the journal is deleted').toBeGreaterThan(0)
  }, 120_000)
  it('UPGRADE: authority lost before a found write gets its id: refused, unwritten, the id journalled', async () => {
    const w = await promotedWorkspace(true)
    await previousBuildWrote(w)
    const heads = A.getHeads(w.H.doc() as A.Doc<unknown>)
    let lost = false
    const client = await db.pool.connect()
    const real = w.life.statik.modelEpochFence(WS)!(client) as unknown as (f: unknown) => Promise<unknown>
    try {
      await expect(forwardWith(w, w.life, { mayWrite: () => !lost, fenced: async (f: unknown) => { const r = await real(f); if (await recordedBatch()) lost = true; return r } })).rejects.toThrow('before a batch id')
    } finally { client.release() }
    expect(A.getHeads(w.H.doc() as A.Doc<unknown>)).toEqual(heads)
    expect(await recordedBatch()).toContain('epoch-')
  }, 120_000)
  it('a found write whose id is settled and pruned is left alone', async () => {
    const w = await promotedWorkspace(true)
    await expect(forwardWith(w, w.life, { afterTargetWrite: () => { throw new Error('process killed') } })).rejects.toThrow('process killed')
    await stable()
    w.H.change((doc) => { if (doc.forwardedBatchIds) doc.forwardedBatchIds.splice(0, doc.forwardedBatchIds.length) })
    await w.life.repo.flush([w.H.documentId]); await stable()
    const heads = A.getHeads(w.H.doc() as A.Doc<unknown>)
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    expect(A.getHeads(w.H.doc() as A.Doc<unknown>)).toEqual(heads)
  }, 120_000)
  it('a CONNECTION forward gets its id and its base', async () => {
    const w = await promotedWorkspace(true)
    const metaDoc = await stored<Meta>(w.metaId)
    const C = await w.life.repo.find<{ connections: Record<string, Entity>; writeBatchIds?: string[]; forwardedBatchIds?: string[] }>(readMetaUrl(metaDoc, 'editsConnectionShardUrl') as AutomergeUrl)
    C.change((doc) => { if (!doc.writeBatchIds) doc.writeBatchIds = []; doc.writeBatchIds.push(`cw-${WS.landscapeId}`) })
    await w.life.repo.flush([C.documentId]); await stable()
    const cb = await w.life.repo.find<{ connections: Record<string, Entity> }>(`automerge:${w.connBaseId}` as AutomergeUrl)
    const late = A.change(A.clone(cb.doc() as A.Doc<{ connections: Record<string, Entity> }>), (d) => { d.connections.k!.label = 'late' })
    cb.update((d) => A.merge(d, late)); await w.life.repo.flush([cb.documentId])
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.connBaseId)).toBe('forwarded')
    expect(C.doc()!.connections.k).toMatchObject({ label: 'late' })
    const { rows } = await db.pool.query(`SELECT epoch_forward_bases AS b FROM read_model_overlay_segments WHERE landscape_id=$1 AND version_id=$2 AND document_id=$3 AND collection='connection'`, [...key(), String(C.documentId)])
    expect(Object.keys(rows[0]?.b ?? {}), 'base').toEqual(['k'])
    expect((await acks()).some((r) => r.batch_id.startsWith('epoch-') && r.batch_id.includes(String(C.documentId))) || (C.doc()!.forwardedBatchIds ?? []).length > 0, 'id').toBe(true)
  }, 120_000)
  it('H\'s pass runs last, two heads on: what is served wins over the recorded base', async () => {
    const w = await promotedWorkspace(true)
    const internal = w.life.statik as unknown as { project(d: { documentId: string }, h: unknown): Promise<void> }
    const real = internal.project
    // Put off, not held: its row stays owed and the recovery runs it again.
    let putOff = true
    let held = 0
    internal.project = async function (d, h) { if (putOff && d.documentId === w.headId) { held += 1; return } return real.call(this, d, h) }
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    const nextId = await rotateNow(w.life, w.headId)
    await inNextHead(w.life, nextId, { description: 'in between' })
    await until('projected', async () => (await served('c'))?.description === 'in between')
    const next = await w.life.repo.find<Head>(`automerge:${nextId}` as AutomergeUrl)
    next.change((doc) => {
      for (let i = 0; i < OVERLAY_SEGMENT_SIZE; i += 1) doc.objects[`g${i}`] = { id: `g${i}`, name: `G ${i}`, type: 'system' }
      doc.writeBatchIds!.push(`g-${WS.landscapeId}`)
    })
    await w.life.repo.flush([next.documentId])
    await until('filler projected', async () => (await served('g0'))?.name === 'G 0')
    const lastId = await rotateNow(w.life, nextId)
    expect((await stored<Head>(lastId)).objects.c, 'control: the current head lacks c').toBeUndefined()
    await until('held', () => held > 0)
    putOff = false
    await stable()
    expect(await served('c')).toMatchObject({ name: LATE, description: 'in between' })
  }, 120_000)
  it('the base is durable before the write', async () => {
    const w = await promotedWorkspace(true)
    const flush = w.life.repo.flush.bind(w.life.repo)
    let base: unknown = 'never flushed'
    w.life.repo.flush = (async (ids?: string[]) => {
      if (base === 'never flushed' && ids?.includes(w.headId) && (w.H.doc() as Head).objects.c) {
        base = (await db.pool.query('SELECT epoch_forward_bases AS b FROM read_model_overlay_segments WHERE document_id = $1', [w.headId])).rows[0]?.b
      }
      return flush(ids as never)
    }) as never
    expect(sourceOutcome(await sweep(w.life, 'process-1'), w.baseId)).toBe('forwarded')
    expect(base).toMatchObject({ c: { name: 'Base C' } })
  }, 120_000)

  it('BASES: under what the segment projected or forwarded, entity by entity; the newest of an entity wins, the others stay', async () => {
    nextKeyForBases += 1
    const of: WorkspaceKey = { landscapeId: `ls-bases-${nextKeyForBases}`, versionId: 'V' }
    await db.pool.query(`INSERT INTO read_model_overlay_segments (landscape_id, version_id, collection, document_id, segment_url, is_current, last_projected_revision, last_projected_snapshot)
      VALUES ($1, 'V', 'object', 'D', 'automerge:D', false, 3, '{"p":{"id":"p","name":"projected"}}')`, [of.landscapeId])
    const record = (bases: Record<string, unknown>) => recordEpochForwardEntityBases(db.pool, of, 'object', 'D', bases)
    const read = async () => (await overlaySegmentForwardBase(db.pool, of, 'object', 'D', 9))!
    await record({ p: { id: 'p', name: 'older' }, a: { n: 1 } })
    await record({ b: { n: 2 } })
    await record({ a: { n: 3 } })
    expect((await read()).epochBases).toEqual({ p: { id: 'p', name: 'older' }, a: { n: 3 }, b: { n: 2 } })
    expect((await read()).base).toEqual({ p: { id: 'p', name: 'projected' }, a: { n: 3 }, b: { n: 2 } })
    await db.pool.query(`UPDATE read_model_overlay_segments SET forward_base_snapshot = '{"p":{"id":"p","name":"forwarded"}}', forward_base_revision = 4
      WHERE landscape_id = $1`, [of.landscapeId])
    expect((await read()).base).toEqual({ p: { id: 'p', name: 'forwarded' }, a: { n: 3 }, b: { n: 2 } })
  })

  /**
   * An AI tool's write (`ai/core/modelOps.ts`) in a static head that
   * is retired before its own pass. The tools are the shipped ones, called as
   * the REST door calls them; only the ORDER is forced: the head's pass is put
   * off until the rotation is done, its row stays owed.
   */
  describe('an AI write in a retired static head', () => {
    const FEW = 5
    const ai = (w: World, life: Life, tool: string, input: Record<string, unknown>, pool: unknown = db.pool) => executeAiTool({
      repo: life.repo, db: pool, identity: null, workspace: WS, rootUrl: w.rootUrl, canWrite: true, orgId: 'org',
      userId: null, userLabel: 'AI', session: new ModelSession(life.repo, w.rootUrl),
    } as unknown as AiToolCtx, tool, input) as Promise<{ created?: { id: string } }>
    /** The passes of `documentId` are put off; `resume` lets the recovery run them. */
    const putOff = (life: Life, documentId: string) => {
      const internal = life.statik as unknown as { project(d: { documentId: string }, h: unknown): Promise<void> }
      const real = internal.project
      const state = { held: 0, resume: () => { internal.project = real } }
      internal.project = async function (d, h) {
        if (d.documentId === documentId) { state.held += 1; return }
        return real.call(this, d, h)
      }
      return state
    }
    const restart = async (life: Life) => {
      await life.stop()
      const next = await boot(storageRepo(), false)
      await stable()
      return next
    }
    const owed = async () => (await queue()).filter((row) => row.revision !== row.projected)
    const editIn = async (life: Life, documentId: string, batch: string, change: (objects: Head['objects']) => void) => {
      const head = await life.repo.find<Head>(`automerge:${documentId}` as AutomergeUrl)
      head.change((doc) => { change(doc.objects); doc.writeBatchIds!.push(`${batch}-${WS.landscapeId}`) })
      await life.repo.flush([head.documentId])
    }
    /** `db.pool`, `hook` awaited just before the merge base is recorded. */
    const beforeTheBase = (hook: () => Promise<void>) => ({
      query: (...args: unknown[]) => (db.pool.query as (...a: unknown[]) => unknown)(...args),
      connect: async () => {
        const client = await db.pool.connect()
        return {
          query: async (text: string, params?: unknown[]) => {
            if (text.includes('SET epoch_forward_bases')) await hook()
            return client.query(text, params)
          },
          release: (error?: Error | boolean) => client.release(error),
        }
      },
    })
    const basesOf = async (documentId: string) => (await db.pool.query<{ bases: Record<string, unknown> | null }>(
      'SELECT epoch_forward_bases AS bases FROM read_model_overlay_segments WHERE document_id = $1', [documentId])).rows[0]!.bases

    it.each([['the head rotated before its pass', true], ['control, no rotation', false]] as const)('%s: served, and after a restart', async (_name, rotates) => {
      const w = await promotedWorkspace(true, FEW)
      const pass = rotates ? putOff(w.life, w.headId) : null
      const { created } = await ai(w, w.life, 'create_model_object', { type: 'system', name: 'By the AI' })
      const id = created!.id
      expect((await stored<Head>(w.headId)).objects[id]?.name, 'control: written into H, stored').toBe('By the AI')
      let current = w.headId
      if (pass) {
        current = await rotateNow(w.life, w.headId)
        await until('control: a pass of H was put off', () => pass.held > 0)
        expect((await served(id)), 'control: retired before its pass').toBeUndefined()
        pass.resume()
      }
      await stable()
      expect((await served(id))?.name).toBe('By the AI')
      expect((await stored<Head>(current)).objects[id]?.name, 'in the current head').toBe('By the AI')
      await restart(w.life)
      expect((await served(id))?.name, 'after a restart').toBe('By the AI')
      expect(await conflicts()).toEqual([])
      expect(await owed()).toEqual([])
    }, 120_000)

    it('an update of an object H lacks, another field of it edited in the next head: both are served, no conflict', async () => {
      const w = await promotedWorkspace(true, FEW)
      const pass = putOff(w.life, w.headId)
      await ai(w, w.life, 'update_model_object', { id: 'c', name: 'Renamed by the AI' })
      const nextId = await rotateNow(w.life, w.headId)
      await inNextHead(w.life, nextId, { description: 'edited in the next head' })
      await until('the next head projected the edit', async () => (await served('c'))?.description === 'edited in the next head')
      pass.resume()
      await stable()
      expect(await served('c')).toMatchObject({ name: 'Renamed by the AI', description: 'edited in the next head' })
      expect(await conflicts()).toEqual([])
      await restart(w.life)
      expect(await served('c')).toMatchObject({ name: 'Renamed by the AI', description: 'edited in the next head' })
    }, 120_000)

    it('a colleague writes in the same head, then again in the next one: both kept, no conflict', async () => {
      const w = await promotedWorkspace(true, FEW)
      const edit = async (documentId: string, batch: string, change: (objects: Head['objects']) => void) => {
        const head = await w.life.repo.find<Head>(`automerge:${documentId}` as AutomergeUrl)
        head.change((doc) => { change(doc.objects); doc.writeBatchIds!.push(`${batch}-${WS.landscapeId}`) })
        await w.life.repo.flush([head.documentId])
      }
      await edit(w.headId, 'm0', (objects) => { objects.m = { id: 'm', name: 'Marie', type: 'system' } })
      await until('the colleague is served', async () => (await served('m'))?.name === 'Marie')
      await stable()
      const pass = putOff(w.life, w.headId)
      const { created } = await ai(w, w.life, 'create_model_object', { type: 'system', name: 'By the AI' })
      await edit(w.headId, 'm1', (objects) => { objects.m!.description = 'in H' })
      const nextId = await rotateNow(w.life, w.headId)
      await edit(nextId, 'm2', (objects) => { objects.m = { id: 'm', name: 'Marie, again', type: 'system' } })
      await until('the next head is served', async () => (await served('m'))?.name === 'Marie, again')
      pass.resume()
      await stable()
      expect(await served('m')).toMatchObject({ name: 'Marie, again', description: 'in H' })
      expect((await served(created!.id))?.name).toBe('By the AI')
      expect(await conflicts()).toEqual([])
    }, 120_000)

    // Two tools of one agent step share a context (`agent.ts`): the first to
    // finish invalidates the session while the second, whose object was read
    // before a colleague's edit, is about to write. Forced at that read. The
    // merge base must be what the second tool read, not what is served now.
    it('two tools in parallel, the object read before a colleague edited another field: both are served', async () => {
      const w = await promotedWorkspace(true, FEW)
      const ctx = {
        repo: w.life.repo, db: db.pool, identity: null, workspace: WS, rootUrl: w.rootUrl, canWrite: true, orgId: 'org',
        userId: null, userLabel: 'AI', session: new ModelSession(w.life.repo, w.rootUrl),
      } as unknown as AiToolCtx
      const before = await ctx.session.snapshot()
      expect((before.objects as Head['objects']).c, 'control: read before the colleague').not.toHaveProperty('description')

      // The colleague edits c; that head is projected, then rotated in order.
      await inNextHead(w.life, w.headId, { description: 'by a colleague' })
      await until('the colleague is served', async () => (await served('c'))?.description === 'by a colleague')
      await stable()
      const nextId = await rotateNow(w.life, w.headId)
      Object.assign(w.life.statik, { overlayRotationQuietMs: NEVER_MS, overlayRotationMaxDelayMs: NEVER_MS })
      const next = await w.life.repo.find<Head>(`automerge:${nextId}` as AutomergeUrl)
      next.change((doc) => { for (let i = 0; i < OVERLAY_SEGMENT_SIZE; i += 1) doc.writeBatchIds!.push(`p-${WS.landscapeId}-${i}`) })
      await w.life.repo.flush([next.documentId])
      await stable()
      expect(next.doc()!.objects.c, 'control: the current head does not hold c').toBeUndefined()

      const pass = putOff(w.life, nextId)
      const session = ctx.session
      const real = session.snapshot.bind(session)
      session.snapshot = async () => {
        session.snapshot = real
        const read = await real()
        await executeAiTool(ctx, 'create_model_object', { type: 'system', name: 'The other tool' })
        return read
      }
      await executeAiTool(ctx, 'update_model_object', { id: 'c', name: 'Renamed by the AI' })
      expect((await stored<Head>(nextId)).objects.c?.name, 'control: written into the current head').toBe('Renamed by the AI')
      await rotateNow(w.life, nextId)
      await until('control: its pass was put off', () => pass.held > 0)
      pass.resume()
      await stable()
      expect(await served('c')).toMatchObject({ name: 'Renamed by the AI', description: 'by a colleague' })
      expect(await conflicts()).toEqual([])
    }, 120_000)

    it('a connection, another field of it edited in the next head', async () => {
      const w = await promotedWorkspace(true, FEW)
      const connHeadId = readMetaUrl(await stored<Meta>(w.metaId), 'editsConnectionShardUrl')!.replace('automerge:', '')
      const C = await w.life.repo.find<{ connections: Record<string, Entity>; writeBatchIds: string[] }>(`automerge:${connHeadId}` as AutomergeUrl)
      C.change((doc) => { for (let i = 0; i < OVERLAY_SEGMENT_SIZE; i += 1) doc.writeBatchIds.push(`cw-${WS.landscapeId}-${i}`) })
      await w.life.repo.flush([C.documentId])
      await stable()
      const pass = putOff(w.life, connHeadId)
      await ai(w, w.life, 'update_connection', { id: 'k', label: 'by the AI' })
      expect((await stored<{ connections: Record<string, Entity> }>(connHeadId)).connections.k?.label, 'control: in that head').toBe('by the AI')
      const nextId = await rotateNow(w.life, connHeadId)
      const next = await w.life.repo.find<{ connections: Record<string, Entity>; writeBatchIds: string[] }>(`automerge:${nextId}` as AutomergeUrl)
      next.change((doc) => {
        doc.connections.k = { id: 'k', fromId: 'b', toId: 'c', label: 'base', description: 'edited in the next head' }
        doc.writeBatchIds.push(`cn-${WS.landscapeId}`)
      })
      await w.life.repo.flush([next.documentId])
      await until('the next head is projected', async () => !(await owed()).some((row) => row.document_id === nextId))
      pass.resume()
      await stable()
      const { rows } = await db.pool.query<{ data: Entity }>(
        `SELECT data FROM ro_connections WHERE landscape_id = $1 AND version_id = $2 AND id = 'k'`, key())
      expect(rows[0]?.data).toMatchObject({ label: 'by the AI', description: 'edited in the next head' })
      expect(await conflicts()).toEqual([])
    }, 120_000)

    it('a head that declares no batch id (protocol v1): carried by its revision, none added', async () => {
      const w = await promotedWorkspace(false, FEW)
      const pass = putOff(w.life, w.headId)
      await ai(w, w.life, 'update_model_object', { id: 'c', name: 'Renamed by the AI' })
      const H = await stored<Head>(w.headId)
      expect([...(H.writeBatchIds ?? []), ...(H.forwardedBatchIds ?? [])]).toEqual([])
      const nextId = await rotateNow(w.life, w.headId)
      await inNextHead(w.life, nextId, { description: 'edited in the next head' })
      await until('the next head projected the edit', async () => (await served('c'))?.description === 'edited in the next head')
      pass.resume()
      await stable()
      expect(await served('c')).toMatchObject({ name: 'Renamed by the AI', description: 'edited in the next head' })
      expect(await conflicts()).toEqual([])
    }, 120_000)

    it('more objects than a head has room for: the write retires heads itself, all are served', async () => {
      const w = await promotedWorkspace(true, FEW)
      const count = OVERLAY_SEGMENT_SIZE * 2 + 6
      await ai(w, w.life, 'create_architecture', {
        systems: Array.from({ length: count }, (_, i) => ({ name: `Element ${i}`, description: 'one of many' })),
      })
      await stable()
      const { rows } = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND data->>'name' LIKE 'Element %'`, key())
      expect(rows[0]!.n).toBe(count)
      expect(await conflicts()).toEqual([])
    }, 120_000)

    it('a second write in a head whose first is already projected', async () => {
      const w = await promotedWorkspace(true, FEW)
      const first = (await ai(w, w.life, 'create_model_object', { type: 'system', name: 'First' })).created!.id
      await until('the first is served', async () => (await served(first))?.name === 'First')
      await stable()
      const pass = putOff(w.life, w.headId)
      const second = (await ai(w, w.life, 'create_model_object', { type: 'system', name: 'Second' })).created!.id
      await rotateNow(w.life, w.headId)
      expect(await served(second), 'control: retired before its pass').toBeUndefined()
      pass.resume()
      await stable()
      expect((await served(second))?.name).toBe('Second')
    }, 120_000)

    it('an object the head already holds, with a colleague\'s edit no pass has seen: no base is recorded, both edits are served', async () => {
      const w = await promotedWorkspace(true, FEW)
      const secondId = await rotateNow(w.life, w.headId)
      Object.assign(w.life.statik, { overlayRotationQuietMs: NEVER_MS, overlayRotationMaxDelayMs: NEVER_MS })
      const pass = putOff(w.life, secondId)
      await editIn(w.life, secondId, 'm', (objects) => { objects.f0 = { id: 'f0', name: 'Filler 0', type: 'system', status: 'planned' } })
      await ai(w, w.life, 'update_model_object', { id: 'f0', name: 'Renamed by the AI' })
      expect((await stored<Head>(secondId)).objects.f0, 'control: both in the head').toMatchObject({ name: 'Renamed by the AI', status: 'planned' })
      expect(await basesOf(secondId)).toBeNull()
      pass.resume()
      await stable()
      expect(await served('f0')).toMatchObject({ name: 'Renamed by the AI', status: 'planned' })
    }, 120_000)

    it('the head evicted while its base is recorded: the write is stored', async () => {
      const w = await promotedWorkspace(true, FEW)
      let evicted = false
      await ai(w, w.life, 'update_model_object', { id: 'c', name: 'Renamed by the AI' }, beforeTheBase(async () => {
        evicted = await new AutomergeResidencyLeases(w.life.repo).evict(w.headId)
      }))
      expect(evicted, 'control: evicted in that window').toBe(true)
      expect((await stored<Head>(w.headId)).objects.c?.name).toBe('Renamed by the AI')
    }, 120_000)

    it('an operation that may no longer write: no base recorded, the head unchanged', async () => {
      const w = await promotedWorkspace(true, FEW)
      const heads = [...A.getHeads(w.H.doc() as A.Doc<unknown>)]
      await expect(withWriteLedger(w.life.repo, () => ai(w, w.life, 'update_model_object', { id: 'c', name: 'AI' }), null,
        () => { throw new Error('lease lost') })).rejects.toThrow('lease lost')
      expect(await basesOf(w.headId)).toBeNull()
      expect([...A.getHeads(w.H.doc() as A.Doc<unknown>)]).toEqual(heads)
    }, 120_000)

    it('the segment\'s row held by another: refused within seconds, the head unchanged, and the same call passes after', async () => {
      const w = await promotedWorkspace(true, FEW)
      const heads = [...A.getHeads(w.H.doc() as A.Doc<unknown>)]
      const holder = await db.pool.connect()
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT 1 FROM read_model_overlay_segments WHERE document_id = $1 FOR UPDATE', [w.headId])
        const outcome = await Promise.race([
          ai(w, w.life, 'update_model_object', { id: 'c', name: 'AI' }).then(() => 'written', () => 'refused'),
          settle(6_000).then(() => 'still waiting after 6 s'),
        ])
        expect(outcome).toBe('refused')
        expect([...A.getHeads(w.H.doc() as A.Doc<unknown>)]).toEqual(heads)
      } finally { await holder.query('ROLLBACK'); holder.release() }
      await ai(w, w.life, 'update_model_object', { id: 'c', name: 'AI again' })
      await until('served', async () => (await served('c'))?.name === 'AI again')
    }, 120_000)

    // A known limit, accepted on 2026-12-25:
    // an undo written in the next head is undone by the late pass, with no
    // conflict, because the value there equals the merge base. A person's edit
    // meets it only when the retired head had already projected the object;
    // otherwise no base exists, and the undo stands with a `$` conflict.
    it.each([
      ['a person, H lacked the object', false, false, 'Base C', [{ entity_id: 'c', conflict_paths: ['$'] }]],
      ['a person, H had projected the object', false, true, 'Renamed', []],
      ['the AI, H lacked the object', true, false, 'Renamed', []],
      ['the AI, H had projected the object', true, true, 'Renamed', []],
    ] as const)('ACCEPTED LIMIT, a rename undone in the next head before the late pass: %s; a second undo stands', async (_name, byAi, held, afterPass, conflict) => {
      const w = await promotedWorkspace(true, FEW)
      const c = { id: 'c', name: 'Base C', type: 'system', tags: ['x'], ...(held ? { status: 'planned' } : {}) }
      if (held) {
        await editIn(w.life, w.headId, 'l0', (objects) => { objects.c = { ...c } })
        await until('H projected the object', async () => (await served('c'))?.status === 'planned')
        await stable()
      }
      const pass = putOff(w.life, w.headId)
      if (byAi) await ai(w, w.life, 'update_model_object', { id: 'c', name: 'Renamed' })
      else await editIn(w.life, w.headId, 'l1', (objects) => { if (held) objects.c!.name = 'Renamed'; else objects.c = { ...c, name: 'Renamed' } })
      const nextId = await rotateNow(w.life, w.headId)
      await editIn(w.life, nextId, 'l2', (objects) => { objects.c = { ...c } })
      await until('the undo is projected', async () => !(await owed()).some((row) => row.document_id === nextId))
      expect((await served('c'))?.name, 'control: undone').toBe('Base C')
      await until('control: a pass of H was put off', () => pass.held > 0)
      pass.resume()
      await stable()
      expect((await served('c'))?.name).toBe(afterPass)
      expect(await conflicts()).toEqual(conflict)

      await editIn(w.life, nextId, 'l3', (objects) => { objects.c!.name = 'Base C' })
      await stable()
      expect((await served('c'))?.name, 'undone again').toBe('Base C')
      await editIn(w.life, w.headId, 'l4', (objects) => { objects.z = { id: 'z', name: 'Z', type: 'system' } })
      await until('another pass of H', async () => (await served('z'))?.name === 'Z')
      await stable()
      expect((await served('c'))?.name, 'after another pass of H').toBe('Base C')
      await restart(w.life)
      expect((await served('c'))?.name, 'after a restart').toBe('Base C')
    }, 120_000)

  })

  /**
   * The AI reads an element, a colleague edits something else in it,
   * the AI writes. No rotation, no stop: what is SERVED must hold both.
   */
  describe('an AI write after a colleague edited the same element', () => {
    type Any = Record<string, unknown>
    const usage = (id: string, technologyId: string) => ({
      id, technologyId, catalogRevision: 1, role: 'protocol', snapshot: { schemaVersion: 1, name: technologyId, defaultRole: 'protocol' },
    })
    beforeEach(() => {
      vi.spyOn(TagRepository.prototype, 'resolveTags').mockImplementation(async (_org, ids) => ({
        resolved: ids.map((id) => ({ requestedId: id, tag: { id, value: id, color: '#fff', groupId: 'gr', groupName: 'Gr', version: 1, lifecycleStatus: 'active' } })),
        unresolvedIds: [],
      }) as never)
      vi.spyOn(TechnologyRepository.prototype, 'get').mockImplementation(async (_org, id) => ({
        technology: { id, scope: 'organization', lifecycleStatus: 'active', revision: {
          revision: 1, name: id, category: 'protocol', defaultRole: 'protocol', recommendedShapeTypes: ['app', 'system'], description: '' } },
      }) as never)
    })
    afterEach(() => { vi.restoreAllMocks() })

    const ctxOf = (w: World, life: Life) => ({
      repo: life.repo, db: db.pool, identity: null, workspace: WS, rootUrl: w.rootUrl, canWrite: true, orgId: 'org',
      userId: null, userLabel: 'AI', session: new ModelSession(life.repo, w.rootUrl),
    } as unknown as AiToolCtx)
    const servedIn = async (coll: 'objects' | 'connections', id: string) => (await db.pool.query<{ data: Any }>(
      `SELECT data FROM ${coll === 'objects' ? 'ro_objects' : 'ro_connections'} WHERE landscape_id = $1 AND version_id = $2 AND id = $3`, [...key(), id])).rows[0]?.data
    const headOf = async (w: World, coll: 'objects' | 'connections') =>
      w.life.repo.find<Any>(readMetaUrl(await stored<Meta>(w.metaId), coll === 'objects' ? 'editsObjectShardUrl' : 'editsConnectionShardUrl') as AutomergeUrl)
    let batch = 0
    const colleague = async (w: World, coll: 'objects' | 'connections', id: string, change: (map: Record<string, Any>) => void) => {
      const head = await headOf(w, coll)
      head.change((doc) => {
        change(doc[coll] as Record<string, Any>);
        (doc.writeBatchIds as string[]).push(`t26-${batch += 1}-${WS.landscapeId}`)
      })
      await w.life.repo.flush([head.documentId])
      const expected = JSON.parse(JSON.stringify((head.doc()![coll] as Record<string, Any>)[id])) as Any
      await until('the colleague is served', async () => isDeepStrictEqual(await servedIn(coll, id), expected)).catch(async (error) => {
        throw new Error(`${String(error)}: ${JSON.stringify({ expected, served: await servedIn(coll, id) })}`)
      })
    }

    const rich = { tagAssignments: { t1: { tagId: 't1' } }, tagOrder: ['t1'], technologyUsages: { u1: usage('u1', 'tech-1') }, technologyUsageOrder: ['u1'] }
    const whole = {
      objects: { id: 'c', name: 'Base C', type: 'system', shortDescription: '', tags: ['x'], ...rich },
      connections: { id: 'k', fromId: 'b', toId: 'c', label: 'base', ...rich },
    }
    const describeIt = (e: Any) => { e.description = 'by a colleague' }
    const tagIt = (e: Any) => { (e.tagAssignments as Any).t2 = { tagId: 't2' }; (e.tagOrder as string[]).push('t2') }
    const useIt = (e: Any) => { (e.technologyUsages as Any).u2 = usage('u2', 'tech-2'); (e.technologyUsageOrder as string[]).push('u2') }
    const cases = (['objects', 'connections'] as const).flatMap((coll) => {
      const id = whole[coll].id
      const target = { targetKind: coll.slice(0, -1), targetId: id }
      return [
        [coll === 'objects' ? 'update_model_object' : 'update_connection', coll, { id, ...(coll === 'objects' ? { name: 'By the AI' } : { label: 'By the AI' }) },
          describeIt, { description: 'by a colleague', ...(coll === 'objects' ? { name: 'By the AI' } : { label: 'By the AI' }) }],
        ['assign_tags', coll, { ...target, tagIds: ['t9'] }, tagIt, { tagOrder: ['t1', 't2', 't9'] }],
        ['remove_tags', coll, { ...target, tagIds: ['t1'] }, tagIt, { tagAssignments: { t2: { tagId: 't2' } }, tagOrder: ['t2'] }],
        ['assign_technology', coll, { ...target, technologyId: 'tech-9' }, useIt, { technologyUsageOrder: ['u1', 'u2', expect.any(String)] }],
        ['remove_technology', coll, { ...target, technologyId: 'tech-1' }, useIt, { technologyUsageOrder: ['u2'] }],
      ] as const
    })

    it.each(cases)('%s on %s: what is served holds both, also after a restart', async (tool, coll, input, change, both) => {
      const w = await promotedWorkspace(true, 5)
      const { id } = whole[coll]
      if (tool !== 'update_model_object' && tool !== 'update_connection') {
        await colleague(w, coll, id, (map) => { map[id] = structuredClone(whole[coll]) })
      }
      const ctx = ctxOf(w, w.life)
      await ctx.session.snapshot()
      await colleague(w, coll, id, (map) => { if (!map[id]) map[id] = structuredClone(whole[coll]); change(map[id]!) })
      await executeAiTool(ctx, tool, input)
      await stable()
      expect(await servedIn(coll, id)).toMatchObject(both)
      expect(await conflicts()).toEqual([])
      await w.life.stop()
      await boot(storageRepo(), false)
      await stable()
      expect(await servedIn(coll, id), 'after a restart').toMatchObject(both)
    }, 120_000)

    it('an object the AI read before a colleague edited another field, no rotation: the colleague\'s field is kept', async () => {
      const w = await promotedWorkspace(true, 5)
      const ctx = ctxOf(w, w.life)
      await ctx.session.snapshot()
      await inNextHead(w.life, w.headId, { description: 'by a colleague' })
      await until('the colleague is served', async () => (await served('c'))?.description === 'by a colleague')
      await executeAiTool(ctx, 'update_model_object', { id: 'c', name: 'Renamed by the AI' })
      await stable()
      expect(await served('c')).toMatchObject({ name: 'Renamed by the AI', description: 'by a colleague' })
    }, 120_000)

    // The writer of the Git sync alone: a run refuses a summary workspace (`summary-unsupported`), but the AI tools update through the same function.
    it('200 objects updated at once: one head holds them all until the rotation, which empties it', async () => {
      const w = await promotedWorkspace(true, 5)
      const write = (changes: object) => writeModelChanges({
        repo: w.life.repo, db: db.pool, rootUrl: w.rootUrl, workspace: WS, isObject: () => true, app: {}, readModel: async () => ({}), checkpoint: async () => {}, mayChange: () => {},
        changes: { objects: {}, connections: {}, newObjects: {}, newConnections: {}, newTags: {}, remove: [], ...changes },
      } as unknown as WriteChangesArgs)
      const segments = async () => {
        const urls = readMetaUrls(await stored<Meta>(w.metaId), 'editsObjectShardUrls')!
        return Promise.all(urls.map(async (url) => ({ id: url.replace('automerge:', ''), size: Object.keys((await stored<Head>(url.replace('automerge:', ''))).objects ?? {}).length })))
      }
      const sizes = async () => (await segments()).map(({ size }) => size)
      const ids = Array.from({ length: 200 }, (_, n) => `n${n}`)
      const faults = async () => {
        // Long after the last write: before that, a full head is not a fault.
        await db.pool.query(`UPDATE read_model_static_document_queue SET enqueued_at = now() - interval '3 hours' WHERE landscape_id = $1 AND version_id = $2`, key())
        const report = await fsckWorkspace(db.pool, w.life.repo, WS, w.rootUrl)
        expect(report.checksRun).toContain('overlay-head-bounded')
        return report.findings.map(({ check }) => check).sort()
      }
      const rotate = async () => {
        await rotateNow(w.life, (await segments()).at(-1)!.id)
        Object.assign(w.life.statik, { overlayRotationQuietMs: NEVER_MS, overlayRotationMaxDelayMs: NEVER_MS })
        await stable()
      }
      const start = await sizes()
      expect(start.at(-1)).toBe(5)
      // What the fixture itself lacks (no registry write head, an epoch rolled by hand).
      const known = await faults()
      expect(known).not.toContain('overlay-head-bounded')

      // On this plane new objects are not split either: the projector rotates, not the writer.
      await write({ newObjects: Object.fromEntries(ids.map((id) => [id, { id, name: id, type: 'system', description: 'Before' }])) })
      await stable()
      expect(await sizes()).toEqual([...start.slice(0, -1), 205])
      await rotate()
      expect(await sizes()).toEqual([...start.slice(0, -1), 205, 0])

      await write({ objects: Object.fromEntries(ids.map((id) => [id, { set: { description: 'After' }, expect: { description: 'Before' } }])) })
      await stable()
      expect(await sizes()).toEqual([...start.slice(0, -1), 205, 200])
      expect(200).toBeGreaterThan(OVERLAY_HEAD_CEILING)
      expect(await faults(), 'control: without a rotation, the check sees it').toEqual([...known, 'overlay-head-bounded'].sort())
      await rotate()
      expect(await sizes()).toEqual([...start.slice(0, -1), 205, 200, 0])
      expect(await faults()).toEqual(known)

      const { rows } = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND data->>'description' = 'After'`, key())
      expect(rows[0]!.n).toBe(200)
      expect(await conflicts()).toEqual([])
    }, 240_000)
  })
})
