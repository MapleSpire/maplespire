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

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'
import pg from 'pg'
import { createEmptyRoot } from '../automergeServer.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { openBootstrapScope } from '../bootstrapScope.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { promoteSummaryWorkspace } from '../maintenance/promoteSummaryWorkspace.js'
import { readMetaUrl, readMetaUrls } from '../modelMetaUrls.js'
import { coverWorkspace } from '../rbac/claimCoverage.js'
import { setWorkspaceDocumentsRegistrationForTest } from '../rbac/docScope.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { compactOverlay, readProjectionAcknowledgement } from './compaction.js'
import { ordinaryHeadLateWritesPending, readOrdinaryHeadRetirement } from './ordinaryHeadForwarding.js'
import { ORDINARY_HEAD_ROTATION_OFF, type OrdinaryHeadRotationConfig } from './ordinaryHeadRotation.js'
import { collectAutomergeEntityConflicts, wholeEntityConflictIds } from './overlayHistoryProtocol.js'
import { overlayBatchStatuses } from './overlayHistoryStore.js'
import type { WorkspaceKey } from './projector.js'
import { startReadModelProjector } from './projectorService.js'
import { ensureReadModelSchema } from './schema.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { runWorkspaceCompaction, type WorkspaceCompactionDeps } from './workspaceCompaction.js'

/**
 * The per-batch acknowledgement answers `projected` while the value is
 * not in the lists. Four paths,
 * REPRODUCED here, nothing
 * corrected.
 *
 * Real pieces: the PostgreSQL storage adapter and schema, `createEmptyRoot`,
 * `startReadModelProjector`, the projector's own rotation,
 * `runWorkspaceCompaction`, `promoteSummaryWorkspace`, `StaticDeltaProjector`.
 * By hand: the browser (a clone edited, then merged), the fleet (one
 * projector, started and stopped), and the static queue's order.
 *
 * HOW TO READ IT. Each scene runs once, in a `beforeAll`, and only RECORDS
 * what is served and acknowledged at each step. A scene that breaks therefore
 * fails its `describe`; it can never satisfy an `it.fails`. The plain `it`s are
 * the witnesses. The `it.fails` hold THE CLAIM alone — a batch answered
 * `projected` has its value in the list — over recorded facts: when the
 * defect is corrected they turn red and become `it`. Only the state after each
 * pass is read: a false answer lasting less than a pass would not be seen.
 *
 * Isolated schema, TEST_DATABASE_URL; skips without a database.
 */
const CONNECTION = process.env.TEST_DATABASE_URL
const GRACE = 'OVERLAY_CLEAR_REMATERIALIZE_GRACE_MS'

type Entity = { id: string; type: string; name: string; description?: string }
type Head = { objects: Record<string, Entity>; writeBatchIds?: string[] }
type Json = Record<string, unknown>
/** What a client can see at one moment: the answer of the batch-status route
 * and the row the lists read. */
interface Seen { status: string | undefined; row: Partial<Entity> | undefined }

let db: IsolatedSchemaDb
let storage: PostgresStorageAdapter
let restoreRegistration: () => void = () => {}

