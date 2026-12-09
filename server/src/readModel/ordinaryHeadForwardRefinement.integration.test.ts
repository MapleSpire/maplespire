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

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, type DocHandle } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { AutomergeResidencyLeases } from '../automergeResidency.js'
import { cachedHandles } from '../automergeRepoCompat.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { setWorkspaceDocumentsRegistrationForTest } from '../rbac/docScope.js'
import { ensureReadModelSchema } from './schema.js'
import { startReadModelProjector } from './projectorService.js'
import type { OrdinaryHeadRotationConfig } from './ordinaryHeadRotation.js'
import type { WorkspaceKey } from './projector.js'
import { collectAutomergeEntityConflicts, wholeEntityConflictIds } from './overlayHistoryProtocol.js'
import { overlayBatchStatuses } from './overlayHistoryStore.js'
import { readOrdinaryHeadRetirement } from './ordinaryHeadForwarding.js'

/**
 * the large-workspace read-model work — the two shapes in which the ORDINARY plane's forward of a retired
 * head's late write lost an offline edit while the batch was acknowledged
 * `projected` (the client then believes the write landed).
 *
 * Both come from the first write of an entity into a fresh head being a WHOLE
 * entity put (`bridge.ts`, `writeEditsShards`: `if (s.objects[id])
 * reconcile(…) else s.objects[id] = clean`), and both were found by the
 * correctness lens of the rotated-workspace promotion on the pure functions of the shared forwarder
 *. The static plane was fixed there
 * (`refineRetiredHeadPlan`); the ordinary projector called `forwardRetiredHead`
 * with no refinement:
 *
 *  (a) a `$` CONFLICT in the retired head: Marie first-puts o1 into h0 while
 *      it is current (published), h0 rotates, and Paul — offline since before
 *      Marie's put — first-puts o1 too (his rename). His actor sorts lower, so
 *      his branch LOSES the JSON winner: the plan saw o1 unchanged
 *      (`ignored: ['o1']`) and carried nothing;
 *  (b) an entity ABSENT from the retired head at the forwarding point: o1
 *      lives in a base shard, h0 rotates, Marie (online) then edits another
 *      field of o1 — her whole-entity put lands in the fresh head h1 — and
 *      Paul's offline rename is a first put into h0. The plan's base is
 *      absent, the merge took `{}`, every field of Paul's put differing from
 *      h1's read as a conflict the current value won: the rename was lost.
 *
 * What is real: PostgreSQL storage, the ordinary projector with
 * `AM_ORDINARY_HEAD_ROTATION=on` (the config it reads), the rotation (the
 * projector's own, triggered by the head crossing its change threshold), the
 * forward, the current head's projection and its batch acknowledgement,
 * `ro_objects`, a cold rebuild from a second Repo. Simulated, faithfully: the
 * clients — Automerge forks with their own actors whose one change is the
 * bridge's branch for an id the head does not hold, merged into the server's
 * handle exactly as a sync connection delivers them (the method of
 * `ordinaryHeadFirstWriteConflict.integration.test.ts`).
 *
 * Isolated schema, TEST_DATABASE_URL; skips without a database.
 */
const connection = process.env.TEST_DATABASE_URL
const suite = describe.skipIf(!connection)
const WS: WorkspaceKey = { landscapeId: 'ls-g416n', versionId: 'v1' }
const LISTED = `${WS.landscapeId}/${WS.versionId}`

let db: IsolatedSchemaDb

type Entity = { id: string; [field: string]: unknown }
type ObjHead = { objects: Record<string, Entity>; writeBatchIds: string[]; forwardedBatchIds?: string[] }
type Meta = {
  objectShardUrls: string[]
  connectionShardUrls: string[]
  editsObjectShardUrl: string
  editsObjectShardUrls: string[]
  editsConnectionShardUrl: string
  editsConnectionShardUrls: string[]
  groups: Record<string, unknown>
}

const O1: Entity = { id: 'o1', name: 'Before', description: 'D0', type: 'system' }
const MARIE = 'ff'.repeat(16)
const PAUL = '00'.repeat(16)

async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = await fn()
    if (ok(v)) return v
    if (Date.now() - start > ms) return v
    await new Promise((r) => setTimeout(r, 25))
  }
}
const settle = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms))

function storageRepo() {
  const adapter = new PostgresStorageAdapter({ db: db.pool })
  return new Repo({ storage: adapter, network: [], saveDebounceRate: 60_000 })
}

interface Workspace {
  repo: Repo
  rootUrl: string
  meta: DocHandle<Meta>
  head: DocHandle<ObjHead>
}

/** o1 lives ONLY in the base shard; the current head `h0` does not hold it. */
async function workspace(repo: Repo): Promise<Workspace> {
  const base = repo.create<{ objects: Record<string, Entity> }>({ objects: { o1: { ...O1 } } })
  const head = repo.create<ObjHead>({ objects: {}, writeBatchIds: [] })
  const connHead = repo.create({ connections: {}, writeBatchIds: [] })
  const meta = repo.create<Meta>({
    objectShardUrls: [base.url, head.url],
    connectionShardUrls: [connHead.url],
    editsObjectShardUrl: head.url,
    editsObjectShardUrls: [head.url],
    editsConnectionShardUrl: connHead.url,
    editsConnectionShardUrls: [connHead.url],
    groups: {},
  })
  const registry = repo.create({ diagrams: {} })
  const root = repo.create({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [registry.url] })
  const handles = [base, head, connHead, meta, registry, root]
  await Promise.all(handles.map((h) => h.whenReady()))
  await repo.flush()
  for (const h of handles) {
    await db.pool.query(
      'INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [String(h.documentId), WS.landscapeId, WS.versionId],
    )
  }
  return { repo, rootUrl: root.url, meta, head }
}

let restoreRegistration: () => void = () => {}

function on(maxChanges: number): OrdinaryHeadRotationConfig {
  return { mode: 'on', allowlist: new Set([LISTED]), maxActors: 1_000_000, maxChanges }
}

async function start(ws: Workspace, config: OrdinaryHeadRotationConfig, residency?: AutomergeResidencyLeases) {
  return startReadModelProjector(
    ws.repo, ws.rootUrl, db.pool, WS, residency, 0, undefined,
    undefined, undefined, undefined, config,
  )
}

function quietLogs() {
  const spies = [
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'log').mockImplementation(() => {}),
  ]
  return () => { for (const spy of spies) spy.mockRestore() }
}

function changeHeadTo(head: DocHandle<ObjHead>, target: number) {
  let index = 0
  while (A.stats(head.doc() as A.Doc<unknown>).numChanges < target) {
    head.change((d) => { d.objects[`n${index}`] = { id: `n${index}`, name: `N${index}`, type: 'system' } })
    index += 1
  }
}

const roObject = async (id: string) => (await db.pool.query<{ data: Record<string, unknown> }>(
  'SELECT data FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3',
  [WS.landscapeId, WS.versionId, id],
)).rows[0]?.data
const roObjectRows = async () => (await db.pool.query<{ id: string; data: unknown }>(
  'SELECT id, data FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 ORDER BY id',
  [WS.landscapeId, WS.versionId],
)).rows
const batchStatus = async (batchId: string) => (await overlayBatchStatuses(db.pool, WS, [batchId]))[0]?.status
const currentHead = (ws: Workspace) => ws.meta.doc().editsObjectShardUrl

