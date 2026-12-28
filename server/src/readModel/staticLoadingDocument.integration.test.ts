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

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle, type DocumentId, type StorageKey } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { setWorkspaceDocumentsRegistrationForTest } from '../rbac/docScope.js'
import { buildPromotionAllowList } from '../maintenance/promoteSummaryWorkspace.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { releaseUnavailableDocument } from './documentResolution.js'

/**
 * A static pass must not read a document its Repo has not finished loading.
 *
 * `scanResidentHandles` attaches every handle of the Repo's cache, and a
 * handle is in it from the first `find`, before its content. The ModelMeta's
 * pass then sampled `{}`, installed an empty overlay order, and the pending
 * pass of the write head found no row to write: the edit was acknowledged,
 * never served, and no later boot owed it.
 *
 * The load is HELD by a gate in the storage adapter, so the order is chosen
 * and not waited for; the scan is called as another workspace's ModelMeta pass
 * calls it. Real PostgreSQL storage and queue. Every scenario checks that the
 * pass did meet the loading document (`met`): without it a green means nothing.
 *
 * Isolated schema, TEST_DATABASE_URL; skips without a database.
 */
const connection = process.env.TEST_DATABASE_URL
const suite = describe.skipIf(!connection)
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type Head = { objects: Record<string, { id: string; name: string; type: string }>; writeBatchIds: string[] }
type Descriptor = { documentId: string; kind: string }
interface Internals {
  descriptors: Map<string, Descriptor>
  attachedWorkspaces: Map<string, unknown>
  loadDeferrals: Map<string, unknown>
  overlayState: Map<string, unknown>
  scanResidentHandles(): void
  noteLoadDeferralsOverdue(now?: number): void
  passBusy(documentId: string): boolean
  trigger(descriptor: Descriptor, handle: DocHandle<unknown>): unknown
  project(descriptor: Descriptor, handle: DocHandle<unknown>): Promise<void>
  projectMeta(...args: unknown[]): Promise<void>
  watchTimer: unknown
  storedChunksReader: unknown
}

class GatedStorage extends PostgresStorageAdapter {
  private readonly gates = new Map<string, { wait: Promise<void>; open: () => void }>()
  hold(documentId: string): () => void {
    let open = () => {}
    const wait = new Promise<void>((resolve) => { open = resolve })
    this.gates.set(documentId, { wait, open })
    return open
  }
  private readonly failures = new Map<string, number>()
  /** The next `times` reads of the document throw: a SQL error. */
  fail(documentId: string, times = 1): void { this.failures.set(documentId, times) }
  readonly reads: string[] = []
  openAll(): void { for (const gate of this.gates.values()) gate.open() }
  override async loadRange(prefix: StorageKey) {
    await this.gates.get(String(prefix[0]))?.wait
    this.reads.push(String(prefix[0]))
    const left = this.failures.get(String(prefix[0])) ?? 0
    this.failures.set(String(prefix[0]), left - 1)
    if (left > 0) throw new Error('storage read failed')
    return super.loadRange(prefix)
  }
}