const settle = (ms = 500) => new Promise((resolve) => setTimeout(resolve, ms))
/** Waits until `ok`, and THROWS otherwise: a scene never records a timeout. */
async function until<T>(what: string, read: () => Promise<T> | T, ok: (value: T) => boolean, ms = 20_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = await read()
    if (ok(value)) return value
    if (Date.now() - start > ms) throw new Error(`scene: ${what} — last seen ${JSON.stringify(value)}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
const idOf = (url: string) => url.replace(/^automerge:/, '')

/** `projected` and `forwarded` both tell the client « done ». */
const saysDone = (seen: Seen) => seen.status === 'projected' || seen.status === 'forwarded'
/** THE CLAIM's negation: answered « done », and the list does not show it. */
const falseAck = (seen: Seen, expected: Partial<Entity>) =>
  saysDone(seen) && !Object.entries(expected).every(([field, value]) => (seen.row as Json | undefined)?.[field] === value)

/** Which projector instance and which Repo served at one moment. */
interface Life { instance: string | null; repo: Repo }
/** The proof that a restart and a rebuild really ran: without it, a scene
 * whose two steps do nothing records the same values. */
const expectRealRestartAndRebuild = (lives: Life[] | undefined, leftInTables: number | undefined) => {
  const [live, restarted, rebuilt] = lives!
  expect(new Set([live!.instance, restarted!.instance, rebuilt!.instance, null]).size, 'three projector instances').toBe(4)
  expect(restarted!.repo === live!.repo, 'a restart keeps the process').toBe(true)
  expect(rebuilt!.repo === live!.repo, 'a rebuild is a new process').toBe(false)
  expect(leftInTables, 'the ro_* tables were empty before the rebuild').toBe(0)
}

const rotating = (key: WorkspaceKey): OrdinaryHeadRotationConfig => ({
  mode: 'on', allowlist: new Set([`${key.landscapeId}/${key.versionId}`]), maxActors: 1_000_000, maxChanges: 6,
})

/** Scenes not closed yet: one that throws early is closed by the suite. */
const opened = new Set<Scene>()

/** One workspace: its Repo, its projector, its current head. */
class Scene {
  repo!: Repo
  rootUrl!: string
  meta!: DocHandle<Json>
  private stopProjector: (() => void) | null = null
  private instance: string | null = null

  readonly key: WorkspaceKey
  private readonly rotation: OrdinaryHeadRotationConfig
  constructor(name: string, rotates = false) {
    this.key = { landscapeId: `L-rc45-${name}`, versionId: 'V1' }
    this.rotation = rotates ? rotating(this.key) : ORDINARY_HEAD_ROTATION_OFF
  }

  private newRepo() { return new Repo({ storage, network: [], saveDebounceRate: 0 }) }

  async open(): Promise<this> {
    opened.add(this)
    this.repo = this.newRepo()
    const { rootUrl, documentIds } = await createEmptyRoot(this.repo,
      openBootstrapScope({ landscapeId: 'L-test', versionId: 'V-test' }, { kind: 'unfenced', reason: 'no-forker' }),
      { starterDiagram: true })
    this.rootUrl = rootUrl
    await db.pool.query('INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)',
      [this.key.landscapeId, this.key.versionId, rootUrl])
    await register(this.key, documentIds)
    await this.findMeta()
    await this.start()
    return this
  }

  life(): Life { return { instance: this.instance, repo: this.repo } }

  private async findMeta() {
    const root = await this.repo.find<{ modelMetaUrl: string }>(this.rootUrl as AutomergeUrl)
    this.meta = await this.repo.find<Json>(root.doc()!.modelMetaUrl as AutomergeUrl)
  }

  headUrl(): string { return readMetaUrl(this.meta.doc(), 'editsObjectShardUrl')! }
  head(url = this.headUrl()) { return this.repo.find<Head>(url as AutomergeUrl) }

  async start() {
    this.stopProjector = await startReadModelProjector(
      this.repo, this.rootUrl, db.pool, this.key, undefined, 0, undefined,
      undefined, undefined, (id) => { this.instance = id }, this.rotation,
    )
  }
  async stop() {
    this.stopProjector?.()
    this.stopProjector = null
    await settle()
    await this.repo.flush()
  }
  /** The projector starts again in the same process: a cold build. */
  async restart() { await this.stop(); await this.start(); await this.acknowledged(); await settle() }
  /** A new process, the three `ro_*` tables emptied, documents read back from
   * PostgreSQL, a cold build. The other read-model tables are KEPT: acks,
   * retirement rows, entity bases, and the clear scans case 2's repair needs. */
  async rebuild(): Promise<number> {
    await this.stop()
    await this.repo.shutdown().catch(() => undefined)
    for (const table of ['ro_objects', 'ro_connections', 'ro_groups']) {
      await db.pool.query(`DELETE FROM ${table} WHERE landscape_id = $1 AND version_id = $2`, [this.key.landscapeId, this.key.versionId])
    }
    const left = Number((await db.pool.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM ro_objects WHERE landscape_id = $1) + (SELECT count(*) FROM ro_connections WHERE landscape_id = $1)
            + (SELECT count(*) FROM ro_groups WHERE landscape_id = $1) AS n`, [this.key.landscapeId])).rows[0]!.n)
    this.repo = this.newRepo()
    await this.findMeta()
    await this.start()
    await this.acknowledged()
    await settle()
    return left
  }
  async close() {
    if (!opened.delete(this)) return
    await this.stop().catch(() => undefined)
    await this.repo.shutdown().catch(() => undefined)
  }

  acknowledged() {
    return until('every observed generation projected', () => readProjectionAcknowledgement(db.pool, this.key), (ack) => ack.acknowledged)
  }

  /** The production pass, with its default grace (a day) unless given one. */
  async compact(graceMs?: number) {
    await this.acknowledged()
    // The clear of the pass before moved the retired heads: until their
    // (empty) forward commits, a pass refuses `retired_head_forward_pending`.
    await until('no forward pending', async () => {
      const segments = await Promise.all((readMetaUrls(this.meta.doc(), 'objectShardUrls') ?? []).map(async (url) => ({
        documentId: idOf(url), heads: A.getHeads((await this.head(url)).doc() as A.Doc<unknown>), current: url === this.headUrl(),
      })))
      return ordinaryHeadLateWritesPending(db.pool, this.key, 'object', segments)
    }, (pending) => pending.length === 0)
    const fleet = {
      isResident: () => this.stopProjector !== null,
      ensure: async () => { if (!this.stopProjector) await this.start(); return true },
      release: () => { this.stopProjector?.(); this.stopProjector = null },
      residentProjectorInstanceId: () => this.instance,
    } as unknown as WorkspaceCompactionDeps['fleet']
    const before = process.env[GRACE]
    if (graceMs === undefined) delete process.env[GRACE]
    else process.env[GRACE] = String(graceMs)
    try {
      const { result, reattach } = await runWorkspaceCompaction(this.key, {
        repo: this.repo, rootUrl: this.rootUrl, db: db.pool, fleet,
        connect: () => db.pool.connect(),
        ownership: { owns: () => true }, isShuttingDown: () => false, log: () => {}, warn: () => {},
      } as unknown as WorkspaceCompactionDeps)
      if (result.skippedReason || reattach !== 'reattached') {
        throw new Error(`scene: the compaction did not run (${result.skippedReason ?? reattach})`)
      }
      await this.acknowledged()
      await settle()
      return result
    } finally {
      if (before === undefined) delete process.env[GRACE]
      else process.env[GRACE] = before
    }
  }

  /** A colleague, online: the write a tab makes (its batch id in the same change). */
  async online(batchId: string, edit: (objects: Head['objects']) => void) {
    const head = await this.head()
    head.change(asTab(batchId, edit))
    await until(`${batchId} acknowledged`, () => this.status(batchId), (status) => status === 'projected')
  }

  async status(batchId: string) { return (await overlayBatchStatuses(db.pool, this.key, [batchId]))[0]?.status }
  async row(id: string) {
    return (await db.pool.query<{ data: Partial<Entity> }>(
      'SELECT data FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3',
      [this.key.landscapeId, this.key.versionId, id])).rows[0]?.data
  }
  async see(batchId: string, id: string): Promise<Seen> { return { status: await this.status(batchId), row: await this.row(id) } }
  /** Waits for the batch's answer, then lets every pass under way finish. No
   * answer in 10 s is RECORDED, not thrown: a correction may withhold it, and
   * no answer is no false one, so the `it.fails` turns red. */
  async answered(batchId: string, id: string): Promise<Seen> {
    for (let n = 0; n < 200 && await this.status(batchId) === undefined; n += 1) await settle(50)
    await settle()
    return this.see(batchId, id)
  }
}