/** A tab: a fork of `doc` with its own actor. `firstPut` is the bridge's
 * branch for an id the head does not hold — the whole entity — plus its batch
 * id; `deliver` merges it into the server's handle as a sync would. */
function tab(doc: A.Doc<ObjHead>, actor: string) {
  let fork = A.clone(doc, { actor })
  return {
    firstPut(entity: Entity, batchId: string) {
      fork = A.change(fork, (s) => {
        s.writeBatchIds.push(batchId)
        expect(s.objects[entity.id], 'premise: the head does not hold the entity in this tab').toBeUndefined()
        s.objects[entity.id] = { ...entity }
      })
    },
    deliver(handle: DocHandle<ObjHead>) { handle.update((d) => A.merge(d, fork)) },
  }
}

/** Rotate `head` (the current one) for real: push it over the threshold and
 * wait for the projector's own rotation to repoint ModelMeta. Returns the
 * fresh head. */
async function rotate(ws: Workspace, threshold: number, head: DocHandle<ObjHead> = ws.head): Promise<DocHandle<ObjHead>> {
  changeHeadTo(head, threshold)
  const childUrl = await until(() => currentHead(ws), (url) => url !== head.url)
  expect(childUrl, 'the projector must have rotated the head').not.toBe(head.url)
  const row = await until(
    () => readOrdinaryHeadRetirement(db.pool, WS, 'object', String(head.documentId)),
    (r) => r?.status === 'retired',
  )
  expect(row?.retirementHeads?.length, 'a `retired` row carrying H_r').toBeGreaterThan(0)
  const child = await ws.repo.find<ObjHead>(childUrl as never)
  await settle(300)
  return child
}

interface Run {
  ws: Workspace
  threshold: number
  stop: () => void
  repos: Repo[]
}

async function begin(extraChanges: number, leases?: (repo: Repo) => AutomergeResidencyLeases): Promise<Run> {
  const repo = storageRepo()
  const ws = await workspace(repo)
  const threshold = A.stats(ws.head.doc() as A.Doc<unknown>).numChanges + extraChanges
  const stop = await start(ws, on(threshold), leases?.(repo))
  expect(await until(() => roObject('o1'), (x) => x?.name === 'Before')).toEqual(O1)
  return { ws, threshold, stop, repos: [repo] }
}

/** Waits for Paul's batch to be acknowledged and the forward to settle, then
 * rebuilds cold from a second process over the same storage. */
async function acknowledgedAndCold(run: Run, h0: DocHandle<ObjHead>, expectRo: (x: Record<string, unknown> | undefined) => boolean) {
  const status = await until(() => batchStatus('batch-paul'), (s) => s === 'projected')
  const row = await until(
    () => readOrdinaryHeadRetirement(db.pool, WS, 'object', String(h0.documentId)),
    (r) => Boolean(r?.forwardedHeads),
  )
  const ro = await until(() => roObject('o1'), expectRo, 3000)
  await settle(300)
  const roWarm = await roObjectRows()
  await run.ws.repo.flush()
  run.stop()
  const repo2 = storageRepo()
  run.repos.push(repo2)
  await db.pool.query('TRUNCATE ro_objects')
  run.stop = await start({ ...run.ws, repo: repo2 }, on(run.threshold))
  const roCold = await until(roObjectRows, (rows) => JSON.stringify(rows) === JSON.stringify(roWarm))
  return { status, row, ro, roWarm, roCold }
}

async function finish(run: Run, restoreLogs: () => void) {
  run.stop()
  restoreLogs()
  await settle(300)
  for (const r of run.repos) await r.shutdown()
}

