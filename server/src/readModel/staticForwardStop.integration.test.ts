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

import * as A from '@automerge/automerge'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'

import { PostgresStorageAdapter } from '../automergeStorage.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { roObject } from './queries.js'
import {
  acknowledgeOverlayBatches, lockedBaseOfNothingToForward, recordOverlaySegmentForwardCandidate,
  settleOverlaySegmentForwardBase,
} from './overlayHistoryStore.js'

/**
 * A historical forward commits its ledger (`forwarding`) before it
 * writes the current head. The pass of a retired head whose queue row was
 * already SETTLED (a mere load runs one) leaves nothing owed: stopped in
 * between, its row stayed `forwarding`, no restart ended it, and the segment
 * and every later one left the baseline compaction.
 *
 * Such a pass, on a protocol-v1 head with nothing to carry, ledgers nothing
 * any more. Every doubt keeps the forward as it was; what that leaves stuck is
 * pinned below (`NOT TAKEN UP`).
 *
 * The `ORDER` cases are green before and after. Each lost a value with a wider
 * version of this fix, which reran interrupted forwards by itself.
 *
 * Real PostgreSQL storage (its saves enqueue the static queue), a real
 * `start()` / `stop()`; a "life" is one Repo and one projector, so a restart
 * keeps nothing in memory. FORCED: the pass of the settled head is asked for
 * by hand (in production, the change event of its load).
 */

const CONNECTION = process.env.TEST_DATABASE_URL

type Entity = Record<string, unknown> & { id: string }
type Head = {
  objects: Record<string, Entity>
  writeHeadVersion?: number
  writeBatchIds?: string[]
  forwardedBatchIds?: string[]
}
type Meta = Record<string, unknown> & { editsObjectShardUrls: string[]; editsObjectShardUrl: string; deletedObjectIds: string[] }
type Descriptor = Record<string, unknown>
type Internal = {
  descriptors: Map<string, Descriptor>
  trigger(descriptor: Descriptor, handle: DocHandle<unknown>, immediate?: boolean): Promise<void> | undefined
  resolveDocumentHandle(id: string): Promise<DocHandle<unknown>>
  transactionOnly(descriptor: Descriptor, action: (tx: unknown) => Promise<void>): Promise<boolean>
  reloadDescriptors(): Promise<void>
}