const asTab = (batchId: string, edit: (objects: Head['objects']) => void) => (doc: Head) => {
  if (!doc.writeBatchIds) doc.writeBatchIds = []
  doc.writeBatchIds.push(batchId)
  edit(doc.objects)
}

/** A browser that goes offline holding `head` as it is now. */
function browser(head: DocHandle<Head>) {
  let copy = A.clone(head.doc() as A.Doc<Head>)
  return {
    edit(batchId: string, edit: (objects: Head['objects']) => void) { copy = A.change(copy, asTab(batchId, edit)) },
    deliver(to: DocHandle<Head>) { to.update((doc) => A.merge(doc, A.clone(copy))) },
  }
}

const v1 = (id = 'o1'): Entity => ({ id, type: 'system', name: 'v1', description: 'd1' })
/** Did this document, at some change of its HISTORY, show o1 named `name`?
 * Read as views, not as ops: Automerge 3 writes a string letter by letter. */
const inHistory = (doc: Head, name: string) => A.getAllChanges(doc as A.Doc<Head>)
  .some((raw) => A.view(doc as A.Doc<Head>, [A.decodeChange(raw).hash!]).objects?.o1?.name === name)

async function register(key: WorkspaceKey, documentIds: Iterable<string>) {
  for (const documentId of documentIds) {
    await db.pool.query(
      'INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [documentId, key.landscapeId, key.versionId])
  }
}

/** The workspace promoted to summary by the real promotion, then the real
 * static projector over its queue, in a fresh Repo. */
async function promoted(scene: Scene) {
  await scene.acknowledged()
  await scene.repo.flush()
  const meta = scene.meta.doc()
  await register(scene.key, [...(readMetaUrls(meta, 'objectShardUrls') ?? []), ...(readMetaUrls(meta, 'connectionShardUrls') ?? [])].map(idOf))
  await coverWorkspace(db.pool, scene.key, '0')
  await db.pool.query('UPDATE read_model_projection_state SET last_projected_at = now() WHERE landscape_id = $1 AND version_id = $2',
    [scene.key.landscapeId, scene.key.versionId])
  const instance = (await db.pool.query<{ id: string }>(
    'SELECT projector_instance_id AS id FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2',
    [scene.key.landscapeId, scene.key.versionId])).rows[0]!.id
  let now = 1_700_000_000_000
  const report = await promoteSummaryWorkspace({
    db: db.pool, repo: scene.repo, storage, workspace: scene.key, apply: true, residency: null, connectedPeers: () => 0,
    expectedProjectorInstanceId: instance, clock: () => now, sleep: async (ms) => { now += ms },
  })
  if (report.blockers.length || !report.applied) throw new Error(`scene: not promoted ${JSON.stringify(report.blockers)}`)
  await scene.close()

  const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
  const projector = new StaticDeltaProjector(repo, db.pool, 250, 10_000, () => true, undefined, undefined, undefined, undefined, 60_000, 60_000)
  const internal = projector as unknown as {
    reloadDescriptors(): Promise<void>
    project(descriptor: Json, handle: DocHandle<unknown>): Promise<void>
  }
  const metaId = String(scene.meta.documentId)
  const drain = async () => {
    for (let quiet = 0, round = 0; quiet < 2; round += 1) {
      if (round > 30) throw new Error('scene: the static projector did not settle')
      await repo.flush()
      await new Promise((resolve) => setTimeout(resolve, 25))
      await internal.reloadDescriptors()
      const rows = (await db.pool.query<{ document_id: string; kind: string; entity_id: string | null }>(
        `SELECT queue.document_id, document.kind, document.entity_id
           FROM read_model_static_document_queue queue
           JOIN read_model_static_documents document USING (landscape_id, version_id, document_id)
          WHERE queue.landscape_id = $1 AND queue.version_id = $2 AND queue.revision > queue.projected_revision
          ORDER BY document.kind <> 'model-meta', document.kind <> 'object-overlay'`,
        [scene.key.landscapeId, scene.key.versionId])).rows
      if (!rows.length) { quiet += 1; continue }
      quiet = 0
      if (!rows.some((row) => row.kind === 'model-meta')) rows.unshift({ document_id: metaId, kind: 'model-meta', entity_id: null })
      for (const row of rows) {
        await internal.project({ ...scene.key, documentId: row.document_id, kind: row.kind, entityId: row.entity_id, orgId: null },
          await repo.find<unknown>(`automerge:${row.document_id}` as AutomergeUrl))
      }
    }
  }
  await drain()
  return { repo, drain, stop: async () => { await projector.stop(); await repo.shutdown().catch(() => undefined) } }
}

describe.skipIf(!CONNECTION)('« projected » without the value in the lists (Automerge + PostgreSQL)', () => {
  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'rc45:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    db = await createIsolatedSchemaDb(CONNECTION!, 'rc45_false_acks')
    await ensureReadModelSchema(db.pool)
    await db.pool.query('CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq')
    for (const ddl of [
      `versions (landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT,
         kind TEXT DEFAULT 'version', status TEXT DEFAULT 'active', base_manifest JSONB, PRIMARY KEY (landscape_id, id))`,
      `automerge_storage (key TEXT PRIMARY KEY, data BYTEA NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`,
      `automerge_document_workspace (document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
         registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `workspace_claim_coverage (landscape_id TEXT NOT NULL, version_id TEXT NOT NULL, covered BOOLEAN NOT NULL,
         protocol INTEGER NOT NULL, invalidations BIGINT NOT NULL DEFAULT 0, covered_at TIMESTAMPTZ,
         invalidated_at TIMESTAMPTZ, invalidated_reason TEXT, PRIMARY KEY (landscape_id, version_id))`,
      `scopes (kind TEXT NOT NULL, landscape_id TEXT, version_id TEXT, org_id TEXT)`,
    ]) await db.pool.query(`CREATE TABLE IF NOT EXISTS ${ddl}`)
    storage = new PostgresStorageAdapter({ db: db.pool, trackStaticReadModel: true })
    restoreRegistration = setWorkspaceDocumentsRegistrationForTest(async ({ landscapeId, versionId, documentIds }) => {
      await register({ landscapeId, versionId }, documentIds)
      return { claimed: documentIds, alreadyOurs: [], foreign: [], missingVersion: false }
    })
  }, 120_000)
  afterAll(async () => {
    for (const scene of [...opened]) await scene.close()
    restoreRegistration()
    await settle()
    await db?.teardown()
  })

  /** Case 2's opening, shared with its summary witness: o1 is served from the
   * head, Marie's browser holds that head and goes offline, the compaction
   * empties the entry. */
  async function clearedUnderMarie(name: string, rotates: boolean) {
    const scene = await new Scene(name, rotates).open()
    if (rotates) {
      const first = scene.headUrl()
      const head = await scene.head()
      for (let n = 0; n < 6; n += 1) head.change((d) => { d.objects[`f${n}`] = v1(`f${n}`) })
      await until('the head rotated', () => scene.headUrl(), (url) => url !== first, 45_000)
      await settle()
    }
    await scene.online('b-create', (o) => { o.o1 = v1() })
    const segmentUrl = scene.headUrl()
    const segment = await scene.head()
    const marie = browser(segment)
    const pass = await scene.compact()
    const cleared = segment.doc()!.objects.o1 === undefined
    const retirement = (await readOrdinaryHeadRetirement(db.pool, scene.key, 'object', idOf(segmentUrl)))?.status
    if (!cleared || pass.objectsFolded === 0) throw new Error('scene: the compaction did not empty the entry')
    return { scene, segmentUrl, marie, retirement, before: await scene.row('o1') }
  }

  describe.each([
    ['never rotated: the emptied segment is projected directly', false],
    ['rotated: the emptied segment is a retired head, forwarded', true],
  ])('case 2, ordinary — an offline write inside an entry the compaction emptied (%s)', (_label, rotates) => {
    const facts: {
      lives?: Life[]; leftInTables?: number
      retirement?: string; before?: Partial<Entity>; previewWork?: number
      live?: Seen; control?: Seen; restart?: Seen; rebuild?: Seen; underGrace?: Seen; afterGrace?: Seen
      viewHolds?: boolean; historyHolds?: boolean
    } = {}
    beforeAll(async () => {
      const { scene, segmentUrl, marie, retirement, before } = await clearedUnderMarie(`c2-${rotates ? 'rot' : 'plain'}`, rotates)
      try {
        Object.assign(facts, { retirement, before })
        marie.edit('b-marie', (o) => { o.o1!.name = 'hers' })
        marie.deliver(await scene.head(segmentUrl))
        facts.live = await scene.answered('b-marie', 'o1')
        await scene.repo.flush()
        const preview = await compactOverlay(scene.repo, scene.rootUrl, { workspace: scene.key, mode: 'preview' })
        facts.previewWork = preview.objectsFolded + preview.connectionsFolded + preview.objectsDeleted + preview.connectionsDeleted
        const segment = (await scene.head(segmentUrl)).doc()!
        facts.viewHolds = segment.objects.o1 !== undefined
        facts.historyHolds = inHistory(segment, 'hers') && !inHistory(segment, 'never written')
        // The control: her next write, same browser, same segment, one the view shows.
        marie.edit('b-marie-visible', (o) => { o.o3 = { ...v1('o3'), name: 'seen' } })
        marie.deliver(await scene.head(segmentUrl))
        facts.control = await scene.answered('b-marie-visible', 'o3')
        facts.lives = [scene.life()]
        await scene.restart()
        facts.lives.push(scene.life())
        facts.restart = await scene.see('b-marie', 'o1')
        facts.leftInTables = await scene.rebuild()
        facts.lives.push(scene.life())
        facts.rebuild = await scene.see('b-marie', 'o1')
        await scene.compact()
        facts.underGrace = await scene.see('b-marie', 'o1')
        await scene.compact(0)
        facts.afterGrace = await scene.see('b-marie', 'o1')
      } finally {
        await scene.close()
      }
    }, 180_000)

    it('witness: o1 was served before, the segment took the route this arm names, and her visible write is served', () => {
      expect(facts.before).toMatchObject({ name: 'v1' })
      expect(facts.retirement).toBe(rotates ? 'retired' : undefined)
      expect(facts.live, 'the claim has a fact to read').toBeDefined()
      expect(facts.historyHolds, 'her write did reach the segment').toBe(true)
      expect(facts.control).toMatchObject({ status: 'projected', row: { name: 'seen' } })
      expect(falseAck(facts.control!, { name: 'seen' }), 'the oracle clears an honest answer').toBe(false)
    })
    it.fails('THE CLAIM: her write answered « projected » is in the list', () => {
      expect(falseAck(facts.live!, { name: 'hers' })).toBe(false)
    })
    it('what today serves: the older value, in no document view but kept in the history; a restart and a rebuild do not bring it back', () => {
      expectRealRestartAndRebuild(facts.lives, facts.leftInTables)
      for (const seen of [facts.live, facts.restart, facts.rebuild]) expect(seen).toMatchObject({ status: 'projected', row: { name: 'v1' } })
      expect(facts.viewHolds).toBe(false)
    })
    // On the SERVER. In production her own tab comes first, if it is still
    // there to receive the clear (`overlayClearRescue.ts`, not run here). The
    // grace, a day, runs from the first pass that SAW the write; the last pass
    // here is called directly, with nothing to fold, where the queue of named
    // workspaces would skip it (next test).
    it('what brings it back on the server: a second pass, its grace elapsed since a first pass saw the write — not the first pass', () => {
      expect(facts.underGrace).toMatchObject({ row: { name: 'v1' } })
      expect(facts.afterGrace).toMatchObject({ row: { name: 'hers', description: 'd1' } })
    })
    // Not in the rotated arm: its head still holds filler the preview counts.
    if (!rotates) it('the queue\'s « nothing to fold » gate does not count her write: the preview reports no work', () => {
      expect(facts.previewWork).toBe(0)
    })
  })

  describe('case 2, summary — the witness: the same write after a promotion', () => {
    const facts: { live?: Seen; before?: Partial<Entity> } = {}
    beforeAll(async () => {
      const { scene, segmentUrl, marie, before } = await clearedUnderMarie('c2-summary', false)
      let plane: Awaited<ReturnType<typeof promoted>> | undefined
      try {
        facts.before = before
        plane = await promoted(scene)
        marie.edit('b-marie', (o) => { o.o1!.name = 'hers' })
        const segment = await plane.repo.find<Head>(segmentUrl as AutomergeUrl)
        marie.deliver(segment)
        if (segment.doc()!.objects.o1) throw new Error('scene: her write is visible in the segment')
        await plane.drain()
        facts.live = await scene.see('b-marie', 'o1')
      } finally {
        await plane?.stop()
        await scene.close()
      }
    }, 180_000)

    it('answered done AND in the list', () => {
      expect(facts.before).toMatchObject({ name: 'v1' })
      expect(saysDone(facts.live!), JSON.stringify(facts.live)).toBe(true)
      expect(facts.live!.row).toMatchObject({ name: 'hers', description: 'd1' })
    })
  })

  describe('case 1 — an ordinary forward with a field conflict', () => {
    const facts: {
      lives?: Life[]; leftInTables?: number
      retirement?: string; live?: Seen; control?: Seen; restart?: Seen; rebuild?: Seen; compacted?: Seen
      retiredHolds?: string; viewAfterCompaction?: boolean; historyAfterCompaction?: boolean
    } = {}
    beforeAll(async () => {
      const scene = await new Scene('c1', true).open()
      try {
        await scene.online('b-create', (o) => { o.o1 = v1(); o.o2 = v1('o2') })
        const retiredUrl = scene.headUrl()
        const retired = await scene.head()
        const marie = browser(retired)
        for (let n = 0; n < 6; n += 1) retired.change((d) => { d.objects[`f${n}`] = v1(`f${n}`) })
        await until('the head rotated', () => scene.headUrl(), (url) => url !== retiredUrl, 45_000)
        await scene.online('b-paul', (o) => { o.o1 = { ...v1(), name: 'paul' } })
        facts.retirement = (await readOrdinaryHeadRetirement(db.pool, scene.key, 'object', idOf(retiredUrl)))?.status
        // Two batches in one delivery: the same field as Paul, and another entity.
        marie.edit('b-marie', (o) => { o.o1!.name = 'hers' })
        marie.edit('b-marie-visible', (o) => { o.o2!.name = 'seen' })
        marie.deliver(retired)
        facts.live = await scene.answered('b-marie', 'o1')
        facts.control = await scene.answered('b-marie-visible', 'o2')
        facts.retiredHolds = retired.doc()!.objects.o1?.name
        facts.lives = [scene.life()]
        await scene.restart()
        facts.lives.push(scene.life())
        facts.restart = await scene.see('b-marie', 'o1')
        facts.leftInTables = await scene.rebuild()
        facts.lives.push(scene.life())
        facts.rebuild = await scene.see('b-marie', 'o1')
        await scene.compact()
        await scene.compact(0)
        facts.compacted = await scene.see('b-marie', 'o1')
        const after = (await scene.head(retiredUrl)).doc()!
        facts.viewAfterCompaction = after.objects.o1 !== undefined
        facts.historyAfterCompaction = inHistory(after, 'hers')
      } finally {
        await scene.close()
      }
    }, 180_000)

    it('witness: the head is retired by a real rotation, and the other write of the SAME forward is served', () => {
      expect(facts.retirement).toBe('retired')
      expect(facts.live, 'the claim has a fact to read').toBeDefined()
      expect(facts.retiredHolds, 'her write did reach the retired head').toBe('hers')
      expect(facts.control).toMatchObject({ status: 'projected', row: { name: 'seen' } })
      expect(falseAck(facts.control!, { name: 'seen' }), 'the oracle clears an honest answer').toBe(false)
    })
    it.fails('THE CLAIM: her write answered « projected » is in the list', () => {
      expect(falseAck(facts.live!, { name: 'hers' })).toBe(false)
    })
    it('what today serves: the colleague\'s value for good; hers stays in the retired head until a compaction empties it, then in its history only', () => {
      expectRealRestartAndRebuild(facts.lives, facts.leftInTables)
      for (const seen of [facts.live, facts.restart, facts.rebuild, facts.compacted]) {
        expect(seen).toMatchObject({ status: 'projected', row: { name: 'paul' } })
      }
      expect(facts).toMatchObject({ viewAfterCompaction: false, historyAfterCompaction: true })
    })
  })

  describe('case 3 — a head retired with no row, projected directly, then covered by the current head', () => {
    const facts: {
      lives?: Life[]; leftInTables?: number
      retirement?: string; first?: Seen; paulMeanwhile?: Partial<Entity>; covered?: Seen; control?: Seen
      restart?: Seen; rebuild?: Seen; compacted?: Seen; oldHolds?: string
      viewAfterCompaction?: boolean; historyAfterCompaction?: boolean
    } = {}
    beforeAll(async () => {
      const scene = await new Scene('c3').open()
      try {
        // o1 lives in a base shard; the head Marie holds does not have it.
        await scene.online('b-create', (o) => { o.o1 = v1() })
        await scene.compact()
        await scene.online('b-other', (o) => { o.o2 = v1('o2') })
        const oldUrl = scene.headUrl()
        const marie = browser(await scene.head())
        await scene.compact()
        facts.retirement = (await readOrdinaryHeadRetirement(db.pool, scene.key, 'object', idOf(oldUrl)))?.status ?? 'no row'
        if (scene.headUrl() === oldUrl) throw new Error('scene: the compaction did not replace the head')
        await scene.online('b-paul', (o) => { o.o1 = { ...v1(), description: 'paul' } })
        // A tab puts the WHOLE entity when its head lacks it (bridge.ts).
        marie.edit('b-marie', (o) => { o.o1 = { ...v1(), name: 'hers' } })
        marie.edit('b-marie-visible', (o) => { o.o3 = { ...v1('o3'), name: 'seen' } })
        marie.deliver(await scene.head(oldUrl))
        facts.first = await scene.answered('b-marie', 'o1')
        facts.oldHolds = (await scene.head(oldUrl)).doc()!.objects.o1?.name
        // Paul writes ANOTHER entity: his head is projected whole.
        await scene.online('b-paul-2', (o) => { o.o4 = v1('o4') })
        await settle()
        facts.covered = await scene.see('b-marie', 'o1')
        facts.control = await scene.see('b-marie-visible', 'o3')
        facts.lives = [scene.life()]
        await scene.restart()
        facts.lives.push(scene.life())
        facts.restart = await scene.see('b-marie', 'o1')
        facts.leftInTables = await scene.rebuild()
        facts.lives.push(scene.life())
        facts.rebuild = await scene.see('b-marie', 'o1')
        await scene.compact()
        await scene.compact(0)
        facts.compacted = await scene.see('b-marie', 'o1')
        const after = (await scene.head(oldUrl)).doc()!
        facts.viewAfterCompaction = after.objects.o1 !== undefined
        facts.historyAfterCompaction = inHistory(after, 'hers')
      } finally {
        await scene.close()
      }
    }, 180_000)

    it('witness: the old head has no row, her value IS in the list first, and her entity nobody covers stays', () => {
      expect(facts.retirement).toBe('no row')
      expect(facts.first).toMatchObject({ status: 'projected', row: { name: 'hers' } })
      expect(facts.control).toMatchObject({ status: 'projected', row: { name: 'seen' } })
      expect(falseAck(facts.control!, { name: 'seen' }), 'the oracle clears an honest answer').toBe(false)
    })
    it('and meanwhile her whole entity hides the colleague\'s acknowledged field', () => {
      expect(facts.first!.row).toMatchObject({ description: 'd1' })
    })
    it.fails('THE CLAIM: her write, still answered « projected », is in the list after the colleague\'s next write, a restart and a rebuild', () => {
      expect([facts.covered!, facts.restart!, facts.rebuild!].some((seen) => falseAck(seen, { name: 'hers' }))).toBe(false)
    })
    it('what today serves: the older value for good; hers stays in the old head until a compaction empties it, then in its history only', () => {
      expectRealRestartAndRebuild(facts.lives, facts.leftInTables)
      for (const seen of [facts.covered, facts.restart, facts.rebuild, facts.compacted]) {
        expect(seen).toMatchObject({ status: 'projected', row: { name: 'v1', description: 'paul' } })
      }
      expect(facts).toMatchObject({ oldHolds: 'hers', viewAfterCompaction: false, historyAfterCompaction: true })
    })
  })

  // Automerge shows the put with the highest op number, and a letter of a batch
  // id is an op: the longer id decides, on purpose, whose write is shown.
  describe.each([
    ['a later write', 'hers'], ['a later write', 'the colleague\'s'],
    ['a compaction', 'hers'], ['a compaction', 'the colleague\'s'],
  ] as const)('case 4 — two concurrent puts of one entity found at the attach, then %s (shown: %s)', (then, shown) => {
    const marieBatch = shown === 'hers' ? 'b-marie-longer-id' : 'b-marie'
    const paulBatch = shown === 'hers' ? 'b-paul' : 'b-paul-longer-id'
    const facts: {
      lives?: Life[]; leftInTables?: number
      conflict?: string[]; name?: Seen; description?: Seen; control?: Seen
      restart?: Partial<Entity>; rebuild?: Partial<Entity>; after?: Partial<Entity>; conflictAfter?: string[]
      documentAfter?: Partial<Entity>
    } = {}
    const HERS = { name: 'hers', description: 'd1' }
    const PAULS = { name: 'v1', description: 'paul' }
    const pick = (row: Partial<Entity> | undefined) => ({ name: row?.name, description: row?.description })
    const conflictsOf = (head: DocHandle<Head>) =>
      wholeEntityConflictIds(collectAutomergeEntityConflicts(head.doc()!.objects as Record<string, unknown>))
    beforeAll(async () => {
      const scene = await new Scene(`c4-${then === 'a compaction' ? 'fold' : 'write'}-${shown === 'hers' ? 'marie' : 'paul'}`).open()
      try {
        await scene.online('b-create', (o) => { o.o1 = v1() })
        await scene.compact()
        const url = scene.headUrl()
        const marie = browser(await scene.head())
        const paul = browser(await scene.head())
        marie.edit(marieBatch, (o) => { o.o1 = { ...v1(), name: 'hers' } })
        paul.edit(paulBatch, (o) => { o.o1 = { ...v1(), description: 'paul' } })
        paul.edit('b-visible', (o) => { o.o3 = { ...v1('o3'), name: 'seen' } })
        // Both arrive while no projector is attached (idle, or a restart).
        await scene.stop()
        const head = await scene.head(url)
        marie.deliver(head)
        paul.deliver(head)
        facts.conflict = conflictsOf(head)
        await scene.start()
        facts.name = await scene.answered(marieBatch, 'o1')
        facts.description = await scene.answered(paulBatch, 'o1')
        facts.control = await scene.answered('b-visible', 'o3')
        facts.lives = [scene.life()]
        await scene.restart()
        facts.lives.push(scene.life())
        facts.restart = await scene.row('o1')
        facts.leftInTables = await scene.rebuild()
        facts.lives.push(scene.life())
        facts.rebuild = await scene.row('o1')
        if (then === 'a later write') {
          await scene.online('b-later', (o) => { o.o4 = v1('o4') })
          await settle(1_000)
        } else {
          await scene.compact()
          await scene.compact(0)
        }
        facts.after = await scene.row('o1')
        facts.conflictAfter = conflictsOf(await scene.head(url))
        facts.documentAfter = (await scene.head(url)).doc()!.objects.o1
      } finally {
        await scene.close()
      }
    }, 180_000)

    it('witness: the head carries the `$` conflict, and the third write of the same delivery is served', () => {
      expect(facts.conflict).toEqual(['o1'])
      expect(facts.control).toMatchObject({ status: 'projected', row: { name: 'seen' } })
      expect(falseAck(facts.control!, { name: 'seen' }), 'the oracle clears an honest answer').toBe(false)
    })
    it.fails('THE CLAIM: both writes answered « projected » are in the list', () => {
      expect(falseAck(facts.name!, { name: 'hers' }) || falseAck(facts.description!, { description: 'paul' })).toBe(false)
    })
    it('what today serves: ONE of the two writes, the one Automerge shows; a restart and a rebuild serve the same one', () => {
      expectRealRestartAndRebuild(facts.lives, facts.leftInTables)
      expect([facts.name!.status, facts.description!.status]).toEqual(['projected', 'projected'])
      expect(pick(facts.name!.row)).toEqual(shown === 'hers' ? HERS : PAULS)
      for (const row of [facts.description!.row, facts.restart, facts.rebuild]) expect(pick(row)).toEqual(pick(facts.name!.row))
    })
    if (then === 'a later write') {
      it('the late heal does not write the union: it SWAPS the served write for the other one, in the document too', () => {
        const other = shown === 'hers' ? PAULS : HERS
        expect(pick(facts.after)).toEqual(other)
        expect(pick(facts.documentAfter)).toEqual(other)
        expect(facts.conflictAfter).toEqual([])
      })
    } else {
      it('the compaction folds the served write and empties the entry: the other one leaves the document view', () => {
        expect(pick(facts.after)).toEqual(pick(facts.name!.row))
        expect(facts.documentAfter).toBeUndefined()
      })
    }
  })

  describe('case 4, the contrast — the same two puts arriving while the projector runs', () => {
    const facts: { row?: Partial<Entity>; name?: string; description?: string } = {}
    beforeAll(async () => {
      const scene = await new Scene('c4-live').open()
      try {
        await scene.online('b-create', (o) => { o.o1 = v1() })
        await scene.compact()
        const head = await scene.head()
        const marie = browser(head)
        const paul = browser(head)
        marie.edit('b-marie', (o) => { o.o1 = { ...v1(), name: 'hers' } })
        paul.edit('b-paul', (o) => { o.o1 = { ...v1(), description: 'paul' } })
        marie.deliver(head)
        paul.deliver(head)
        await scene.answered('b-marie', 'o1')
        const seen = await scene.answered('b-paul', 'o1')
        Object.assign(facts, { row: seen.row, description: seen.status, name: await scene.status('b-marie') })
      } finally {
        await scene.close()
      }
    }, 180_000)
    it('the live healer writes the union: both answered « projected », both in the list', () => {
      expect(facts).toMatchObject({ name: 'projected', description: 'projected', row: { name: 'hers', description: 'paul' } })
    })
  })
})