suite('G4-16n — a late write into a retired head on the ORDINARY plane, after a real rotation', () => {
  beforeAll(async () => {
    db = await createIsolatedSchemaDb(connection!, 'ordinary_head_forward_refinement')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query(`CREATE TABLE scopes (kind TEXT, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
  })
  afterAll(async () => { await settle(500); await db?.teardown() })
  beforeEach(async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await db.pool.query(`TRUNCATE automerge_storage, automerge_document_workspace, ro_objects, ro_connections, ro_groups,
          read_model_projection_state, read_model_change_events, read_model_overlay_batch_acks,
          read_model_overlay_entity_bases, read_model_overlay_conflicts, read_model_ordinary_head_retirements,
          read_model_document_watermarks`)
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
          [documentId, landscapeId, versionId],
        )
      }
      return { claimed: documentIds, alreadyOurs: [], foreign: [], missingVersion: false }
    })
  })
  afterEach(() => { restoreRegistration() })

  // Shape (a). THE MUTANT this exists to kill: the ordinary projector passing
  // no `refinePlan` — then `o1` is `ignored`, h1 never holds Paul's rename,
  // `ro_objects` keeps `Before`, and `batch-paul` is acknowledged all the same.
  /** Shape (a) up to Paul's late put: Marie's first put of o1 published from
   * h0 while current, h0 rotated for real, Paul's losing first put delivered
   * into h0. Pierre went offline after the rotation holding h0 with Marie's
   * map only. */
  async function losingBranch(run: Run) {
    const h0 = run.ws.head
    // Paul went offline BEFORE Marie's put: his tab does not hold o1.
    const paul = tab(h0.doc() as A.Doc<ObjHead>, PAUL)
    const marie = tab(h0.doc() as A.Doc<ObjHead>, MARIE)
    marie.firstPut({ ...O1, description: 'D-marie' }, 'batch-marie')
    marie.deliver(h0)
    expect(await until(() => roObject('o1'), (x) => x?.description === 'D-marie'), 'Marie published from h0 while current')
      .toEqual({ ...O1, description: 'D-marie' })
    const h1 = await rotate(run.ws, run.threshold)
    let pierre = A.clone(h0.doc() as A.Doc<ObjHead>, { actor: '77'.repeat(16) })

    paul.firstPut({ ...O1, name: 'Paul offline' }, 'batch-paul')
    paul.deliver(h0)
    const conflicts = collectAutomergeEntityConflicts(h0.doc().objects as Record<string, unknown>)
    expect(wholeEntityConflictIds(conflicts), 'anti-void: a `$` at o1 in the retired head').toEqual(['o1'])
    expect(h0.doc().objects.o1.name, 'anti-void: Paul\'s branch LOSES the JSON winner').toBe('Before')
    return {
      h0,
      h1,
      /** Pierre's later offline FIELD write into the map he holds (Marie's). */
      pierreWrites(technology: string) {
        pierre = A.change(pierre, (doc) => {
          doc.objects.o1.technology = technology
          doc.writeBatchIds.push('batch-pierre')
        })
        h0.update((doc) => A.merge(doc, pierre))
      },
    }
  }

  it('(a) a late first put that LOSES a `$` conflict in the retired head is forwarded as the union; the retired head is never written', async () => {
    const restoreLogs = quietLogs()
    // Marie's put must not rotate the head by itself: two changes of room.
    const run = await begin(3)
    try {
      const { h0, h1 } = await losingBranch(run)
      const retiredHeads = A.getHeads(h0.doc() as A.Doc<unknown>)

      const union = { ...O1, name: 'Paul offline', description: 'D-marie' }
      const out = await acknowledgedAndCold(run, h0, (x) => x?.name === 'Paul offline')
      expect(out.status, 'Paul\'s batch is acknowledged').toBe('projected')
      expect(out.ro, 'both edits served').toEqual(union)
      expect(h1.doc().objects.o1, 'the union forwarded into the current head').toEqual(union)
      expect(A.getHeads(h0.doc() as A.Doc<unknown>), 'the server never writes into the retired head').toEqual(retiredHeads)
      expect(wholeEntityConflictIds(collectAutomergeEntityConflicts(h0.doc().objects as Record<string, unknown>)),
        'the `$` stays in the retired head').toEqual(['o1'])
      expect(out.roCold, 'a cold rebuild serves the same rows').toEqual(out.roWarm)
    } finally {
      await finish(run, restoreLogs)
    }
  }, 60_000)

  // The retired head is never healed (a heal written there would replace the
  // map at o1, and Pierre's later field write into the map he holds would land
  // in an orphan): his write is still forwarded after the union was.
  it('(a) a later offline FIELD write into the retired head\'s map is still forwarded after the union was', async () => {
    const restoreLogs = quietLogs()
    const run = await begin(3)
    try {
      const { h0, h1, pierreWrites } = await losingBranch(run)
      expect(await until(() => roObject('o1'), (x) => x?.name === 'Paul offline'), 'control: the union was forwarded')
        .toMatchObject({ name: 'Paul offline', description: 'D-marie' })
      pierreWrites('Pierre')
      const all = { ...O1, name: 'Paul offline', description: 'D-marie', technology: 'Pierre' }
      expect(await until(() => roObject('o1'), (x) => x?.technology === 'Pierre')).toEqual(all)
      expect(h1.doc().objects.o1).toEqual(all)
      expect(await until(() => batchStatus('batch-pierre'), (s) => s === 'projected')).toBe('projected')
      expect(wholeEntityConflictIds(collectAutomergeEntityConflicts(h0.doc().objects as Record<string, unknown>))).toEqual(['o1'])
    } finally {
      await finish(run, restoreLogs)
    }
  }, 60_000)

  // The `$` stays in the retired head for ever, so the forward's BASE is the
  // union at its `from` too: with the winner as base, Pierre's later touch of
  // o1 re-applied Paul's rename over an undo made in the current head since.
  it('(a) an undo in the current head survives a later touch of the `$` entity in the retired head', async () => {
    const restoreLogs = quietLogs()
    const run = await begin(3)
    try {
      const { h1, pierreWrites } = await losingBranch(run)
      expect(await until(() => roObject('o1'), (x) => x?.name === 'Paul offline'), 'control: the union was forwarded')
        .toMatchObject({ name: 'Paul offline' })
      h1.change((doc) => { doc.objects.o1.name = 'Before' })
      expect(await until(() => roObject('o1'), (x) => x?.name === 'Before'), 'the undo published').toMatchObject({ name: 'Before' })
      pierreWrites('Pierre')
      const undone = { ...O1, description: 'D-marie', technology: 'Pierre' }
      expect(await until(() => roObject('o1'), (x) => x?.technology === 'Pierre')).toEqual(undone)
      await settle(300)
      expect(h1.doc().objects.o1).toEqual(undone)
      expect(await roObject('o1')).toEqual(undone)
    } finally {
      await finish(run, restoreLogs)
    }
  }, 60_000)

  // Shape (b). Same mutant: merged against `{}`, Paul's `name` reads as a
  // conflict h1's whole entity wins, and the rename is lost while
  // `batch-paul` is acknowledged.
  it('(b) a late first put of an entity ABSENT at the forwarding point merges against what the chain served, not `{}`', async () => {
    const restoreLogs = quietLogs()
    const run = await begin(2)
    try {
      const h0 = run.ws.head
      const paul = tab(h0.doc() as A.Doc<ObjHead>, PAUL)
      const h1 = await rotate(run.ws, run.threshold)
      expect(h1.doc().objects.o1, 'premise: the fresh head does not hold o1').toBeUndefined()
      // Marie, online after the rotation: her whole-entity put into h1.
      const marie = tab(h1.doc() as A.Doc<ObjHead>, MARIE)
      marie.firstPut({ ...O1, technology: 'Marie' }, 'batch-marie')
      marie.deliver(h1)
      expect(await until(() => roObject('o1'), (x) => x?.technology === 'Marie')).toEqual({ ...O1, technology: 'Marie' })

      paul.firstPut({ ...O1, name: 'Paul offline' }, 'batch-paul')
      paul.deliver(h0)
      const retiredHeads = A.getHeads(h0.doc() as A.Doc<unknown>)

      const both = { ...O1, name: 'Paul offline', technology: 'Marie' }
      const out = await acknowledgedAndCold(run, h0, (x) => x?.name === 'Paul offline')
      expect(out.status, 'Paul\'s batch is acknowledged').toBe('projected')
      expect(out.ro, 'both edits served').toEqual(both)
      expect(h1.doc().objects.o1, 'Paul\'s rename written leaf by leaf into the current head').toEqual(both)
      expect(A.getHeads(h0.doc() as A.Doc<unknown>), 'the server never writes into the retired head').toEqual(retiredHeads)
      expect(out.roCold, 'a cold rebuild serves the same rows').toEqual(out.roWarm)
    } finally {
      await finish(run, restoreLogs)
    }
  }, 60_000)

  // (b) when the later holder has NO captured base — its projection has not
  // run yet when the forward plans, or it is a fold product (which receives
  // no base rows): the base comes from the OLDER listed segments, here the
  // base shard, read as the cold build reads it.
  it('(b) with a later holder that has no captured base, the base is what the older segments (the base shard) serve', async () => {
    const restoreLogs = quietLogs()
    const run = await begin(2)
    try {
      const h0 = run.ws.head
      const paul = tab(h0.doc() as A.Doc<ObjHead>, PAUL)
      const h1 = await rotate(run.ws, run.threshold)
      const marie = tab(h1.doc() as A.Doc<ObjHead>, MARIE)
      marie.firstPut({ ...O1, technology: 'Marie' }, 'batch-marie')
      marie.deliver(h1)
      expect(await until(() => roObject('o1'), (x) => x?.technology === 'Marie')).toEqual({ ...O1, technology: 'Marie' })
      const removed = await db.pool.query(
        'DELETE FROM read_model_overlay_entity_bases WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3',
        [WS.landscapeId, WS.versionId, String(h1.documentId)],
      )
      expect(removed.rowCount, 'anti-void: h1 had captured o1\'s base').toBeGreaterThan(0)

      paul.firstPut({ ...O1, name: 'Paul offline' }, 'batch-paul')
      paul.deliver(h0)
      const both = { ...O1, name: 'Paul offline', technology: 'Marie' }
      expect(await until(() => roObject('o1'), (x) => x?.name === 'Paul offline')).toEqual(both)
      expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected')).toBe('projected')
      expect(h1.doc().objects.o1).toEqual(both)
    } finally {
      await finish(run, restoreLogs)
    }
  }, 60_000)

  // Control for (b): with NO later head holding o1. Before the large-workspace read-model work the
  // forward's `current` included the retired head's own LIVE value (Paul's
  // put), so this shape was not lossy then (green on ce6bfc04). Since the
  // retired head contributes its value at the forwarding point instead (the
  // `$` mirror, review round 2), `current` is the base shard's value and the
  // refinement's chain base is what keeps it green (the mutant passing no
  // refinement turns it red). Kept as the boundary of (b).
  it('control (b) without a later holder: Paul\'s late first put reaches the current head whole', async () => {
    const restoreLogs = quietLogs()
    const run = await begin(2)
    try {
      const h0 = run.ws.head
      const paul = tab(h0.doc() as A.Doc<ObjHead>, PAUL)
      const h1 = await rotate(run.ws, run.threshold)
      paul.firstPut({ ...O1, name: 'Paul offline' }, 'batch-paul')
      paul.deliver(h0)
      const out = await acknowledgedAndCold(run, h0, (x) => x?.name === 'Paul offline')
      expect(out.status).toBe('projected')
      expect(out.ro).toEqual({ ...O1, name: 'Paul offline' })
      expect(h1.doc().objects.o1).toEqual({ ...O1, name: 'Paul offline' })
      expect(out.roCold).toEqual(out.roWarm)
    } finally {
      await finish(run, restoreLogs)
    }
  }, 60_000)

  // Correctness lens, round 2 (S1, executed on both planes): the MIRROR of (a)
  // — the late put WINS the `$`. Read live, the retired head served the late
  // put itself as the forward's `current`, and Marie's published description
  // was undone in h1 and ro_objects while batch-paul was acknowledged. The
  // retired head now contributes its value at the forwarding point. The
  // control holds o1 in h1 already (an online put after the rotation).
  for (const laterOnlineHolder of [false, true]) {
    it(`(a) a late first put that WINS the \`$\` keeps the earlier published branch's fields${laterOnlineHolder ? ' (control: h1 holds o1)' : ''}`, async () => {
      const restoreLogs = quietLogs()
      const run = await begin(3)
      try {
        const h0 = run.ws.head
        const before = A.clone(h0.doc() as A.Doc<ObjHead>)
        // Marie's actor sorts LOW this time.
        const marie = tab(h0.doc() as A.Doc<ObjHead>, PAUL)
        marie.firstPut({ ...O1, description: 'D-marie' }, 'batch-marie')
        marie.deliver(h0)
        expect(await until(() => roObject('o1'), (x) => x?.description === 'D-marie')).toEqual({ ...O1, description: 'D-marie' })
        const h1 = await rotate(run.ws, run.threshold)
        let expected: Record<string, unknown> = { ...O1, name: 'Paul offline', description: 'D-marie' }
        if (laterOnlineHolder) {
          const jean = tab(h1.doc() as A.Doc<ObjHead>, '55'.repeat(16))
          jean.firstPut({ ...O1, description: 'D-marie', technology: 'Jean' }, 'batch-jean')
          jean.deliver(h1)
          expect(await until(() => roObject('o1'), (x) => x?.technology === 'Jean')).toMatchObject({ technology: 'Jean' })
          expected = { ...expected, technology: 'Jean' }
        }
        // Paul, offline since before Marie's put: a higher actor, and one
        // more op before his put so its counter is higher too — his branch
        // WINS the `$`.
        let paul = A.clone(before, { actor: 'ee'.repeat(16) })
        paul = A.change(paul, (s) => {
          s.writeBatchIds.push('batch-paul-pre')
          s.writeBatchIds.push('batch-paul')
          s.objects.o1 = { ...O1, name: 'Paul offline' }
        })
        h0.update((d) => A.merge(d, paul))
        expect(wholeEntityConflictIds(collectAutomergeEntityConflicts(h0.doc().objects as Record<string, unknown>))).toEqual(['o1'])
        expect(h0.doc().objects.o1.name, 'anti-void: Paul\'s late branch WINS the JSON winner').toBe('Paul offline')
        expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected')).toBe('projected')
        expect(await until(() => roObject('o1'), (x) => JSON.stringify(x) === JSON.stringify(expected))).toEqual(expected)
        await settle(500)
        expect(await roObject('o1'), 'both edits served').toEqual(expected)
        expect(h1.doc().objects.o1).toEqual(expected)
      } finally {
        await finish(run, restoreLogs)
      }
    }, 60_000)
  }

  // QA lens, round 2 (R18): ONE forward carries both a late put that loses
  // the `$` and a late field write into the winning branch's map — the winner
  // moved, so o1 is planned with a base; the union must still carry the
  // losing branch.
  it('(a) one forward carrying the losing put AND a field write into the winning map forwards all three edits', async () => {
    const restoreLogs = quietLogs()
    const run = await begin(3)
    try {
      const h0 = run.ws.head
      const paul = A.clone(h0.doc() as A.Doc<ObjHead>, { actor: PAUL })
      const marie = tab(h0.doc() as A.Doc<ObjHead>, MARIE)
      marie.firstPut({ ...O1, description: 'D-marie' }, 'batch-marie')
      marie.deliver(h0)
      expect(await until(() => roObject('o1'), (x) => x?.description === 'D-marie')).toEqual({ ...O1, description: 'D-marie' })
      const h1 = await rotate(run.ws, run.threshold)
      const pierre = A.change(A.clone(h0.doc() as A.Doc<ObjHead>, { actor: '77'.repeat(16) }), (doc) => {
        doc.objects.o1.technology = 'Pierre'
        doc.writeBatchIds.push('batch-pierre')
      })
      const paulPut = A.change(paul, (s) => {
        s.writeBatchIds.push('batch-paul')
        s.objects.o1 = { ...O1, name: 'Paul offline' }
      })
      h0.update((d) => A.merge(A.merge(d, paulPut), pierre))
      expect(h0.doc().objects.o1, 'anti-void: Marie\'s branch, with Pierre\'s field, is the winner')
        .toEqual({ ...O1, description: 'D-marie', technology: 'Pierre' })
      const all = { ...O1, name: 'Paul offline', description: 'D-marie', technology: 'Pierre' }
      expect(await until(() => roObject('o1'), (x) => JSON.stringify(x) === JSON.stringify(all))).toEqual(all)
      expect(h1.doc().objects.o1).toEqual(all)
      expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected')).toBe('projected')
    } finally {
      await finish(run, restoreLogs)
    }
  }, 60_000)

  // QA lens, round 2 (R1/C5/S3): a TOMBSTONED entity whose late put lost the
  // `$` is not resurrected by the union (entity deletion is ModelMeta's).
  it('(a) a losing late put of a tombstoned entity is not resurrected into the current head', async () => {
    const restoreLogs = quietLogs()
    const run = await begin(3)
    try {
      const h0 = run.ws.head
      const paul = tab(h0.doc() as A.Doc<ObjHead>, PAUL)
      const marie = tab(h0.doc() as A.Doc<ObjHead>, MARIE)
      marie.firstPut({ ...O1, description: 'D-marie' }, 'batch-marie')
      marie.deliver(h0)
      expect(await until(() => roObject('o1'), (x) => x?.description === 'D-marie')).toBeTruthy()
      const h1 = await rotate(run.ws, run.threshold)
      run.ws.meta.change((doc) => { (doc as unknown as { deletedObjectIds: string[] }).deletedObjectIds = ['o1'] })
      expect(await until(() => roObject('o1'), (x) => x === undefined), 'the deletion published').toBeUndefined()
      paul.firstPut({ ...O1, name: 'Paul offline' }, 'batch-paul')
      paul.deliver(h0)
      expect(wholeEntityConflictIds(collectAutomergeEntityConflicts(h0.doc().objects as Record<string, unknown>))).toEqual(['o1'])
      expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected')).toBe('projected')
      await settle(500)
      expect(h1.doc().objects.o1, 'not resurrected into the current head').toBeUndefined()
      expect(await roObject('o1')).toBeUndefined()
    } finally {
      await finish(run, restoreLogs)
    }
  }, 60_000)

  // Correctness lens, round 2 (U2, executed): with the fold on, hA and h0 are
  // folded into the SAME product. Placing h0 at the product and reading only
  // the listed segments before it skipped hA, took the base shard as base,
  // and Paul's stale description undid Jean's revert. The heads folded before
  // h0 are now its nearest older segments (read at their H_r). Control: the
  // same scenario with the fold off (hA listed).
  for (const fold of [false, true]) {
    it(`(b) a revert in the current head survives a late first put into h0${fold ? ', FOLDED with an older head that held the entity' : ' (control: fold off)'}`, async () => {
      process.env.AM_ORDINARY_FOLD_ARRIVAL_POLL_MS = '200'
      const restoreLogs = quietLogs()
      const repo = storageRepo()
      const ws = await workspace(repo)
      const threshold = A.stats(ws.head.doc() as A.Doc<unknown>).numChanges + 3
      const run: Run = {
        ws, threshold, repos: [repo],
        stop: await start(ws, fold ? { ...on(threshold), chainFold: { minChain: 2, budget: 8, retainMs: 86_400_000 } } : on(threshold)),
      }
      try {
        expect(await until(() => roObject('o1'), (x) => x?.name === 'Before')).toEqual(O1)
        const hA = ws.head
        const marie = tab(hA.doc() as A.Doc<ObjHead>, MARIE)
        marie.firstPut({ ...O1, description: 'D-marie' }, 'batch-marie')
        marie.deliver(hA)
        expect(await until(() => roObject('o1'), (x) => x?.description === 'D-marie')).toEqual({ ...O1, description: 'D-marie' })
        const h0 = await rotate(ws, threshold, hA)
        const paul = tab(h0.doc() as A.Doc<ObjHead>, PAUL)
        const h1 = await rotate(ws, threshold, h0)
        if (fold) {
          expect(await until(() => ws.meta.doc().objectShardUrls.includes(h0.url), (listed) => !listed, 60_000),
            'premise: h0 folded and unlisted').toBe(false)
          const rowA = await readOrdinaryHeadRetirement(db.pool, WS, 'object', String(hA.documentId))
          const row0 = await readOrdinaryHeadRetirement(db.pool, WS, 'object', String(h0.documentId))
          expect(row0?.status).toBe('folded')
          expect(rowA?.foldedInto, 'premise: hA and h0 folded into the same product').toBe(row0?.foldedInto)
        } else {
          expect(ws.meta.doc().objectShardUrls).toContain(hA.url)
        }
        const current = await repo.find<ObjHead>(currentHead(ws) as never)
        expect(current.url).toBe(h1.url)
        // Jean, online, reverts the description: a whole put into h1.
        const jean = tab(current.doc() as A.Doc<ObjHead>, '55'.repeat(16))
        jean.firstPut({ ...O1, description: 'D0' }, 'batch-jean')
        jean.deliver(current)
        expect(await until(() => roObject('o1'), (x) => x?.description === 'D0')).toEqual(O1)
        // Paul, offline holding h0 (which never held o1), saw D-marie.
        paul.firstPut({ ...O1, name: 'Paul offline', description: 'D-marie' }, 'batch-paul')
        const h0Live = await repo.find<ObjHead>(h0.url as never)
        paul.deliver(h0Live)
        await repo.flush([h0Live.documentId])
        expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected', 30_000)).toBe('projected')
        expect(await until(() => roObject('o1'), (x) => x?.name === 'Paul offline', 15_000), 'Paul\'s rename, Jean\'s revert kept')
          .toEqual({ ...O1, name: 'Paul offline' })
        await settle(300)
        expect(await roObject('o1')).toEqual({ ...O1, name: 'Paul offline' })
      } finally {
        await finish(run, restoreLogs)
        delete process.env.AM_ORDINARY_FOLD_ARRIVAL_POLL_MS
      }
    }, 120_000)
  }

  // Review round 3 (executed): o2 created in h0, h0 rotated (H_r holds o2),
  // o2 deleted from every overlay segment (as `deleteObjectFromOverlaySegments`
  // does; the tombstone lifted by an undo), h1 rotated, then Paul — offline
  // holding h1 without o2 — re-creates o2 in h1. Nothing serves o2: a
  // creation, renamed or identical to what h0 held at its H_r (the chain
  // base). Both were dropped with batch-paul acknowledged.
  for (const name of ['Restored', 'Created']) {
    it(`(b) a late re-create of a deleted entity (${name === 'Created' ? 'identical to the chain base' : 'renamed'}) reaches the current head`, async () => {
      const restoreLogs = quietLogs()
      const run = await begin(2)
      try {
        const h0 = run.ws.head
        const c = tab(h0.doc() as A.Doc<ObjHead>, MARIE)
        c.firstPut({ id: 'o2', name: 'Created', description: 'D2', type: 'system' }, 'batch-create')
        c.deliver(h0)
        expect(await until(() => roObject('o2'), (x) => x?.name === 'Created')).toMatchObject({ name: 'Created' })
        const h1 = await rotate(run.ws, run.threshold)
        h0.change((d) => { delete d.objects.o2 })
        const paul = tab(h1.doc() as A.Doc<ObjHead>, PAUL)
        const h1Threshold = A.stats(h1.doc() as A.Doc<unknown>).numChanges + 2
        const h2 = await rotate(run.ws, Math.max(run.threshold, h1Threshold), h1)
        paul.firstPut({ id: 'o2', name, description: 'D2', type: 'system' }, 'batch-paul')
        paul.deliver(h1)
        expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected')).toBe('projected')
        await until(
          () => readOrdinaryHeadRetirement(db.pool, WS, 'object', String(h1.documentId)),
          (r) => Boolean(r?.forwardedHeads),
        )
        const restored = { id: 'o2', name, description: 'D2', type: 'system' }
        expect(await until(() => h2.doc().objects.o2, (x) => x !== undefined), 'the late re-create carried into the current head')
          .toEqual(restored)
        expect(await until(() => roObject('o2'), (x) => x?.name === name)).toEqual(restored)
      } finally {
        await finish(run, restoreLogs)
      }
    }, 90_000)
  }

  // Review round 4 (executed): o1 lives in the BASE SHARD; Marie edits it in
  // h0 (D-marie), h0 rotates, o1 is deleted (every overlay key removed; the
  // base shard keeps it — the deletion is a tombstone, since lifted by an
  // undo), h1 rotates, and Paul, offline holding h1, re-creates o1 as he
  // last saw it (Marie's edit), renamed or not. The chain base is h0 at its
  // H_r (D-marie) while the base shard still serves Owner decision: merged against the
  // chain base, Marie's description was reverted. A deletion seen in the
  // chain makes the re-create override what is served.
  for (const name of ['Restored', 'Before']) {
    it(`(b) a late re-create of a deleted base-shard entity keeps the older head's edit (${name === 'Before' ? 'unrenamed' : 'renamed'})`, async () => {
      const restoreLogs = quietLogs()
      const run = await begin(2)
      try {
        const h0 = run.ws.head
        const marieV = { ...O1, description: 'D-marie' }
        const marie = tab(h0.doc() as A.Doc<ObjHead>, MARIE)
        marie.firstPut(marieV, 'batch-marie')
        marie.deliver(h0)
        expect(await until(() => roObject('o1'), (x) => x?.description === 'D-marie')).toEqual(marieV)
        const h1 = await rotate(run.ws, run.threshold)
        h0.change((d) => { delete d.objects.o1 })
        const paul = tab(h1.doc() as A.Doc<ObjHead>, PAUL)
        const h1Threshold = A.stats(h1.doc() as A.Doc<unknown>).numChanges + 2
        const h2 = await rotate(run.ws, Math.max(run.threshold, h1Threshold), h1)
        const restored = { ...marieV, name }
        paul.firstPut(restored, 'batch-paul')
        paul.deliver(h1)
        expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected')).toBe('projected')
        expect(await until(() => h2.doc().objects.o1, (x) => x !== undefined), 'the re-create in the current head').toEqual(restored)
        expect(await until(() => roObject('o1'), (x) => JSON.stringify(x) === JSON.stringify(restored))).toEqual(restored)
      } finally {
        await finish(run, restoreLogs)
      }
    }, 90_000)
  }

  // The same re-create when the CURRENT head already holds the entity (Jean
  // undid the deletion online and set a field since): the override never
  // applies to the current head's own entity — Jean's field survives.
  it('(b) a late re-create after a deletion does not override the current head\'s own entity', async () => {
    const restoreLogs = quietLogs()
    const run = await begin(2)
    try {
      const h0 = run.ws.head
      const marieV = { ...O1, description: 'D-marie' }
      const marie = tab(h0.doc() as A.Doc<ObjHead>, MARIE)
      marie.firstPut(marieV, 'batch-marie')
      marie.deliver(h0)
      expect(await until(() => roObject('o1'), (x) => x?.description === 'D-marie')).toEqual(marieV)
      const h1 = await rotate(run.ws, run.threshold)
      h0.change((d) => { delete d.objects.o1 })
      const paul = tab(h1.doc() as A.Doc<ObjHead>, PAUL)
      const h1Threshold = A.stats(h1.doc() as A.Doc<unknown>).numChanges + 2
      const h2 = await rotate(run.ws, Math.max(run.threshold, h1Threshold), h1)
      const jean = tab(h2.doc() as A.Doc<ObjHead>, '55'.repeat(16))
      jean.firstPut({ ...marieV, technology: 'Jean' }, 'batch-jean')
      jean.deliver(h2)
      expect(await until(() => roObject('o1'), (x) => x?.technology === 'Jean')).toMatchObject({ technology: 'Jean' })
      paul.firstPut({ ...marieV, name: 'Restored' }, 'batch-paul')
      paul.deliver(h1)
      const both = { ...marieV, name: 'Restored', technology: 'Jean' }
      expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected')).toBe('projected')
      expect(await until(() => roObject('o1'), (x) => JSON.stringify(x) === JSON.stringify(both))).toEqual(both)
      expect(h2.doc().objects.o1).toEqual(both)
    } finally {
      await finish(run, restoreLogs)
    }
  }, 90_000)

  // Review round 5 (executed): after the deletion, an ONLINE undo re-created
  // o1 with a new field into h2, and h2 rotated (h3 current, without o1).
  // The deletion is real, but a segment AFTER the lender holds the entity
  // live — written after the deletion — so the late re-create must not
  // override it: Paul's rename and the online field both survive.
  it('(b) a late re-create does not override a newer re-create a later retired head holds', async () => {
    const restoreLogs = quietLogs()
    const run = await begin(2)
    try {
      const h0 = run.ws.head
      const marieV = { ...O1, description: 'D-marie' }
      const marie = tab(h0.doc() as A.Doc<ObjHead>, MARIE)
      marie.firstPut(marieV, 'batch-marie')
      marie.deliver(h0)
      expect(await until(() => roObject('o1'), (x) => x?.description === 'D-marie')).toEqual(marieV)
      const h1 = await rotate(run.ws, run.threshold)
      const paul = tab(h1.doc() as A.Doc<ObjHead>, PAUL)
      h0.change((d) => { delete d.objects.o1 })
      const h2 = await rotate(run.ws, Math.max(run.threshold, A.stats(h1.doc() as A.Doc<unknown>).numChanges + 2), h1)
      const online = tab(h2.doc() as A.Doc<ObjHead>, 'aa'.repeat(16))
      online.firstPut({ ...marieV, technology: 'Online' }, 'batch-online')
      online.deliver(h2)
      expect(await until(() => roObject('o1'), (x) => x?.technology === 'Online')).toEqual({ ...marieV, technology: 'Online' })
      const h3 = await rotate(run.ws, Math.max(run.threshold, A.stats(h2.doc() as A.Doc<unknown>).numChanges + 2), h2)
      expect(h3.doc().objects.o1, 'premise: the current head does not hold o1').toBeUndefined()
      paul.firstPut({ ...marieV, name: 'Paul' }, 'batch-paul')
      paul.deliver(h1)
      const expected = { ...marieV, name: 'Paul', technology: 'Online' }
      expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected')).toBe('projected')
      expect(await until(() => roObject('o1'), (x) => JSON.stringify(x) === JSON.stringify(expected))).toEqual(expected)
      await settle(300)
      expect(h3.doc().objects.o1).toEqual(expected)
      expect(await roObject('o1')).toEqual(expected)
    } finally {
      await finish(run, restoreLogs)
    }
  }, 120_000)

  // Control for the deletion signal: the older head that lends the base
  // STILL holds the entity (no deletion), and a LATER retired head holds a
  // newer edit (Jean's). The late put merges against the lent base, so Jean's
  // field survives; treating every lent base as a deletion would let Paul's
  // re-put override it.
  it('(b) without a deletion, a late first put keeps a later retired head\'s newer field', async () => {
    const restoreLogs = quietLogs()
    const run = await begin(2)
    try {
      const hA = run.ws.head
      const marieV = { ...O1, description: 'D-marie' }
      const marie = tab(hA.doc() as A.Doc<ObjHead>, MARIE)
      marie.firstPut(marieV, 'batch-marie')
      marie.deliver(hA)
      expect(await until(() => roObject('o1'), (x) => x?.description === 'D-marie')).toEqual(marieV)
      const h0 = await rotate(run.ws, run.threshold, hA)
      const paul = tab(h0.doc() as A.Doc<ObjHead>, PAUL)
      const h0Threshold = A.stats(h0.doc() as A.Doc<unknown>).numChanges + 2
      const h1 = await rotate(run.ws, Math.max(run.threshold, h0Threshold), h0)
      const jean = tab(h1.doc() as A.Doc<ObjHead>, '55'.repeat(16))
      jean.firstPut({ ...marieV, technology: 'Jean' }, 'batch-jean')
      jean.deliver(h1)
      expect(await until(() => roObject('o1'), (x) => x?.technology === 'Jean')).toMatchObject({ technology: 'Jean' })
      const h1Threshold = A.stats(h1.doc() as A.Doc<unknown>).numChanges + 2
      const h2 = await rotate(run.ws, Math.max(run.threshold, h1Threshold), h1)
      expect(h2.doc().objects.o1, 'premise: the current head does not hold o1').toBeUndefined()
      paul.firstPut({ ...marieV, name: 'Paul offline' }, 'batch-paul')
      paul.deliver(h0)
      const both = { ...marieV, name: 'Paul offline', technology: 'Jean' }
      expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected')).toBe('projected')
      expect(await until(() => roObject('o1'), (x) => JSON.stringify(x) === JSON.stringify(both))).toEqual(both)
      expect(h2.doc().objects.o1).toEqual(both)
    } finally {
      await finish(run, restoreLogs)
    }
  }, 90_000)

  // A late first put IDENTICAL to what is served (o1 only in the base shard)
  // carries nothing: the batch is acknowledged and the current head is not
  // written — the apply skips a creation already served as is (round 3).
  it('(b) a late first put identical to what is served writes nothing into the current head, and is acknowledged', async () => {
    const restoreLogs = quietLogs()
    const run = await begin(2)
    try {
      const h0 = run.ws.head
      const paul = tab(h0.doc() as A.Doc<ObjHead>, PAUL)
      const h1 = await rotate(run.ws, run.threshold)
      const headsBefore = A.getHeads(h1.doc() as A.Doc<unknown>)
      paul.firstPut({ ...O1 }, 'batch-paul')
      paul.deliver(h0)
      expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected')).toBe('projected')
      expect(await until(
        () => readOrdinaryHeadRetirement(db.pool, WS, 'object', String(h0.documentId)),
        (r) => Boolean(r?.forwardedHeads),
      ), 'the forward committed').toBeTruthy()
      await settle(300)
      expect(h1.doc().objects.o1, 'nothing created in the current head').toBeUndefined()
      expect((h1.doc().forwardedBatchIds ?? []), 'the batch id carried').toContain('batch-paul')
      expect(A.getHeads(h1.doc() as A.Doc<unknown>), 'only the batch id was written').not.toEqual(headsBefore)
      expect(await roObject('o1')).toEqual(O1)
    } finally {
      await finish(run, restoreLogs)
    }
  }, 60_000)

  // Durability lens, round 1: with the chain FOLD on, h0 is
  // folded — unlisted from ModelMeta, its row `folded`, still forwarded. With
  // no place in the chain its late first put of o1 merged against `{}` and the
  // later head's whole entity won `name`, the batch acknowledged. Its place is
  // now its fold product's: the base shard before it lends the base.
  it('(b) a late first put into a FOLDED (unlisted) head merges against what the chain served before its fold product', async () => {
    process.env.AM_ORDINARY_FOLD_ARRIVAL_POLL_MS = '200'
    const restoreLogs = quietLogs()
    const repo = storageRepo()
    const ws = await workspace(repo)
    const threshold = A.stats(ws.head.doc() as A.Doc<unknown>).numChanges + 2
    const run: Run = {
      ws, threshold, repos: [repo],
      stop: await start(ws, { ...on(threshold), chainFold: { minChain: 2, budget: 8, retainMs: 86_400_000 } }),
    }
    try {
      expect(await until(() => roObject('o1'), (x) => x?.name === 'Before')).toEqual(O1)
      const h0 = ws.head
      const paul = tab(h0.doc() as A.Doc<ObjHead>, PAUL)
      const h1 = await rotate(ws, threshold, h0)
      await rotate(ws, threshold, h1)
      expect(await until(() => ws.meta.doc().objectShardUrls.includes(h0.url), (listed) => !listed, 60_000),
        'premise: h0 folded and unlisted').toBe(false)
      const row = await readOrdinaryHeadRetirement(db.pool, WS, 'object', String(h0.documentId))
      expect(row?.status, 'premise: h0 folded').toBe('folded')
      expect(ws.meta.doc().objectShardUrls.map((url) => url.replace(/^automerge:/, '')), 'premise: its fold product is listed')
        .toContain(row?.foldedInto)
      const current = await repo.find<ObjHead>(currentHead(ws) as never)
      const marie = tab(current.doc() as A.Doc<ObjHead>, MARIE)
      marie.firstPut({ ...O1, technology: 'Marie' }, 'batch-marie')
      marie.deliver(current)
      expect(await until(() => roObject('o1'), (x) => x?.technology === 'Marie')).toEqual({ ...O1, technology: 'Marie' })

      paul.firstPut({ ...O1, name: 'Paul offline' }, 'batch-paul')
      const h0Live = await repo.find<ObjHead>(h0.url as never)
      paul.deliver(h0Live)
      await repo.flush([h0Live.documentId])
      const both = { ...O1, name: 'Paul offline', technology: 'Marie' }
      expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected', 30_000)).toBe('projected')
      expect(await until(() => roObject('o1'), (x) => x?.name === 'Paul offline', 15_000)).toEqual(both)
      await settle(300)
      expect(current.doc().objects.o1).toEqual(both)
    } finally {
      await finish(run, restoreLogs)
      delete process.env.AM_ORDINARY_FOLD_ARRIVAL_POLL_MS
    }
  }, 120_000)

  // Durability lens, round 1 (R3, executed): the forward wrote and flushed the
  // REFINED union into h1, then its `forwarded_heads` commit failed (a trigger
  // raises); the process dies. A fresh process replays from the old forwarding
  // point: nothing written twice, the batch id pushed once, cold = warm.
  it('(a) a crash between the refined write and the forwarded_heads commit is replayed idempotently by a fresh process', async () => {
    const restoreLogs = quietLogs()
    await db.pool.query('DROP SEQUENCE IF EXISTS g416n_fault_seq; CREATE SEQUENCE g416n_fault_seq')
    await db.pool.query(`CREATE OR REPLACE FUNCTION g416n_fail_forward() RETURNS trigger AS $f$
      BEGIN
        IF NEW.forwarded_heads IS DISTINCT FROM OLD.forwarded_heads THEN
          PERFORM nextval('g416n_fault_seq');
          RAISE EXCEPTION 'g416n: injected forwarded_heads commit failure';
        END IF;
        RETURN NEW;
      END $f$ LANGUAGE plpgsql`)
    await db.pool.query(`CREATE TRIGGER g416n_fail_forward BEFORE UPDATE ON read_model_ordinary_head_retirements
      FOR EACH ROW EXECUTE FUNCTION g416n_fail_forward()`)
    let triggerOn = true
    const run = await begin(3)
    try {
      const { h0, h1 } = await losingBranch(run)
      const union = { ...O1, name: 'Paul offline', description: 'D-marie' }
      const failures = await until(async () => Number((await db.pool.query<{ last_value: string; is_called: boolean }>(
        'SELECT last_value, is_called FROM g416n_fault_seq')).rows.map((r) => r.is_called ? r.last_value : '0')[0]), (n) => n >= 1, 15_000)
      expect(failures, 'anti-void: the commit failed').toBeGreaterThanOrEqual(1)
      expect(h1.doc().objects.o1, 'the refined union written into h1 before the commit').toEqual(union)
      expect((await readOrdinaryHeadRetirement(db.pool, WS, 'object', String(h0.documentId)))?.forwardedHeads ?? null).toBeNull()
      run.stop()
      await db.pool.query('DROP TRIGGER g416n_fail_forward ON read_model_ordinary_head_retirements')
      triggerOn = false
      const repo2 = storageRepo()
      run.repos.push(repo2)
      await db.pool.query('TRUNCATE ro_objects')
      run.stop = await start({ ...run.ws, repo: repo2 }, on(run.threshold))
      expect(await until(
        () => readOrdinaryHeadRetirement(db.pool, WS, 'object', String(h0.documentId)),
        (r) => Boolean(r?.forwardedHeads), 20_000,
      ), 'the replay committed').toBeTruthy()
      expect(await until(() => roObject('o1'), (x) => x?.name === 'Paul offline', 10_000)).toEqual(union)
      await settle(500)
      const h1Again = await repo2.find<ObjHead>(h1.url as never)
      expect(h1Again.doc().objects.o1, 'h1 as stored').toEqual(union)
      expect((h1Again.doc().forwardedBatchIds ?? []).filter((id) => id === 'batch-paul'), 'batch id pushed once').toHaveLength(1)
      expect(await batchStatus('batch-paul')).toBe('projected')
      const roWarm = await roObjectRows()
      await repo2.flush()
      run.stop()
      const repo3 = storageRepo()
      run.repos.push(repo3)
      await db.pool.query('TRUNCATE ro_objects')
      run.stop = await start({ ...run.ws, repo: repo3 }, on(run.threshold))
      expect(await until(roObjectRows, (rows) => JSON.stringify(rows) === JSON.stringify(roWarm))).toEqual(roWarm)
    } finally {
      if (triggerOn) await db.pool.query('DROP TRIGGER IF EXISTS g416n_fail_forward ON read_model_ordinary_head_retirements')
      await finish(run, restoreLogs)
    }
  }, 90_000)

  // The chain base of (b) from an OLDER retired head is its value at ITS H_r,
  // not what another late writer's edit has made of it since (the rotated-workspace promotion
  // correctness lens round 3, QMOVE, on this plane): two real rotations,
  // hA → h0 → h1. Q, offline holding hA, changes the description; it is
  // forwarded into h1. Paul, offline holding h0 (which never held o1), then
  // renames with the view from before Q. Read live, hA would lend Q's value
  // as Paul's base and his put would revert Q's description.
  //
  // `parked`: hA is PARKED when Paul's put is refined (fold off, residency
  // leases), so its snapshot — refreshed by the arrival poll that forwarded
  // Q's write — holds Q's value; the refinement loads its document to read it
  // at H_r, and the lease that load took is given back by the poll.
  for (const parked of [false, true]) {
    it(`(b) an older retired head${parked ? ', PARKED,' : ''} lends its value at its own H_r, not a later writer's edit forwarded since`, async () => {
      if (parked) {
        process.env.AM_ORDINARY_FOLD_ARRIVAL_POLL_MS = '200'
        process.env.AM_ORDINARY_RETIRED_HEAD_PARK_MS = '300'
      }
      const restoreLogs = quietLogs()
      let residency: AutomergeResidencyLeases | undefined
      const run = await begin(3, parked ? (repo) => (residency = new AutomergeResidencyLeases(repo)) : undefined)
      const repo = run.ws.repo
      const resident = (id: string) => Object.prototype.hasOwnProperty.call(cachedHandles(repo), id)
      /** The server's handle now: a parked head's old one is evicted. */
      const live = (url: string) => repo.find<ObjHead>(url as never)
      try {
        const hA = run.ws.head
        const hAId = String(hA.documentId)
        const marie = tab(hA.doc() as A.Doc<ObjHead>, MARIE)
        marie.firstPut({ ...O1, description: 'D-marie' }, 'batch-marie')
        marie.deliver(hA)
        expect(await until(() => roObject('o1'), (x) => x?.description === 'D-marie')).toEqual({ ...O1, description: 'D-marie' })
        let q = A.clone(hA.doc() as A.Doc<ObjHead>, { actor: '99'.repeat(16) })
        const h0 = await rotate(run.ws, run.threshold, hA)
        const paul = tab(h0.doc() as A.Doc<ObjHead>, PAUL)
        const h1 = await rotate(run.ws, run.threshold, h0)
        if (parked) {
          expect(await until(async () => { await residency!.drain(); return !resident(hAId) }, (v) => v, 30_000),
            'premise: hA parked and evicted').toBe(true)
        }

        q = A.change(q, (doc) => {
          doc.objects.o1.description = 'D-q'
          doc.writeBatchIds.push('batch-q')
        });
        const hALive = await live(hA.url)
        hALive.update((doc) => A.merge(doc, q))
        // A parked head's late write is found in STORAGE by the arrival poll.
        await repo.flush([hALive.documentId])
        expect(await until(() => roObject('o1'), (x) => x?.description === 'D-q', 15_000), 'control: Q\'s late edit forwarded')
          .toEqual({ ...O1, description: 'D-q' })
        if (parked) {
          expect(await until(async () => { await residency!.drain(); return !resident(hAId) }, (v) => v, 30_000),
            'premise: hA parked and evicted again before Paul\'s put is refined').toBe(true)
        }

        paul.firstPut({ ...O1, name: 'Paul offline', description: 'D-marie' }, 'batch-paul')
        const h0Live = await live(h0.url)
        paul.deliver(h0Live)
        await repo.flush([h0Live.documentId])
        const both = { ...O1, name: 'Paul offline', description: 'D-q' }
        expect(await until(() => roObject('o1'), (x) => x?.name === 'Paul offline', 15_000)).toEqual(both)
        expect(await until(() => batchStatus('batch-paul'), (s) => s === 'projected')).toBe('projected')
        await settle(300)
        expect(h1.doc().objects.o1).toEqual(both)
        expect(await roObject('o1')).toEqual(both)
        if (parked) {
          // The refinement's load of hA is not kept: the arrival poll gives
          // the lease back, and the head is evicted again.
          expect(await until(async () => { await residency!.drain(); return !residency!.isLeased(hAId) && !resident(hAId) }, (v) => v, 30_000),
            'hA released after the refinement read it').toBe(true)
        }
      } finally {
        await finish(run, restoreLogs)
        delete process.env.AM_ORDINARY_FOLD_ARRIVAL_POLL_MS
        delete process.env.AM_ORDINARY_RETIRED_HEAD_PARK_MS
      }
    }, 120_000)
  }
})