const O1: Entity = { id: 'o1', name: 'Before', type: 'system', description: 'D0' }
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!CONNECTION)('a stop between a forward\'s ledger and its write', () => {
  let db: IsolatedSchemaDb
  let serial = 0
  let WS = { landscapeId: 'ls-forward-stop-0', versionId: 'v1' }
  let lives: Life[] = []

  interface Life { repo: Repo; projector: StaticDeltaProjector; internal: Internal }

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'static_forward_stop')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query(`CREATE TABLE scopes (kind TEXT, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    await db.pool.query(`CREATE TABLE versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version',
      status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB, PRIMARY KEY (landscape_id, id))`)
  })
  afterAll(async () => { await pause(200); await db?.teardown() })

  beforeEach(async () => {
    serial += 1
    lives = []
    WS = { landscapeId: `ls-forward-stop-${serial}`, versionId: 'v1' }
    await db.pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root')`, key())
    await db.pool.query(`INSERT INTO read_model_projection_state (landscape_id, version_id, write_fence)
      VALUES ($1, $2, 'lifecycle:promote:under-test')`, key())
    await markStaticReadModelWorkspace(db.pool, WS, 'test')
  })
  afterEach(async () => { for (const life of lives) await life.projector.stop() })

  const key = () => [WS.landscapeId, WS.versionId]
  const rowsOf = async <R extends Record<string, unknown>>(sql: string, more: unknown[] = []) => (
    await db.pool.query<R>(sql, [...key(), ...more])).rows
  const storageRepo = () => new Repo({
    storage: new PostgresStorageAdapter({ db: db.pool, trackStaticReadModel: true }), network: [], saveDebounceRate: 20,
  })
  const queueOf = async (id: string) => (await rowsOf<{ revision: string; projected: string }>(
    `SELECT revision::text, projected_revision::text AS projected FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [id]))[0]
  const owed = async () => (await rowsOf<{ document_id: string }>(
    `SELECT document_id FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND revision > projected_revision`)).map((row) => row.document_id)
  const open = async () => rowsOf<{ batch_id: string; document_id: string; status: string }>(
    `SELECT batch_id, document_id, status FROM read_model_overlay_batch_acks
      WHERE landscape_id = $1 AND version_id = $2 AND status IN ('forwarding', 'forwarding_conflict')`)
  const statuses = async (id: string) => (await rowsOf<{ status: string }>(
    `SELECT status FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2 AND batch_id = $3`, [id]))
    .map((row) => row.status)
  const conflicts = () => rowsOf(`SELECT entity_id, conflict_paths FROM read_model_overlay_conflicts
    WHERE landscape_id = $1 AND version_id = $2`)
  const served = async (id = 'o1') => await roObject(db.pool, WS, id) as Entity | undefined
  const stored = async <T>(id: string) => (await storageRepo().find<T>(`automerge:${id}` as AutomergeUrl)).doc() as T

  async function until(what: string, ok: () => Promise<boolean>, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!(await ok())) {
      if (Date.now() > deadline) throw new Error(`not reached: ${what}`)
      await pause(20)
    }
  }
  /** Nothing owed and no queue row moving, for `ms`: several reload ticks. */
  async function still(ms = 700): Promise<void> {
    let last = ''
    let since = Date.now()
    await until('the static queue is caught up and still', async () => {
      const now = JSON.stringify(await rowsOf(`SELECT document_id, revision::text, projected_revision::text
        FROM read_model_static_document_queue WHERE landscape_id = $1 AND version_id = $2 ORDER BY 1`))
      if (now !== last || (await owed()).length) { last = now; since = Date.now() }
      return Date.now() - since >= ms
    }, 15_000)
  }

  function newLife(repo = storageRepo()): Life {
    const own = WS.landscapeId
    const projector = new StaticDeltaProjector(repo, db.pool, 50, 100, (workspace) => workspace.landscapeId === own)
    const life: Life = { repo, projector, internal: projector as unknown as Internal }
    lives.push(life)
    return life
  }
  async function boot(repo?: Repo): Promise<Life> {
    const life = newLife(repo)
    await life.projector.start()
    return life
  }

  const register = (ids: string[], kind: 'object-overlay' | 'model-meta') => registerStaticReadModelDocuments(
    db.pool, WS, ids.map((documentId) => ({ documentId, kind })))

  /** `retired` was the head, projected; `current` is; both rows settled.
   * `declares`: the writer of `retired` names its batches (protocol v2);
   * `conflicted`: two people wrote o1's description at once. */
  async function rotated(declares: boolean, conflicted = false) {
    const repo = storageRepo()
    const batches = (ids: string[]) => (declares ? { writeHeadVersion: 2, writeBatchIds: ids } : {})
    const retired = repo.create<Head>({ objects: { o1: { ...O1 } }, ...batches(['b-first']) })
    const current = repo.create<Head>({ objects: {}, ...batches([]) })
    const next = repo.create<Head>({ objects: {}, ...batches([]) })
    const meta = repo.create<Meta>({
      groups: {}, editsObjectShardUrls: [retired.url], editsObjectShardUrl: retired.url, deletedObjectIds: [],
    })
    if (conflicted) {
      const other = A.change(A.clone(retired.doc() as A.Doc<Head>), (doc) => { doc.objects.o1!.description = 'D-other' })
      retired.change((doc) => { doc.objects.o1!.description = 'D-mine' })
      retired.update((doc) => A.merge(doc, other))
      expect(Object.keys(A.getConflicts(retired.doc()!.objects.o1!, 'description') ?? {}), 'control: a nested conflict').toHaveLength(2)
    }
    await register([retired.documentId], 'object-overlay')
    await register([meta.documentId], 'model-meta')
    // Saved again now that they are allow-listed: that save is what enqueues.
    retired.change((doc) => { (doc as Record<string, unknown>).touched = true })
    meta.change((doc) => { doc.touched = true })
    await repo.flush()
    const life = await boot(repo)
    await until('control: the first head is served', async () => (await served())?.name === 'Before')
    await rotateTo(meta, current)
    await repo.flush([meta.documentId])
    await still()
    expect(await open(), 'control: nothing in flight').toEqual([])
    return { life, meta, retired, current, next, ids: {
      retired: String(retired.documentId), current: String(current.documentId),
      next: String(next.documentId), meta: String(meta.documentId),
    } }
  }
  /** Allow-listed and listed together: a head projected while no ModelMeta
   * lists it reads as a segment with no merge base. */
  const rotateTo = async (meta: DocHandle<Meta>, head: DocHandle<Head>) => {
    await register([head.documentId], 'object-overlay')
    meta.change((doc) => {
      doc.editsObjectShardUrls.push(head.url)
      doc.editsObjectShardUrl = head.url
    })
  }

  /** Ask for the pass of `head` and run `at` once, the pass suspended between
   * the COMMIT of its ledger and its write (its next document resolution). */
  async function passInterrupted(life: Life, headId: string, at: () => void | Promise<void>): Promise<void> {
    const handle = await life.repo.find<Head>(`automerge:${headId}` as AutomergeUrl)
    const real = life.internal.resolveDocumentHandle.bind(life.projector)
    let reached = 0
    life.internal.resolveDocumentHandle = async (id) => {
      // `reached` read again after the await: two resolutions of one pass can both be waiting for `open()`.
      if (!reached && (await open()).length && !reached) { reached += 1; await at() }
      return real(id)
    }
    try {
      await until('the pass started', async () => {
        await life.internal.trigger(life.internal.descriptors.get(headId)!, handle as DocHandle<unknown>, true)
        return reached > 0
      })
    } finally {
      life.internal.resolveDocumentHandle = real
    }
    expect(reached, 'anti-void: the stop landed between the ledger and the write').toBe(1)
  }
  /** The head moves, and the server stops: an ordinary SIGTERM. */
  const movedThenStopped = (w: Awaited<ReturnType<typeof rotated>>) => async () => {
    await rotateTo(w.meta, w.next)
    await w.life.repo.flush([w.meta.documentId])
    void w.life.projector.stop()
  }

  it('RED/GREEN: a settled head with nothing to carry, loaded again: no ledger, the current head untouched, its row settled', async () => {
    const w = await rotated(false)
    const heads = w.current.heads()
    let passes = 0
    const settledBefore = await queueOf(w.ids.retired)
    const resolve = w.life.internal.resolveDocumentHandle.bind(w.life.projector)
    w.life.internal.resolveDocumentHandle = async (id) => { passes += (await open()).length; return resolve(id) }
    const at = async () => (await rowsOf<{ at: string }>(`SELECT projected_at::text AS at FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [w.ids.retired]))[0]!.at
    const before = await at()
    await w.life.internal.trigger(w.life.internal.descriptors.get(w.ids.retired)!, w.retired as DocHandle<unknown>, true)
    expect(await at(), 'control: the pass ran and acknowledged').not.toBe(before)
    expect(passes, 'never ledgered').toBe(0)
    expect(await rowsOf(`SELECT 1 AS one FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2`)).toEqual([])
    expect(w.current.heads()).toEqual(heads)
    expect(await queueOf(w.ids.retired)).toEqual(settledBefore)
    // The base is at this revision, as after a forward, and written once.
    const baseRow = async () => (await rowsOf<{ revision: string; name: string; written: string }>(
      `SELECT forward_base_revision::text AS revision, forward_base_snapshot #>> '{o1,name}' AS name, xmin::text AS written
         FROM read_model_overlay_segments WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [w.ids.retired]))[0]!
    const row = await baseRow()
    expect(row).toMatchObject({ revision: settledBefore!.revision, name: 'Before' })
    await loadedAgain(w)
    expect(await at(), 'control: acknowledged again').not.toBe(before)
    expect(await baseRow(), 'not rewritten by the second load').toMatchObject({ revision: row.revision, name: 'Before', written: row.written })
  }, 60_000)

  /** The pass of the retired head, asked for by hand. */
  async function loadedAgain(w: Awaited<ReturnType<typeof rotated>>, life = w.life): Promise<void> {
    const handle = await life.repo.find<Head>(w.retired.url)
    await life.internal.trigger(life.internal.descriptors.get(w.ids.retired)!, handle as DocHandle<unknown>, true)
  }
  const ledger = () => rowsOf<{ batch_id: string; status: string }>(
    `SELECT batch_id, status FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2`)

  it('RED/GREEN: the same head, the current head moved and an ordinary stop inside its pass: nothing is left stuck', async () => {
    const w = await rotated(false)
    const real = w.life.internal.resolveDocumentHandle.bind(w.life.projector)
    let interrupted = 0
    // The window of the defect: the ledger committed, the head not written.
    w.life.internal.resolveDocumentHandle = async (id) => {
      if (!interrupted && (await open()).length && !interrupted) { interrupted += 1; await movedThenStopped(w)() }
      return real(id)
    }
    await loadedAgain(w)
    // No window any more: the same stop, after the pass.
    if (!interrupted) await movedThenStopped(w)()
    await w.life.projector.stop()
    await boot()
    await still()
    expect(await open()).toEqual([])
    expect((await served())?.name).toBe('Before')
  }, 60_000)

  it('two servers load the same head again at once: no ledger, both heads untouched', async () => {
    const w = await rotated(false)
    const other = await boot()
    const heads = w.current.heads()
    await Promise.all([loadedAgain(w), loadedAgain(w, other)])
    await still()
    expect(await ledger()).toEqual([])
    expect(w.current.heads()).toEqual(heads)
    expect((await served())?.description).toBe('D0')
  }, 60_000)

  /** Runs `edit` right before the first transaction of the pass. */
  async function loadedAgainWith(w: Awaited<ReturnType<typeof rotated>>, edit: () => Promise<unknown>) {
    const real = w.life.internal.transactionOnly.bind(w.life.projector)
    let edited = 0
    w.life.internal.transactionOnly = async (descriptor, action) => {
      if (!edited) { edited += 1; await edit() }
      return real(descriptor, action)
    }
    await loadedAgain(w)
    w.life.internal.transactionOnly = real
    expect(edited, 'anti-void: edited after the base was read').toBe(1)
  }
  const segment = (set: string, id: string, more: unknown[] = []) => db.pool.query(
    `UPDATE read_model_overlay_segments SET ${set} WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [...key(), id, ...more])

  /** One doubt each: the pass must take the forward, which ledgers its id. */
  it.each<[string, (w: Awaited<ReturnType<typeof rotated>>) => Promise<unknown>]>([
    ['the base moved since it was read', (w) => segment(
      `last_projected_snapshot = jsonb_set(last_projected_snapshot, '{o1,description}', '"other"')`, w.ids.retired)],
    ['the base moved, only an entity the head still holds is gone from it', (w) => segment(
      `last_projected_snapshot = '{}'`, w.ids.retired)],
    ['a save since the sample', (w) => db.pool.query(`UPDATE read_model_static_document_queue SET revision = revision + 1
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [...key(), w.ids.retired])],
    ['the segment was never projected', (w) => segment('last_projected_revision = 0', w.ids.retired)],
    ['a candidate base waits', (w) => segment(
      `forward_base_candidate = last_projected_snapshot, forward_base_candidate_batch_ids = '{forward-dead}'`, w.ids.retired)],
  ])('doubt, %s: the pass forwards as before', async (_name, doubt) => {
    const w = await rotated(false)
    await loadedAgainWith(w, () => doubt(w))
    expect((await ledger()).map((row) => row.batch_id)).toContain(
      `legacy-object-${w.ids.retired}-${(await passRevision(w.ids.retired))}`)
    await still()
    expect(await open()).toEqual([])
  }, 60_000)
  /** The revision the pass of `rotated` samples: the row's, before any doubt. */
  const passRevision = async (id: string) => (await rowsOf<{ projected: string }>(
    `SELECT projected_revision::text AS projected FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [id]))[0]!.projected

  it('doubt, a nested conflict nobody settled: the pass forwards as before', async () => {
    const w = await rotated(false, true)
    await loadedAgain(w)
    expect(await ledger()).toHaveLength(1)
  }, 60_000)

  it('doubt, the pass id is already ledgered (a pass that died there): the forward ends it', async () => {
    const w = await rotated(false)
    const id = `legacy-object-${w.ids.retired}-${await passRevision(w.ids.retired)}`
    await acknowledgeOverlayBatches(db.pool, WS, 'object', w.ids.current, [id], 'forwarding', 1, 0)
    await loadedAgain(w)
    await still()
    expect(await statuses(id)).toEqual(['forwarded'])
  }, 60_000)

  it('a head that declares its ids, one of them without a row: the pass forwards as before', async () => {
    const w = await rotated(true)
    await db.pool.query(`DELETE FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2`, key())
    await loadedAgain(w)
    expect((await ledger()).map((row) => row.batch_id)).toContain('b-first')
  }, 60_000)

  it('a retired head republished empty is acknowledged, and its base keeps the entities it held', async () => {
    const w = await rotated(false)
    w.retired.change((doc) => { delete doc.objects.o1 })
    await w.life.repo.flush([w.retired.documentId])
    await still()
    expect(await ledger()).toEqual([])
    w.retired.change((doc) => { doc.objects.o1 = { ...O1 } })
    await w.life.repo.flush([w.retired.documentId])
    await still()
    expect(await conflicts(), 'o1 is not read as a creation').toEqual([])
    expect((await served())?.description).toBe('D0')
  }, 60_000)

  it('a server lagging one revision behind settles after this pass: the base does not move back', async () => {
    const w = await rotated(false)
    await loadedAgain(w)
    const revision = Number(await passRevision(w.ids.retired))
    // The row itself: read through the base, the last projection would hide it.
    const base = async () => (await rowsOf<{ revision: number; description: string }>(
      `SELECT forward_base_revision::int AS revision, forward_base_snapshot #>> '{o1,description}' AS description
         FROM read_model_overlay_segments WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [w.ids.retired]))[0]
    expect(await base(), 'control').toEqual({ revision, description: 'D0' })
    await settleOverlaySegmentForwardBase(
      db.pool, WS, 'object', w.ids.retired, revision - 1, { o1: { ...O1, description: 'stale' } })
    expect(await base()).toEqual({ revision, description: 'D0' })
  }, 60_000)

  it('doubt, no queue row: there is no revision to acknowledge', async () => {
    const w = await rotated(false)
    await w.life.projector.stop()
    const revision = Number(await passRevision(w.ids.retired))
    const base = () => lockedBaseOfNothingToForward(db.pool, WS, 'object', w.ids.retired, revision, [])
    expect(await base(), 'control: no doubt with its row').toBeDefined()
    await db.pool.query(`DELETE FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [...key(), w.ids.retired])
    expect(await base()).toBeUndefined()
  }, 60_000)

  it('the base and the revision are held by their row locks until the transaction ends', async () => {
    const w = await rotated(false)
    await w.life.projector.stop()
    const revision = Number(await passRevision(w.ids.retired))
    const client = await db.pool.connect()
    const other = await db.pool.connect()
    try {
      await client.query('BEGIN')
      const held = await lockedBaseOfNothingToForward(client, WS, 'object', w.ids.retired, revision, ['none'])
      expect(held, 'control: no doubt').toMatchObject({ base: { o1: { description: 'D0' } }, atRevision: false })
      await other.query(`SET lock_timeout = '200ms'`)
      for (const table of ['read_model_overlay_segments', 'read_model_static_document_queue']) {
        await expect(other.query(`UPDATE ${table} SET document_id = document_id
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [...key(), w.ids.retired]), table)
          .rejects.toMatchObject({ code: '55P03' })
      }
    } finally {
      await client.query('ROLLBACK')
      await other.query('RESET lock_timeout')
      client.release()
      other.release()
    }
    expect(await lockedBaseOfNothingToForward(db.pool, WS, 'object', w.ids.current, 1, []), 'no row to lock, or never projected')
      .toBeUndefined()
  }, 60_000)

  it('control, no stop: the same projector finishes the forward after the head moved', async () => {
    const w = await rotated(false, true)
    await passInterrupted(w.life, w.ids.retired, async () => {
      await rotateTo(w.meta, w.next)
      await w.life.repo.flush([w.meta.documentId])
    })
    await still()
    expect(await open()).toEqual([])
  }, 60_000)

  it('control, a late write WITH a batch id (a person, the AI) stopped at the same place is served after the restart', async () => {
    const w = await rotated(true)
    // The write lands in the retired head and its pass is the one stopped.
    const real = w.life.internal.resolveDocumentHandle.bind(w.life.projector)
    let reached = 0
    w.life.internal.resolveDocumentHandle = async (id) => {
      if (!reached && (await open()).length && !reached) { reached += 1; await movedThenStopped(w)() }
      return real(id)
    }
    w.retired.change((doc) => { doc.objects.o1!.description = 'late'; doc.writeBatchIds!.push('b-late') })
    await w.life.repo.flush([w.retired.documentId])
    await until('the pass was stopped', async () => reached > 0)
    await w.life.projector.stop()
    expect((await open()).map((row) => row.batch_id)).toEqual(['b-late'])
    expect(await owed(), 'its save left the head owed').toContain(w.ids.retired)
    await boot()
    await still()
    expect((await served())?.description).toBe('late')
    expect(await statuses('b-late')).toEqual(['forwarded'])
    expect(await open()).toEqual([])
  }, 60_000)

  it('a stop right AFTER the write (durable, not acknowledged): nothing is applied twice, a colleague\'s later edit stands', async () => {
    const w = await rotated(true)
    const flush = w.life.repo.flush.bind(w.life.repo)
    let died = 0
    w.life.repo.flush = async (ids) => {
      await flush(ids)
      if (!died && ids?.includes(w.current.documentId) && w.current.doc()!.objects.o1) {
        died += 1
        void w.life.projector.stop()
        throw new Error('process killed')
      }
    }
    w.retired.change((doc) => { doc.objects.o1!.description = 'late'; doc.writeBatchIds!.push('b-late') })
    await until('the process died after the write', async () => died > 0)
    await w.life.projector.stop()
    expect((await stored<Head>(w.ids.current)).objects.o1?.description, 'the write is durable').toBe('late')
    // While the server is down, a colleague's edit of the SAME field.
    const offline = storageRepo()
    const head = await offline.find<Head>(w.current.url)
    head.change((doc) => { doc.objects.o1!.description = 'colleague'; doc.writeBatchIds!.push('b-colleague') })
    await offline.flush()

    await boot()
    await still()
    expect((await served())?.description).toBe('colleague')
    expect((await stored<Head>(w.ids.current)).objects.o1?.description).toBe('colleague')
    expect(await open()).toEqual([])
    expect(await owed()).toEqual([])
  }, 60_000)

  /** What the version before this fix left, as its red run showed it: the
   * ledger and the candidate of a pass with nothing to carry, nothing owed. */
  async function stuckByTheOldVersion(w: Awaited<ReturnType<typeof rotated>>) {
    await movedThenStopped(w)()
    await w.life.projector.stop()
    const { revision } = (await queueOf(w.ids.retired))!
    const batch = `legacy-object-${w.ids.retired}-${revision}`
    await acknowledgeOverlayBatches(db.pool, WS, 'object', w.ids.current, [batch], 'forwarding', Number(revision), 0)
    await recordOverlaySegmentForwardCandidate(db.pool, WS, 'object', w.ids.retired, Number(revision), {}, ['forward-dead', batch])
    expect((await open()).map((row) => row.document_id)).toEqual([w.ids.current])
    expect(await owed()).not.toContain(w.ids.retired)
  }

  it('a value the AI wrote (no id on such a head) into a stuck head is served, beside a colleague\'s other field', async () => {
    const w = await rotated(false)
    await stuckByTheOldVersion(w)
    const offline = storageRepo()
    const retired = await offline.find<Head>(w.retired.url)
    retired.change((doc) => { doc.objects.o1!.description = 'from the AI' })
    const next = await offline.find<Head>(w.next.url)
    next.change((doc) => { doc.objects.o1 = { ...O1, name: 'Colleague' } })
    await offline.flush()
    await boot()
    await until('the stuck forward ended', async () => (await open()).length === 0)
    await still()
    expect(await served()).toMatchObject({ name: 'Colleague', description: 'from the AI' })
    expect(await conflicts()).toEqual([])
  }, 60_000)

  /** Saves of `url` that never touch the static queue: the state a pass
   * leaves when it settles a revision whose value it had sampled too early. */
  async function savedUnseen(url: AutomergeUrl, edit: (doc: Head) => void) {
    const untracked = new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 20 })
    const copy = await untracked.find<Head>(url)
    copy.change(edit)
    await untracked.flush()
  }
  /** The pass of the retired head, dead once its write into `target` is durable. */
  async function deadAfterItsWrite(life: Life, w: Awaited<ReturnType<typeof rotated>>, target: string) {
    const flush = life.repo.flush.bind(life.repo)
    let died = 0
    life.repo.flush = async (ids) => {
      await flush(ids)
      if (!died && ids?.map(String).includes(target)) {
        died += 1
        void life.projector.stop()
        throw new Error('process killed')
      }
    }
    const handle = await life.repo.find<Head>(w.retired.url)
    await until('the process died after the write', async () => {
      if (!died) await life.internal.trigger(life.internal.descriptors.get(w.ids.retired)!, handle as DocHandle<unknown>, true)
      return died > 0
    })
    await life.projector.stop()
    expect((await stored<Head>(target)).objects.o1?.description, 'the write is durable').toBe('late')
  }

  /** A life whose start reruns the owed pass by itself, dying after the write. */
  async function armed(w: Awaited<ReturnType<typeof rotated>>): Promise<Life> {
    const life = newLife()
    const start = life.projector.start.bind(life.projector)
    const find = life.repo.find.bind(life.repo)
    let started = false
    life.repo.find = (async (...args: Parameters<Repo['find']>) => {
      if (!started) { started = true; await start() }
      return find(...args)
    }) as Repo['find']
    expect(await owed(), 'control: its save left it owed').toContain(w.ids.retired)
    return life
  }

  /** Offline edit of one document, durable. */
  async function offlineEdit<T>(url: AutomergeUrl, edit: (doc: T) => void) {
    const repo = storageRepo()
    const handle = await repo.find<T>(url)
    handle.change(edit)
    await repo.flush()
  }

  it.each([['the same head', false], ['a head rotated since', true]])(
    'ORDER: a settled row whose value was not carried, stopped right after its write: a value put back is not undone (%s)', async (_name, rotates) => {
      const w = await rotated(false)
      await w.life.projector.stop()
      await savedUnseen(w.retired.url, (doc) => { doc.objects.o1!.description = 'late' })
      expect(await owed(), 'control: the row is settled').toEqual([])
      await deadAfterItsWrite(await boot(), w, w.ids.current)
      const offline = storageRepo()
      const head = await offline.find<Head>(w.current.url)
      head.change((doc) => { doc.objects.o1!.description = 'D0' })
      await offline.flush()
      if (rotates) {
        const meta = await offline.find<Meta>(w.meta.url)
        await rotateTo(meta, w.next)
        await offline.flush()
      }
      await boot()
      await still()
      expect((await served())?.description).toBe('D0')
    }, 60_000)

  it('ORDER: a dead pass that had written, then its own head reverted: later loads never write the old value over a newer one', async () => {
    const w = await rotated(false)
    await w.life.projector.stop()
    const offline = storageRepo()
    const retired = await offline.find<Head>(w.retired.url)
    retired.change((doc) => { doc.objects.o1!.description = 'late' })
    await offline.flush()
    await deadAfterItsWrite(await armed(w), w, w.ids.current)
    const again = storageRepo()
    const back = await again.find<Head>(w.retired.url)
    back.change((doc) => { doc.objects.o1!.description = 'D0' })
    await again.flush()
    const third = await boot()
    await still()
    // A colleague sets another value, then the late one again.
    const current = await third.repo.find<Head>(w.current.url)
    current.change((doc) => { doc.objects.o1!.description = 'X' })
    await still()
    current.change((doc) => { doc.objects.o1!.description = 'late' })
    await still()
    expect((await served())?.description, 'control').toBe('late')
    await third.projector.stop()
    const fourth = await boot()
    const handle = await fourth.repo.find<Head>(w.retired.url)
    await fourth.internal.trigger(fourth.internal.descriptors.get(w.ids.retired)!, handle as DocHandle<unknown>, true)
    await still()
    expect((await served())?.description).toBe('late')
  }, 60_000)

  it('ORDER: a head with NO queue row, stopped right after its write: the value a colleague put back is not undone', async () => {
    const w = await rotated(true)
    const untracked = new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 20 })
    const copy = await untracked.find<Head>(w.retired.url)
    copy.change((doc) => { doc.objects.o1!.description = 'late'; doc.writeBatchIds!.push('b-late') })
    await untracked.flush()
    await w.life.projector.stop()
    await db.pool.query(`DELETE FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [...key(), w.ids.retired])
    const second = await boot()
    const flush = second.repo.flush.bind(second.repo)
    let died = 0
    second.repo.flush = async (ids) => {
      await flush(ids)
      if (!died && ids?.includes(w.current.documentId)) {
        died += 1
        void second.projector.stop()
        throw new Error('process killed')
      }
    }
    const handle = await second.repo.find<Head>(w.retired.url)
    await until('the process died after the write', async () => {
      if (!died) await second.internal.trigger(second.internal.descriptors.get(w.ids.retired)!, handle as DocHandle<unknown>, true)
      return died > 0
    })
    await second.projector.stop()
    expect((await stored<Head>(w.ids.current)).objects.o1?.description, 'the write is durable').toBe('late')
    const offline = storageRepo()
    const head = await offline.find<Head>(w.current.url)
    head.change((doc) => { doc.objects.o1!.description = 'D0'; doc.writeBatchIds!.push('b-back') })
    await offline.flush()
    await boot()
    await still()
    expect((await served())?.description).toBe('D0')
  }, 60_000)

  it('ORDER: a note from before forwards advanced the base, its value carried since, then put back by a colleague', async () => {
    const w = await rotated(false)
    await w.life.projector.stop()
    // Forwards used not to advance the base: the retired head holds
    // a value its base lacks, although a later pass did carry it.
    await savedUnseen(w.retired.url, (doc) => { doc.objects.o1!.description = 'late' })
    const offline = storageRepo()
    const head = await offline.find<Head>(w.current.url)
    head.change((doc) => { doc.objects.o1 = { ...O1, description: 'late' } })
    await offline.flush()
    const second = await boot()
    await still()
    expect((await served())?.description, 'control: carried').toBe('late')
    const live = await second.repo.find<Head>(w.current.url)
    live.change((doc) => { doc.objects.o1!.description = 'D0' })
    await still()
    expect((await served())?.description, 'control: put back').toBe('D0')
    await second.projector.stop()
    await acknowledgeOverlayBatches(db.pool, WS, 'object', w.ids.current, [`legacy-object-${w.ids.retired}-0`], 'forwarding', 0, 0)
    await boot()
    await still()
    expect((await served())?.description).toBe('D0')
  }, 60_000)

  it('ORDER: written into a head rotated before its own pass, nothing put back: the late value is served', async () => {
    const w = await rotated(false)
    await w.life.projector.stop()
    await offlineEdit<Head>(w.retired.url, (doc) => { doc.objects.o1!.description = 'late' })
    await deadAfterItsWrite(await armed(w), w, w.ids.current)
    const offline = storageRepo()
    await rotateTo(await offline.find<Meta>(w.meta.url), w.next)
    await offline.flush()
    await boot()
    await still()
    expect((await served())?.description).toBe('late')
  }, 60_000)

  it('ORDER: the write landed and was projected, then the retired head is republished empty: a value put back stands', async () => {
    const w = await rotated(false)
    await w.life.projector.stop()
    await offlineEdit<Head>(w.retired.url, (doc) => { doc.objects.o1!.description = 'late' })
    await deadAfterItsWrite(await armed(w), w, w.ids.current)
    await offlineEdit<Head>(w.retired.url, (doc) => { delete doc.objects.o1 })
    // The current head's pass runs first: the write is proved landed.
    await db.pool.query(`UPDATE read_model_static_document_queue SET enqueued_at = now() + interval '1 hour'
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [...key(), w.ids.retired])
    const life = await boot()
    await still()
    expect((await served())?.description, 'control: the write landed').toBe('late')
    const head = await life.repo.find<Head>(w.current.url)
    head.change((doc) => { doc.objects.o1!.description = 'D0' })
    await still()
    expect((await served())?.description, 'control: put back').toBe('D0')
    await life.projector.stop()
    await offlineEdit<Head>(w.retired.url, (doc) => { doc.objects.o1 = { ...O1, description: 'late' } })
    await boot()
    await still()
    expect((await served())?.description).toBe('D0')
  }, 60_000)

  it('ORDER: the write never reached storage, the retired head is saved again: the late value is not lost', async () => {
    const w = await rotated(false)
    await w.life.projector.stop()
    await offlineEdit<Head>(w.retired.url, (doc) => { doc.objects.o1!.description = 'late' })
    const adapter = new PostgresStorageAdapter({ db: db.pool, trackStaticReadModel: true })
    let refused = 0
    const failing = new Proxy(adapter, { get(target, name) {
      const value = Reflect.get(target, name, target) as unknown
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        if (String(name).startsWith('save') && JSON.stringify(args[0]).includes(w.ids.current)) {
          refused += 1
          return Promise.reject(new Error('storage refused'))
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args)
      }
    } })
    const life = await boot(new Repo({ storage: failing, network: [], saveDebounceRate: 20 }))
    await until('the head changed in memory only', async () => refused > 0)
    const retired = await life.repo.find<Head>(w.retired.url)
    retired.change((doc) => { (doc as Record<string, unknown>).touchedAgain = true })
    await pause(2_500)
    await life.projector.stop()
    expect((await stored<Head>(w.ids.current)).objects.o1, 'control: never durable').toBeUndefined()
    await boot()
    await still()
    expect((await served())?.description).toBe('late')
  }, 60_000)

  // Left as it was: a rerun cannot always
  // tell a value never carried from one a colleague undid (the ORDER cases).
  it('NOT TAKEN UP: a settled head with a nested conflict, the current head moved, an ordinary stop', async () => {
    const w = await rotated(false, true)
    expect(await owed(), 'control: the retired head is settled').toEqual([])
    await passInterrupted(w.life, w.ids.retired, movedThenStopped(w))
    await w.life.projector.stop()
    const stuck = await open()
    expect(stuck.map((row) => row.document_id), 'the ledger names the head that moved').toEqual([w.ids.current])

    await boot()
    await still()
    expect(await open(), 'still stuck').toEqual(stuck)
    expect(await owed()).toEqual([])
    expect((await served())?.name).toBe('Before')
  }, 60_000)

  it('NOT TAKEN UP: a settled head with a nested conflict, the process dies there', async () => {
    const w = await rotated(false, true)
    await passInterrupted(w.life, w.ids.retired, () => { throw new Error('process killed') })
    await w.life.projector.stop()
    expect(await open()).toHaveLength(1)
    await boot()
    await still()
    expect(await open(), 'still stuck').toHaveLength(1)
    expect((await served())?.name).toBe('Before')
  }, 60_000)

  it('NOT TAKEN UP: a forward an earlier version left stuck, and a restart', async () => {
    const w = await rotated(false)
    await stuckByTheOldVersion(w)
    const offline = storageRepo()
    const next = await offline.find<Head>(w.next.url)
    next.change((doc) => { doc.objects.o1 = { ...O1, description: 'colleague' } })
    await offline.flush()
    await boot()
    await still()
    expect(await open(), 'still stuck').toHaveLength(1)
    expect((await served())?.description, 'what the colleague wrote is served').toBe('colleague')
  }, 60_000)

  it('NOT TAKEN UP: a head with no queue row, stopped before its write: its late value is not served', async () => {
    const w = await rotated(true)
    const untracked = new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 20 })
    const copy = await untracked.find<Head>(w.retired.url)
    copy.change((doc) => { doc.objects.o1!.description = 'late'; doc.writeBatchIds!.push('b-late') })
    await untracked.flush()
    await w.life.projector.stop()
    await db.pool.query(`DELETE FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [...key(), w.ids.retired])
    const second = await boot()
    await passInterrupted(second, w.ids.retired, () => { throw new Error('process killed') })
    await second.projector.stop()
    await boot()
    await still()
    expect((await served())?.description, 'the late value stays in its document').toBe('D0')
    expect((await stored<Head>(w.ids.retired)).objects.o1!.description).toBe('late')
    expect((await open()).map((row) => row.batch_id)).toEqual(['b-late'])
  }, 60_000)
})