suite('a static pass never reads a document still loading', () => {
  let db: IsolatedSchemaDb
  let serial = 0
  let key: [string, string] = ['', '']
  let cleanups: Array<() => Promise<void> | void> = []

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(connection!, 'static_loading_doc')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query(`CREATE TABLE versions (id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, label TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB)`)
  })
  afterAll(async () => { await settle(200); await db?.teardown() })
  const nextKey = () => {
    serial += 1
    key = [`ls-loading-${serial}`, `v${serial}`]
  }
  beforeEach(() => {
    nextKey()
    cleanups = [setWorkspaceDocumentsRegistrationForTest(async ({ documentIds }) => (
      { claimed: documentIds, alreadyOurs: [], foreign: [], missingVersion: false }))]
  })
  afterEach(async () => { for (const cleanup of cleanups.reverse()) await cleanup() })

  async function until(what: string, ok: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!(await ok())) {
      if (Date.now() > deadline) throw new Error(`not reached: ${what}`)
      await settle(20)
    }
  }
  const served = async (id: string, of = key) => (await db.pool.query<{ name: string }>(
    `SELECT data->>'name' AS name FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`, [...of, id])).rows[0]?.name
  const owed = async (documentId: string) => (await db.pool.query<{ owed: boolean }>(
    `SELECT revision > projected_revision AS owed FROM read_model_static_document_queue WHERE document_id = $1`, [documentId])).rows[0]?.owed
  const ackOf = async (batchId: string) => (await db.pool.query<{ status: string }>(
    `SELECT status FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2 AND batch_id = $3`, [...key, batchId])).rows[0]?.status

  function newProcess(owns: (landscapeId: string) => boolean = () => true) {
    const storage = new GatedStorage({ db: db.pool, trackStaticReadModel: true })
    const repo = new Repo({ storage, network: [], saveDebounceRate: 20 })
    const statik = new StaticDeltaProjector(repo, db.pool, 250, 300, (workspace) => owns(workspace.landscapeId), undefined, undefined, undefined, undefined,
      3_600_000, 3_600_000)
    const internals = statik as unknown as Internals
    // Its own reads meet the same gates and failures as the Repo's.
    internals.storedChunksReader = storage
    /** Kinds of the passes started on a document the query does not call loaded. */
    const met: string[] = []
    const project = internals.project
    internals.project = function (descriptor, handle) {
      const state = repo.synchronizer.docSynchronizers[handle.documentId]?.query.peek()
      if (state?.state !== 'ready' || state.sources.storage === 'pending') met.push(descriptor.kind)
      return project.call(this, descriptor, handle)
    }
    cleanups.push(async () => { storage.openAll(); await statik.stop() })
    return { storage, repo, statik, internals, met }
  }
  type Process = ReturnType<typeof newProcess>
  const queryOf = (process: Process, documentId: string) =>
    process.repo.synchronizer.docSynchronizers[documentId as DocumentId]?.query

  /** A promoted static workspace with a running projector; without
   * `headed`, its ModelMeta names no object overlay. */
  async function runningWorkspace(headed = true) {
    // Its own workspace only: an earlier one's edit must stay owed.
    const own = key[0]
    const first = newProcess((landscapeId) => landscapeId === own)
    const { repo } = first
    const base = repo.create({ objects: { c: { id: 'c', name: 'Base C', type: 'system' } } })
    const H = repo.create<Head>({ objects: { h: { id: 'h', name: 'Head H', type: 'system' } }, writeBatchIds: [] })
    const connHead = repo.create({ connections: {}, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      objectShardUrls: [base.url], connectionShardUrls: [],
      ...(headed ? { editsObjectShardUrl: H.url, editsObjectShardUrls: [H.url] } : { editsObjectShardUrls: [] }),
      editsConnectionShardUrl: connHead.url, editsConnectionShardUrls: [connHead.url], groups: {},
    })
    const writeHead = repo.create({ diagrams: {} })
    const root = repo.create<Record<string, unknown>>({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [], registryWriteUrl: writeHead.url })
    await repo.flush()
    await db.pool.query(`INSERT INTO versions VALUES ($1, $2, 'v', $3)`, [key[1], key[0], root.url])
    for (const handle of [base, H, connHead, meta, writeHead, root]) {
      await db.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)',
        [String(handle.documentId), ...key])
    }
    const { entries } = buildPromotionAllowList({
      rootUrl: root.url, root: root.doc(), modelMeta: meta.doc(), registries: [], writeHeadUrl: writeHead.url, diagramDocUrls: new Map(),
    } as unknown as Parameters<typeof buildPromotionAllowList>[0])
    await db.pool.query(`INSERT INTO read_model_projection_state (landscape_id, version_id, write_fence)
      VALUES ($1, $2, 'lifecycle:promote:under-test')`, key)
    await markStaticReadModelWorkspace(db.pool, { landscapeId: key[0], versionId: key[1] }, 'promoted', entries as never)
    await first.statik.start()
    return { first, repo, H, meta }
  }

  /** A static workspace whose head H is projected, then one edit saved in H
   * while no projector runs: what any restart can find owed. */
  async function workspaceWithAnOwedEdit() {
    const { first, repo, H, meta } = await runningWorkspace()
    H.change((doc) => { doc.objects.h!.name = 'Head H, projected' })
    await repo.flush([H.documentId])
    await until('control: H is projected by the first process', async () => (await served('h')) === 'Head H, projected')
    const before = A.clone(H.doc() as A.Doc<Head>)
    const metaCopy = A.clone(meta.doc() as A.Doc<Record<string, unknown>>)
    await first.statik.stop()
    H.change((doc) => { doc.objects.n = { id: 'n', name: 'Edited', type: 'system' }; doc.writeBatchIds.push('late') })
    await repo.flush([H.documentId])
    expect(await owed(String(H.documentId)), 'control: the edit is owed').toBe(true)
    expect(await served('n'), 'control: and not served yet').toBeUndefined()
    return { headId: String(H.documentId), headUrl: H.url, metaId: String(meta.documentId), before, metaCopy }
  }
  type World = Awaited<ReturnType<typeof workspaceWithAnOwedEdit>>

  /** A new process whose ModelMeta load is held, scanned meanwhile. Returns
   * once the ModelMeta's pass has met it and ended. */
  async function bootedWhileMetaLoads(w: World) {
    const next = newProcess()
    const release = next.storage.hold(w.metaId)
    const starting = next.statik.start()
    await until('the hydration asked for the ModelMeta', () => (
      next.internals.attachedWorkspaces.size > 0 && queryOf(next, w.metaId) !== undefined))
    next.internals.scanResidentHandles()
    await until('the ModelMeta pass ended', () => next.met.includes('model-meta') && !next.internals.passBusy(w.metaId))
    return { next, release, starting }
  }
  /** The owed pass of H, on its loaded handle, as the durable recovery starts it. */
  async function runOwedPassOf(next: Process, w: World) {
    const H = await next.repo.find(w.headUrl as AutomergeUrl)
    next.internals.scanResidentHandles()
    next.internals.trigger(next.internals.descriptors.get(w.headId)!, H as DocHandle<unknown>)
    await until('the pass of H ended', () => !next.internals.passBusy(w.headId))
  }

  it('RED/GREEN: an edit owed at boot is served, though the scan met the ModelMeta loading', async () => {
    const w = await workspaceWithAnOwedEdit()
    const { next, release, starting } = await bootedWhileMetaLoads(w)
    await runOwedPassOf(next, w)
    // Read now, judged last: on the unfixed code the loss is the message.
    const acknowledgedEarly = await ackOf('late')
    release()
    await starting
    await until('H is caught up', async () => (await owed(w.headId)) === false)
    expect(await served('n'), 'the edit is served').toBe('Edited')
    expect(acknowledgedEarly, 'nothing is acknowledged against a ModelMeta nobody has read').toBeUndefined()
    expect(await ackOf('late')).toBe('projected')
    expect(next.internals.loadDeferrals.size, 'no deferral outlives its load').toBe(0)
  }, 40_000)

  it('CONTROL: the same boot with no scan during the load', async () => {
    const w = await workspaceWithAnOwedEdit()
    const next = newProcess()
    await next.statik.start()
    await until('H is caught up', async () => (await owed(w.headId)) === false)
    expect(await served('n')).toBe('Edited')
  }, 40_000)

  it('PARTIAL: a head a peer filled first with an older copy is not acknowledged before its storage is read', async () => {
    const w = await workspaceWithAnOwedEdit()
    const next = newProcess()
    const release = next.storage.hold(w.headId)
    next.repo.findWithProgress(w.headUrl as AutomergeUrl)
    const query = queryOf(next, w.headId)!
    // What a sync message does (`DocSynchronizer`): the handle's own update.
    query.handle.update((doc) => A.merge(doc, A.clone(w.before) as never))
    expect(query.peek(), 'control: ready, its storage still pending').toMatchObject({ state: 'ready', sources: { storage: 'pending' } })
    const starting = next.statik.start()
    await until('the owed pass met the half-loaded head', () => next.met.includes('object-overlay') && !next.internals.passBusy(w.headId))
    expect(await owed(w.headId), 'the revision the pass did not read stays owed').toBe(true)
    release()
    await starting
    await until('H is caught up', async () => (await owed(w.headId)) === false)
    expect(await served('n')).toBe('Edited')
  }, 40_000)

  it('WAKE: a storage that adds nothing to what a peer delivered still ends the wait', async () => {
    const w = await workspaceWithAnOwedEdit()
    const next = newProcess()
    const release = next.storage.hold(w.metaId)
    next.repo.findWithProgress(`automerge:${w.metaId}` as AutomergeUrl)
    const meta = queryOf(next, w.metaId)!.handle
    meta.update((doc) => A.merge(doc, A.clone(w.metaCopy) as never))
    const changes = vi.fn()
    meta.on('change', changes)
    await next.statik.start()
    expect(next.met, 'control: the pass met it before its storage').toContain('model-meta')
    expect(await owed(w.headId)).toBe(true)
    release()
    await until('H is caught up', async () => (await owed(w.headId)) === false)
    expect(await served('n')).toBe('Edited')
    expect(changes, 'control: the load emitted no change').not.toHaveBeenCalled()
  }, 40_000)

  it('LIVENESS: a load that never settles is said, blocks no other workspace, and leaves nothing after stop', async () => {
    const stuck = await workspaceWithAnOwedEdit()
    const stuckKey = key
    nextKey()
    const healthy = await workspaceWithAnOwedEdit()
    const { next } = await bootedWhileMetaLoads(stuck)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const said = () => warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('static_load_deferred'))
      next.internals.noteLoadDeferralsOverdue(Date.now() + 25_000)
      expect(said(), 'an ordinary load says nothing').toEqual([])
      next.internals.noteLoadDeferralsOverdue(Date.now() + 31_000)
      next.internals.noteLoadDeferralsOverdue(Date.now() + 32_000)
      expect(said(), 'said once per interval').toHaveLength(1)
      expect(JSON.parse(said()[0]!)).toMatchObject({
        event: 'read_model.static_load_deferred', documentId: stuck.metaId, kind: 'model-meta',
        workspace: stuckKey.join('/'), query: 'loading', sources: { storage: 'pending' },
      })
    } finally { warn.mockRestore() }
    // `start()` hydrates one control document after the other and is still
    // waiting for the stuck one; the other workspace's is loaded by its users.
    await next.repo.find(`automerge:${healthy.metaId}` as AutomergeUrl)
    await runOwedPassOf(next, healthy)
    await until('the healthy workspace is served meanwhile', async () => (await served('n')) === 'Edited', 30_000)
    expect(await owed(stuck.headId), 'the stuck one stays owed').toBe(true)
    expect(await served('n', stuckKey)).toBeUndefined()
    await next.statik.stop()
    expect(next.internals.loadDeferrals.size).toBe(0)
  }, 80_000)

  it('ABSENT: a ModelMeta no storage has yet is projected when it arrives', async () => {
    const w = await workspaceWithAnOwedEdit()
    const { rowCount } = await db.pool.query('DELETE FROM automerge_storage WHERE key LIKE $1', [`%${w.metaId}%`])
    expect(rowCount, 'control: the ModelMeta was stored').toBeGreaterThan(0)
    const next = newProcess()
    const starting = next.statik.start()
    await until('the ModelMeta pass met nothing', () => {
      next.internals.scanResidentHandles()
      return next.met.includes('model-meta')
    })
    await starting
    expect(await owed(w.headId), 'nothing is acknowledged without a ModelMeta').toBe(true)
    // The resolver releases an unavailable document from the Repo: a peer
    // that brings it opens a new query, which the scan attaches.
    next.repo.findWithProgress(`automerge:${w.metaId}` as AutomergeUrl)
    queryOf(next, w.metaId)!.handle.update((doc) => A.merge(doc, A.clone(w.metaCopy) as never))
    await until('H is caught up', async () => (await owed(w.headId)) === false)
    expect(await served('n')).toBe('Edited')
  }, 40_000)

  /** A process where the first read of the ModelMeta threw, `failures` times
   * in all, and a peer has delivered an older copy since. */
  async function bootedAfterAFailedRead(w: World, failures: number) {
    const next = newProcess()
    next.storage.fail(w.metaId, failures)
    // automerge-repo catches nothing there; production logs it and lives on.
    const listeners = process.listeners('unhandledRejection')
    process.removeAllListeners('unhandledRejection')
    const thrown: string[] = []
    process.on('unhandledRejection', (reason) => { thrown.push(String(reason)) })
    try {
      next.repo.findWithProgress(`automerge:${w.metaId}` as AutomergeUrl)
      await until('control: the read threw', () => thrown.length > 0)
    } finally {
      process.removeAllListeners('unhandledRejection')
      for (const listener of listeners) process.on('unhandledRejection', listener)
    }
    expect(thrown).toEqual(['Error: storage read failed'])
    const meta = queryOf(next, w.metaId)!.handle as DocHandle<Record<string, unknown>>
    meta.update((doc) => A.merge(doc, A.clone(w.metaCopy) as never))
    await next.statik.start()
    expect(queryOf(next, w.metaId)!.peek(), 'control: ready, its storage pending for good')
      .toMatchObject({ state: 'ready', sources: { storage: 'pending' } })
    expect(await owed(w.headId)).toBe(true)
    return next
  }
  const readsOf = (process: Process, documentId: string) => process.storage.reads.filter((id) => id === documentId).length

  it('READ FAILED: a ModelMeta whose storage read threw, filled by a peer since, is read again and projected; a lasting failure is said each time', async () => {
    const w = await workspaceWithAnOwedEdit()
    const next = await bootedAfterAFailedRead(w, 3)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const said = () => warn.mock.calls.filter(([line]) => String(line).includes('static_load_deferred')).length
      const failed = () => error.mock.calls.filter(([line]) => String(line).includes('could not be read again')).length
      for (const round of [1, 2]) {
        next.internals.noteLoadDeferralsOverdue(Date.now() + round * 61_000)
        await until('the read failed again', () => failed() === round)
        expect(said(), 'the wait is said each minute').toBe(round)
        expect(await owed(w.headId), 'nothing is acknowledged meanwhile').toBe(true)
      }
      next.internals.noteLoadDeferralsOverdue(Date.now() + 3 * 61_000)
      await until('H is caught up', async () => (await owed(w.headId)) === false)
    } finally { warn.mockRestore(); error.mockRestore() }
    expect(await served('n')).toBe('Edited')
    expect(next.internals.loadDeferrals.size).toBe(0)
  }, 40_000)

  /** Written by another process: what this one's storage holds and no peer. */
  async function storedOnlyInStorage(w: World) {
    const newer = A.change(A.clone(w.metaCopy), (doc) => { doc.groups = { late: { id: 'late', name: 'Late group', objectIds: [] } } })
    const other = newProcess(() => false)
    const theirs = await other.repo.find<Record<string, unknown>>(`automerge:${w.metaId}` as AutomergeUrl)
    theirs.update((doc) => A.merge(doc, newer as never))
    await other.repo.flush([theirs.documentId])
    return A.getHeads(newer)
  }
  const chunksOf = async (documentId: string) => (await db.pool.query<{ key: string; data: Buffer }>(
    `SELECT key, data FROM automerge_storage WHERE key LIKE $1 ORDER BY key`, [`${documentId}/%`])).rows
    .filter((row) => /\/(snapshot|incremental)\//.test(row.key))
  const coldCopy = async (documentId: string) => (await newProcess(() => false).repo
    .find<Record<string, unknown>>(`automerge:${documentId}` as AutomergeUrl)).doc() as A.Doc<Record<string, unknown>>

  it('READ FAILED, the peer\'s copy OLDER than the storage: the pass reads what the storage holds, and so does the next save', async () => {
    const w = await workspaceWithAnOwedEdit()
    const next = await bootedAfterAFailedRead(w, 1)
    const heads = await storedOnlyInStorage(w)
    const meta = queryOf(next, w.metaId)!.handle
    expect(A.hasHeads(meta.doc() as A.Doc<unknown>, heads), 'control: the handle lacks them').toBe(false)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try { next.internals.noteLoadDeferralsOverdue(Date.now() + 31_000) } finally { warn.mockRestore() }
    await until('H is caught up', async () => (await owed(w.headId)) === false)
    expect(await served('n')).toBe('Edited')
    expect(A.hasHeads(meta.doc() as A.Doc<unknown>, heads), 'merged').toBe(true)
    meta.change((doc) => { (doc as Record<string, unknown>).after = 'an edit' })
    await next.repo.flush([meta.documentId])
    expect(A.hasHeads(await coldCopy(w.metaId), heads), 'the storage never goes back').toBe(true)
  }, 40_000)

  it('READ FAILED, then stored chunks that are not a whole document: still deferred, said, nothing erased', async () => {
    const w = await workspaceWithAnOwedEdit()
    const next = await bootedAfterAFailedRead(w, 1)
    // One change whose dependency no chunk holds.
    const one = A.change(A.clone(w.metaCopy), (doc) => { doc.x = 1 })
    const two = A.change(A.clone(one), (doc) => { doc.x = 2 })
    await db.pool.query('INSERT INTO automerge_storage (key, data) VALUES ($1, $2)',
      [`${w.metaId}/incremental/${'ab'.repeat(32)}`, Buffer.from(A.saveSince(two, A.getHeads(one)))])
    const before = await chunksOf(w.metaId)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      next.internals.noteLoadDeferralsOverdue(Date.now() + 31_000)
      await until('said', () => error.mock.calls.some(([line]) => String(line).includes('could not be read again')))
    } finally { warn.mockRestore(); error.mockRestore() }
    await settle(200)
    expect(next.internals.loadDeferrals.size, 'still deferred').toBe(1)
    expect(await owed(w.headId), 'nothing is acknowledged').toBe(true)
    expect(await chunksOf(w.metaId)).toEqual(expect.arrayContaining(before))
  }, 40_000)

  for (const [how, end] of [
    ['the projector stops', async (process: Process) => { await process.statik.stop() }],
    ['the workspace is released', async (process: Process) => {
      process.statik.release({ landscapeId: key[0], versionId: key[1] })
    }],
  ] as const) {
    it(`READ FAILED, then ${how} while the storage is read again: nothing stored is lost, no read and no pass after`, async () => {
      const w = await workspaceWithAnOwedEdit()
      const next = await bootedAfterAFailedRead(w, 1)
      const meta = queryOf(next, w.metaId)!.handle
      // What the storage alone holds. Read by the Repo's own `loadDoc` and then
      // dropped, the next save compacted it away (executed).
      const heads = await storedOnlyInStorage(w)
      const release = next.storage.hold(w.metaId)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try { next.internals.noteLoadDeferralsOverdue(Date.now() + 31_000) } finally { warn.mockRestore() }
      await end(next)
      expect(next.internals.loadDeferrals.size).toBe(0)
      const reads = readsOf(next, w.metaId)
      release()
      await until('control: the read ended', () => readsOf(next, w.metaId) > reads)
      const after = readsOf(next, w.metaId)
      next.internals.noteLoadDeferralsOverdue(Date.now() + 200_000)
      await settle(300)
      expect(readsOf(next, w.metaId), 'no read after the end').toBe(after)
      // The shutdown's flush, or a later edit's save.
      meta.change((doc) => { (doc as Record<string, unknown>).after = 'the end' })
      await next.repo.flush([meta.documentId])
      expect(A.hasHeads(await coldCopy(w.metaId), heads), 'the storage keeps what it alone held').toBe(true)
      await until('no pass is left', () => !next.internals.passBusy(w.metaId))
      if (how === 'the projector stops') expect(next.internals.watchTimer).toBeNull()
    }, 40_000)
  }

  /** As an import publishes a segment: named in the ModelMeta, then registered
   * and queued. The ModelMeta's pass is held, so the segment's runs first. */
  async function publishSegment(w: Awaited<ReturnType<typeof runningWorkspace>>, name: boolean, onHeld = () => {}) {
    let open = () => {}
    const gate = new Promise<void>((resolve) => { open = resolve })
    cleanups.push(() => open())
    const { internals } = w.first
    // Else the hold below takes the boot's own pass, and no order is known yet.
    await until('control: the first ModelMeta pass ended', () => internals.overlayState.size > 0)
    const projectMeta = internals.projectMeta
    let heldPasses = 0
    internals.projectMeta = async function (...args) { heldPasses += 1; await gate; return projectMeta.apply(this, args) }
    const S = w.repo.create<Head>({ objects: { s: { id: 's', name: 'Imported', type: 'system' } }, writeBatchIds: ['import'] })
    const nameIt = () => w.meta.change((doc) => {
      doc.editsObjectShardUrl = S.url
      ;(doc.editsObjectShardUrls as string[]).push(S.url)
    })
    if (name) nameIt()
    await w.repo.flush([S.documentId, w.meta.documentId])
    if (name) await until('the ModelMeta pass is held', () => heldPasses > 0)
    onHeld()
    const id = String(S.documentId)
    await db.pool.query(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'object-overlay')`, [...key, id])
    await db.pool.query(`INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision, enqueued_at)
      VALUES ($1, $2, $3, 1, 0, now()) ON CONFLICT DO NOTHING`, [...key, id])
    let passes = 0
    const project = internals.project
    internals.project = async function (descriptor, handle) {
      await project.call(this, descriptor, handle)
      if (descriptor.documentId === id) passes += 1
    }
    await until('the recovery ran the pass of the segment', () => passes > 0, 20_000)
    return { id, open, nameIt, passes: () => passes }
  }
  for (const headed of [false, true]) {
    it(`ORDER, ${headed ? 'beside a current head' : 'the first segment'}: a segment whose pass runs before the ModelMeta's is not acknowledged`, async () => {
      const w = await runningWorkspace(headed)
      const segment = await publishSegment(w, true)
      const early = { owed: await owed(segment.id), ack: await ackOf('import') }
      segment.open()
      await until('the segment is caught up', async () => (await owed(segment.id)) === false)
      await settle(500)
      expect(await served('s'), 'the segment is served').toBe('Imported')
      expect(early).toEqual({ owed: true, ack: undefined })
      expect(await ackOf('import')).toBe('projected')
    }, 60_000)
  }

  it('ORDER, beside a current head, the ModelMeta unreadable at that moment: not acknowledged either', async () => {
    const w = await runningWorkspace(true)
    const internals = w.first.internals as Internals & { contentLoaded(handle: DocHandle<unknown>): boolean }
    const contentLoaded = internals.contentLoaded
    let unreadable = false
    let asked = 0
    internals.contentLoaded = function (handle) {
      if (!unreadable || String(handle.documentId) !== String(w.meta.documentId)) return contentLoaded.call(this, handle)
      asked += 1
      return false
    }
    const segment = await publishSegment(w, true, () => { unreadable = true })
    await until('control: the segment\'s pass asked for it, and ended', () => asked > 0 && !internals.passBusy(segment.id))
    expect({ owed: await owed(segment.id), ack: await ackOf('import') }).toEqual({ owed: true, ack: undefined })
    unreadable = false
    segment.open()
    await until('the segment is caught up', async () => (await owed(segment.id)) === false)
    await until('the segment is served', async () => (await served('s')) === 'Imported')
    expect(await ackOf('import')).toBe('projected')
  }, 60_000)

  it('ORDER: a segment no ModelMeta names yet, with no current head, waits without spinning and is served once named', async () => {
    const w = await runningWorkspace(false)
    const segment = await publishSegment(w, false)
    segment.open()
    const passes = segment.passes()
    await settle(1_500)
    expect(await owed(segment.id)).toBe(true)
    expect(segment.passes() - passes, 'one pass per recovery tick at most').toBeLessThanOrEqual(7)
    segment.nameIt()
    await until('the segment is caught up', async () => (await owed(segment.id)) === false)
    expect(await served('s')).toBe('Imported')
  }, 60_000)

  it('ORDER, control: an orphan beside a current head is settled as before, a conflict', async () => {
    const w = await runningWorkspace(true)
    const segment = await publishSegment(w, false)
    segment.open()
    await until('the orphan is settled', async () => (await owed(segment.id)) === false)
    expect(await ackOf('import')).toBe('conflict')
  }, 60_000)

  describe('each condition, alone', () => {
    type D = Record<string, unknown>
    const url = (id: string) => `automerge:${id}` as AutomergeUrl
    beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}) })
    afterEach(() => { vi.restoreAllMocks() })
    type X = Internals & { listened: Map<string, unknown>; overlaysAwaitingMeta: Map<string, Map<string, number>>; overlayState: Map<string, unknown>
      deferUntilLoaded(d: Descriptor, h: DocHandle<unknown>): void; reloadTimer: NodeJS.Timeout | null }
    const x = (p: Process) => p.internals as unknown as X
    const noTicks = (p: Process) => { (p.statik as unknown as { descriptorReloadMs: number }).descriptorReloadMs = 3_600_000 }
    async function heldMeta(w: World, tweak: (process: Process) => void = () => {}) {
      const next = newProcess(); tweak(next)
      const release = next.storage.hold(w.metaId)
      next.repo.findWithProgress(url(w.metaId))
      const handle = queryOf(next, w.metaId)!.handle as DocHandle<D>
      handle.update((doc) => A.merge(doc, A.clone(w.metaCopy) as never))
      await next.statik.start()
      await until('deferred', () => { next.internals.scanResidentHandles(); return next.internals.loadDeferrals.has(w.metaId) })
      return { next, release, handle }
    }
    const due = (next: Process, round = 1) => next.internals.noteLoadDeferralsOverdue(Date.now() + round * 61_000)

    it('OVERDUE: the watch timer asks for it', async () => {
      const w = await workspaceWithAnOwedEdit()
      let calls = 0
      await heldMeta(w, (p) => { (p.statik as unknown as { passWatchCheckMs: number }).passWatchCheckMs = 20; p.internals.noteLoadDeferralsOverdue = () => { calls += 1 } })
      await settle(200)
      expect(calls).toBeGreaterThan(0)
    }, 40_000)
    it('UNDECODABLE: a truncated chunk leaves the document deferred and owed, over several recovery ticks', async () => {
      const w = await workspaceWithAnOwedEdit()
      const { next } = await heldMeta(w)
      next.internals.storedChunksReader = new PostgresStorageAdapter({ db: db.pool, durableHeadsMemo: null })
      const doc = A.clone(w.metaCopy); const two = A.change(doc, (d) => { d.x = 'y'.repeat(300) })
      const bytes = A.saveSince(two, A.getHeads(w.metaCopy))
      await db.pool.query('INSERT INTO automerge_storage (key, data) VALUES ($1, $2)', [`${w.metaId}/incremental/${'cd'.repeat(32)}`, Buffer.from(bytes.subarray(0, bytes.length - 5))])
      due(next)
      await until('control: the read was tried, and refused', () => (
        vi.mocked(console.error).mock.calls.some(([line]) => String(line).includes(`${w.metaId} could not be read again`))))
      await settle(1_500)
      expect(next.internals.loadDeferrals.size).toBe(1)
      expect(await owed(w.headId)).toBe(true)
      expect(await ackOf('late')).toBeUndefined()
    }, 40_000)
    it('WAKE: with no recovery tick, the end of the load alone runs the pass', async () => {
      const w = await workspaceWithAnOwedEdit()
      const { release } = await heldMeta(w, noTicks)
      release()
      await until('H caught up', async () => (await owed(w.headId)) === false, 4_000)
    }, 40_000)
    it('WAKE: with no recovery tick, a reread that adds nothing runs the pass', async () => {
      const w = await workspaceWithAnOwedEdit()
      const { next } = await heldMeta(w, noTicks)
      next.internals.storedChunksReader = new PostgresStorageAdapter({ db: db.pool, durableHeadsMemo: null })
      due(next)
      await until('H caught up', async () => (await owed(w.headId)) === false, 4_000)
    }, 40_000)
    it('REREAD: a read that hangs is not joined by another', async () => {
      const w = await workspaceWithAnOwedEdit()
      const { next } = await heldMeta(w)
      let n = 0
      next.internals.storedChunksReader = { loadRange: () => { n += 1; return new Promise(() => {}) } }
      for (let r = 1; r < 5; r += 1) due(next, r)
      expect(n).toBe(1)
    }, 40_000)
    it('REREAD: a peer edit the storage lacks survives the merge', async () => {
      const w = await workspaceWithAnOwedEdit()
      const { next, handle } = await heldMeta(w)
      next.internals.storedChunksReader = new PostgresStorageAdapter({ db: db.pool, durableHeadsMemo: null })
      const reader = next.internals.storedChunksReader as PostgresStorageAdapter
      const real = reader.loadRange.bind(reader)
      reader.loadRange = async (p) => { const r = await real(p); handle.update((d) => A.merge(d, A.change(A.clone(d) as A.Doc<D>, (e) => { e.peer = 'x' }) as never)); return r }
      due(next)
      await until('H caught up', async () => (await owed(w.headId)) === false)
      expect((handle.doc() as D).peer).toBe('x')
    }, 40_000)
    it('DEFERRAL: a pass resumed after stop leaves none', async () => {
      const w = await workspaceWithAnOwedEdit()
      const { next, handle } = await heldMeta(w)
      const d = next.internals.descriptors.get(w.metaId)!
      await next.statik.stop()
      x(next).deferUntilLoaded(d, handle)
      expect(next.internals.loadDeferrals.size).toBe(0)
    }, 40_000)
    it('DEFERRAL: its age is that of its first pass', async () => {
      const w = await workspaceWithAnOwedEdit()
      const { next, handle } = await heldMeta(w)
      const since = (next.internals.loadDeferrals.get(w.metaId) as { since: number }).since
      await settle(30)
      x(next).deferUntilLoaded(next.internals.descriptors.get(w.metaId)!, handle)
      expect((next.internals.loadDeferrals.get(w.metaId) as { since: number }).since).toBe(since)
    }, 40_000)
    it('DEFERRAL: the pass of a new handle ends the wait of the replaced one, unsubscribed', async () => {
      const w = await workspaceWithAnOwedEdit()
      const { next, release, handle } = await heldMeta(w)
      const def = next.internals.loadDeferrals.get(w.metaId) as { unsubscribe: () => void }
      const real = def.unsubscribe; let left = 0
      def.unsubscribe = () => { left += 1; real() }
      await next.repo.removeFromCache(w.metaId as DocumentId)
      const again = next.repo.find(url(w.metaId))
      release()
      expect((await again) === handle).toBe(false)
      next.internals.scanResidentHandles()
      await until('H caught up', async () => (await owed(w.headId)) === false)
      expect(next.internals.loadDeferrals.size).toBe(0)
      expect(left).toBe(1)
    }, 40_000)
    async function publishUnnamed(w: Awaited<ReturnType<typeof runningWorkspace>>, objects: Head['objects']) {
      await until('ModelMeta state', () => x(w.first).overlayState.size > 0)
      const S = w.repo.create<Head>({ objects, writeBatchIds: ['import'] })
      await w.repo.flush([S.documentId])
      const id = String(S.documentId)
      await db.pool.query(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'object-overlay')`, [...key, id])
      await db.pool.query(`INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision, enqueued_at)
        VALUES ($1, $2, $3, 1, 0, now()) ON CONFLICT DO NOTHING`, [...key, id])
      return { S, id }
    }
    it('ORDER: an EMPTY segment nobody names, with no current head, is settled and not owed for ever', async () => {
      const w = await runningWorkspace(false)
      const { id } = await publishUnnamed(w, {})
      await until('settled', async () => (await owed(id)) === false, 5_000)
    }, 40_000)
    it('ORDER: once ordered, the segment leaves the waiting gauge', async () => {
      const w = await runningWorkspace(false)
      const { S } = await publishUnnamed(w, { s: { id: 's', name: 'S', type: 'system' } })
      const waiting = () => [...x(w.first).overlaysAwaitingMeta.values()].reduce((n, m) => n + m.size, 0)
      await until('waits', () => waiting() === 1)
      w.meta.change((doc) => { doc.editsObjectShardUrl = S.url; (doc.editsObjectShardUrls as string[]).push(S.url) })
      await until('served', async () => (await served('s')) === 'S')
      await settle(500)
      expect(waiting()).toBe(0)
    }, 40_000)
    it('GUARD: unavailable, dropped empty and dropped with content are told apart', async () => {
      const w = await workspaceWithAnOwedEdit()
      const next = newProcess()
      const I = next.internals as unknown as { contentLoaded(h: DocHandle<unknown>): boolean }
      const none = `automerge:${new Repo({ network: [] }).create({}).documentId}` as AutomergeUrl
      next.repo.findWithProgress(none)
      const id = none.slice(10)
      await until('unavailable', () => queryOf(next, id)?.peek().state === 'unavailable')
      const empty = queryOf(next, id)!.handle
      expect(I.contentLoaded(empty), 'unavailable').toBe(false)
      await next.repo.removeFromCache(id as DocumentId)
      expect(I.contentLoaded(empty), 'dropped, empty').toBe(false)
      const full = await next.repo.find(w.headUrl as AutomergeUrl)
      await next.repo.removeFromCache(w.headId as DocumentId)
      expect(I.contentLoaded(full as never), 'dropped, with content').toBe(true)
    }, 40_000)
    it('DEFERRAL: a handle the Repo dropped is not deferred', async () => {
      const w = await workspaceWithAnOwedEdit()
      const { next, handle } = await heldMeta(w)
      await next.repo.removeFromCache(w.metaId as DocumentId)
      next.internals.loadDeferrals.clear()
      next.repo.findWithProgress(url(w.metaId))
      x(next).deferUntilLoaded(next.internals.descriptors.get(w.metaId)!, handle)
      expect(next.internals.loadDeferrals.size).toBe(0)
    }, 40_000)
    for (const loaded of [false, true]) it(`DEFERRAL: a replaced handle's wait is unsubscribed, the new one ${loaded ? 'loaded' : 'still loading'}`, async () => {
      const w = await workspaceWithAnOwedEdit()
      const { next, handle } = await heldMeta(w, noTicks)
      const repo = next.repo as unknown as { off(e: string, f: unknown): void }
      repo.off('document', (next.internals as unknown as { onDocument: unknown }).onDocument)
      clearInterval((next.internals as unknown as { scanTimer: NodeJS.Timeout }).scanTimer)
      const def = next.internals.loadDeferrals.get(w.metaId) as { unsubscribe: () => void }
      const real = def.unsubscribe; let left = 0
      def.unsubscribe = () => { left += 1; real() }
      await next.repo.removeFromCache(w.metaId as DocumentId)
      const { gates } = next.storage as unknown as { gates: Map<string, unknown> }
      if (loaded) gates.delete(w.metaId)
      next.repo.findWithProgress(url(w.metaId))
      const again = queryOf(next, w.metaId)!.handle
      expect(again === handle).toBe(false)
      if (loaded) await next.repo.find(url(w.metaId))
      const d = next.internals.descriptors.get(w.metaId)!
      if (loaded) await next.internals.project(d, again)
      else x(next).deferUntilLoaded(d, again)
      expect(left).toBe(1)
      expect((next.internals.loadDeferrals.get(w.metaId) as { handle: unknown } | undefined)?.handle).toBe(loaded ? undefined : again)
    }, 40_000)
    it('REREAD: a storage that has answered is not read again while a peer is awaited', async () => {
      const w = await workspaceWithAnOwedEdit()
      const { next } = await heldMeta(w)
      let n = 0
      next.internals.storedChunksReader = { loadRange: async () => { n += 1; return [] } }
      ;(queryOf(next, w.metaId) as unknown as { peek(): unknown }).peek = () => ({ state: 'loading', sources: { storage: 'unavailable', automerge: 'pending' } })
      due(next)
      expect(n).toBe(0)
    }, 40_000)
    it('ORDER: a ModelMeta the Repo holds but nobody attached can still be read', async () => {
      const w = await runningWorkspace(true)
      await until('ModelMeta state', () => x(w.first).overlayState.size > 0)
      const I = w.first.internals as unknown as { listened: Map<string, { stop(): void }>; deferUntilOrdered(...a: unknown[]): boolean }
      const metaId = String(w.meta.documentId)
      I.listened.get(metaId)!.stop(); I.listened.delete(metaId)
      const d = { landscapeId: key[0], versionId: key[1], documentId: 'orphan', kind: 'object-overlay' }
      expect(I.deferUntilOrdered(d, 'object', { objects: { a: { id: 'a' } } }, [], 'someHead')).toBe(false)
    }, 40_000)
    for (const where of ['scalar', 'plural'] as const) it(`ORDER: a segment named by the ${where} pointer only waits`, async () => {
      const w = await runningWorkspace(true)
      await until('ModelMeta state', () => x(w.first).overlayState.size > 0)
      const S = w.repo.create<Head>({ objects: { s: { id: 's', name: 'S', type: 'system' } }, writeBatchIds: ['i'] })
      const I = w.first.internals as unknown as { deferUntilOrdered(...a: unknown[]): boolean }
      w.meta.change((doc) => { if (where === 'scalar') doc.editsObjectShardUrl = S.url; else (doc.editsObjectShardUrls as string[]).push(S.url) })
      const d = { landscapeId: key[0], versionId: key[1], documentId: String(S.documentId), kind: 'object-overlay' }
      expect(I.deferUntilOrdered(d, 'object', S.doc(), [], 'someHead')).toBe(true)
    }, 40_000)

    for (const answers of [true, false]) it(`REREAD, the handle dropped without announcement and its document loaded again meanwhile: nothing stored is lost${answers ? '' : ' (control: the read never answers)'}`, async () => {
      const w = await workspaceWithAnOwedEdit()
      const stored = await chunksOf(w.metaId)
      await db.pool.query('DELETE FROM automerge_storage WHERE key LIKE $1', [`${w.metaId}/%`])
      const [ownLandscape] = key
      const next = newProcess((landscapeId) => landscapeId === ownLandscape)
      // The first load finds nothing, and its answer is late.
      let answerFirst = () => {}
      const firstAnswer = new Promise<void>((resolve) => { answerFirst = resolve })
      const loadRange = next.storage.loadRange.bind(next.storage)
      let loads = 0
      next.storage.loadRange = async (prefix) => {
        const rows = await loadRange(prefix)
        if (String(prefix[0]) === w.metaId && (loads += 1) === 1) await firstAnswer
        return rows
      }
      let answerReread = () => {}
      const rereadAnswer = new Promise<void>((resolve) => { answerReread = resolve })
      const own = new PostgresStorageAdapter({ db: db.pool, durableHeadsMemo: null })
      let read = 0
      next.internals.storedChunksReader = {
        loadRange: async (prefix: StorageKey) => { const rows = await own.loadRange(prefix); read += 1; await rereadAnswer; return rows },
      }
      // The hydration of `start()` asks again 250 ms after the unavailable answer:
      // it would attach the live handle, whose pass ends the wait on the dead one.
      let hydrate = () => {}
      const hydration = new Promise<void>((resolve) => { hydrate = resolve })
      const control = next.internals as unknown as { hydrateControlDocuments(): Promise<void> }
      const hydrateControlDocuments = control.hydrateControlDocuments.bind(next.statik)
      control.hydrateControlDocuments = async () => { await hydration; return hydrateControlDocuments() }
      cleanups.push(() => { answerFirst(); answerReread(); hydrate() })
      next.repo.findWithProgress(url(w.metaId))
      const dead = queryOf(next, w.metaId)!.handle
      void next.statik.start()
      await until('deferred', () => {
        if (next.internals.attachedWorkspaces.size) next.internals.scanResidentHandles()
        return next.internals.loadDeferrals.has(w.metaId)
      })
      // Stored by another process since.
      for (const row of stored) await db.pool.query('INSERT INTO automerge_storage (key, data) VALUES ($1, $2)', [row.key, row.data])
      due(next)
      await until('control: the storage was read again', () => read === 1)
      answerFirst()
      await until('the resolver dropped the unavailable handle', async () => (
        await releaseUnavailableDocument(next.repo, url(w.metaId)) || queryOf(next, w.metaId)?.handle !== dead))
      const live = await next.repo.find<D>(url(w.metaId))
      expect((live as unknown) === dead, 'control: another handle').toBe(false)
      for (const edit of ['one', 'two']) {
        live.change((doc) => { doc[edit] = 1 })
        await next.repo.flush([live.documentId])
      }
      // Under 1 024 bytes of snapshot automerge-repo compacts at EVERY save: the
      // dead handle's save then removes, not only adds.
      const snapshots = (await chunksOf(w.metaId)).filter((row) => row.key.includes('/snapshot/'))
      expect(snapshots.reduce((sum, row) => sum + row.data.length, 0), 'control: small enough to be compacted at each save').toBeLessThan(1_024)
      const heads = A.getHeads(live.doc() as A.Doc<D>)
      expect(A.hasHeads(await coldCopy(w.metaId), heads), 'control: the edits are stored').toBe(true)
      await settle(150)
      expect((next.internals.loadDeferrals.get(w.metaId) as { handle: unknown } | undefined)?.handle === dead, 'control: the wait is still on the dead handle').toBe(true)
      if (answers) answerReread()
      // Watched, not read once at the end: a later flush of the live handle
      // stores it again, and only a process that dies before it loses the edits.
      const seen = new Set<boolean>()
      for (const end = Date.now() + 300; Date.now() < end;) {
        const chunks = await chunksOf(w.metaId)
        const bytes = [...chunks.filter((row) => row.key.includes('/snapshot/')), ...chunks.filter((row) => row.key.includes('/incremental/'))]
        seen.add(A.hasHeads(A.loadIncremental(A.init<D>(), new Uint8Array(Buffer.concat(bytes.map((row) => row.data)))), heads))
      }
      expect([...seen], 'and are at every moment after').toEqual([true])
      expect(dead.heads(), 'the dead handle is given nothing to save').toEqual([])
    }, 60_000)
  })
})
