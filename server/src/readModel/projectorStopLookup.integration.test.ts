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
 * a STOPPED projector looks for no document any more and keeps no
 * residency lease.
 *
 * `stop()` waits for no pass in flight. A pass waiting for a shard its client
 * is still pushing (`resolveHandleRetry`, `SHARD_ARRIVAL_TRIES`) took no abort
 * signal: it went on asking storage once a second after the stop, and a
 * document that arrived then was LEASED after `releaseOwner` had run, by an
 * owner that no longer exists. A leased document is never evicted. And a
 * document such a lookup brought into memory leaves it again, unless somebody
 * uses it: no idle sweep runs here, which is `AM_IDLE_MS=0`, so nothing else
 * could unload it.
 *
 * Real projector, real `AutomergeResidencyLeases`, real Repo on the real
 * `PostgresStorageAdapter`, real PostgreSQL. Only `repo.find` is recorded (and
 * held, where a case says so). Fixtures copied from
 * `ordinaryStopWithdrawn.integration.test.ts` (a test file imports no other).
 */

import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { NetworkAdapter, parseAutomergeUrl, Repo, type AutomergeUrl, type DocHandle, type PeerId } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { changeNoted, runConfirmed } from '../durableWrites.js'
import { AutomergeResidencyLeases } from '../automergeResidency.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { setWorkspaceDocumentsRegistrationForTest } from '../rbac/docScope.js'
import { loadedShort } from './incompleteDocumentGuards.js'
import { ensureReadModelSchema } from './schema.js'
import { awaitInitialDiagramProbe, startReadModelProjector } from './projectorService.js'
import type { WorkspaceKey } from './projector.js'

const connection = process.env.TEST_DATABASE_URL
const WS: WorkspaceKey = { landscapeId: 'ls-projector-stop', versionId: 'v1' }
/** Longer than two turns of the retry (1 s between two tries). */
const TWO_TRIES_MS = 2_600
/** What a turn already under way at the stop may still do. */
const TURN_MS = 400

let db: IsolatedSchemaDb

type Entity = { id: string; [field: string]: unknown }
type ObjHead = { objects: Record<string, Entity>; writeBatchIds: string[] }
type Meta = {
  objectShardUrls: string[]
  connectionShardUrls: string[]
  editsObjectShardUrl: string
  editsObjectShardUrls: string[]
  editsConnectionShardUrl: string
  editsConnectionShardUrls: string[]
  groups: Record<string, unknown>
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = await fn()
    if (ok(v)) return v
    if (Date.now() - start > ms) return v
    await new Promise((r) => setTimeout(r, 25))
  }
}
const settle = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms))

/** The test pool, recorded; once `closed`, it refuses as an ended pool does. */
function recordedPool() {
  const state = {
    closed: false,
    queries: [] as Array<{ at: number; text: string }>,
    /** Set by a case: holds the first transaction opened after a pass's begin. */
    holdTransaction: null as (() => Promise<void>) | null,
    begun: false,
    /** Set by a case: holds the first query whose parameters name this text. */
    holdQueryOf: null as { text: string; hold: () => Promise<void> } | null,
  }
  const refuse = () => { if (state.closed) throw new Error('Cannot use a pool after calling end on the pool') }
  const pool = new Proxy(db.pool, {
    get(target, prop) {
      if (prop === 'query') {
        return async (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: string })?.text ?? '')
          state.queries.push({ at: Date.now(), text })
          refuse()
          const held = state.holdQueryOf
          if (held && JSON.stringify(args).includes(held.text)) {
            state.holdQueryOf = null
            await held.hold()
          }
          if (state.holdTransaction && /INSERT INTO read_model_projection_state/.test(text)) state.begun = true
          return (target.query as (...a: unknown[]) => unknown)(...args)
        }
      }
      if (prop === 'connect') {
        return async () => {
          state.queries.push({ at: Date.now(), text: 'CONNECT' })
          refuse()
          if (state.holdTransaction && state.begun) {
            const hold = state.holdTransaction
            state.holdTransaction = null
            await hold()
          }
          return target.connect()
        }
      }
      const value = Reflect.get(target, prop, target) as unknown
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  }) as IsolatedSchemaDb['pool']
  return { pool, state }
}

function storageRepo(pool: IsolatedSchemaDb['pool'], network: NetworkAdapter[] = []) {
  return new Repo({ storage: new PostgresStorageAdapter({ db: pool }), network, saveDebounceRate: 60_000 })
}

type SentMessage = Parameters<NetworkAdapter['send']>[0]
type PeerMeta = Parameters<NetworkAdapter['connect']>[1]
/** One end of an in-process link between two Repos: a connected client, without a socket (`ordinaryHeadResidency`). */
class LinkedAdapter extends NetworkAdapter {
  other: LinkedAdapter | null = null
  connected = false
  isReady(): boolean { return this.connected }
  whenReady(): Promise<void> { return Promise.resolve() }
  connect(peerId: PeerId, peerMetadata?: PeerMeta): void {
    this.peerId = peerId
    this.peerMetadata = peerMetadata
    this.connected = true
    const other = this.other
    if (!other?.connected || !other.peerId) return
    this.emit('peer-candidate', { peerId: other.peerId, peerMetadata: other.peerMetadata ?? {} })
    other.emit('peer-candidate', { peerId, peerMetadata: peerMetadata ?? {} })
  }
  send(message: SentMessage): void { setTimeout(() => { this.other?.emit('message', message) }, 0) }
  disconnect(): void {}
}
/** Is the document in this Repo's memory? */
const inMemory = (repo: Repo, id: string) => id in repo.handles

async function workspace(repo: Repo) {
  const base = repo.create<{ objects: Record<string, Entity> }>({ objects: { b: { id: 'b', name: 'B', type: 'system' } } })
  const head = repo.create<ObjHead>({ objects: {}, writeBatchIds: [] })
  const connHead = repo.create({ connections: { c1: { id: 'c1', fromId: 'b', toId: 'b' } }, writeBatchIds: [] })
  const meta = repo.create<Meta>({
    objectShardUrls: [base.url, head.url],
    connectionShardUrls: [connHead.url],
    editsObjectShardUrl: head.url,
    editsObjectShardUrls: [head.url],
    editsConnectionShardUrl: connHead.url,
    editsConnectionShardUrls: [connHead.url],
    groups: {},
  })
  const registry = repo.create<{ diagrams: Record<string, unknown> }>({ diagrams: {} })
  const root = repo.create({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [registry.url] })
  const handles = [base, head, connHead, meta, registry, root]
  await Promise.all(handles.map((h) => h.whenReady()))
  await repo.flush()
  for (const handle of handles) {
    await db.pool.query(
      'INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [String(handle.documentId), WS.landscapeId, WS.versionId],
    )
  }
  return { repo, rootUrl: root.url, meta, registry, root: root as unknown as DocHandle<{ shardUrls: string[] }> }
}

const roObjectIds = async () => (await db.pool.query<{ id: string }>(
  'SELECT id FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 ORDER BY id', [WS.landscapeId, WS.versionId],
)).rows.map((row) => row.id)
const roConnectionIds = async () => (await db.pool.query<{ id: string }>(
  'SELECT id FROM ro_connections WHERE landscape_id = $1 AND version_id = $2 ORDER BY id', [WS.landscapeId, WS.versionId],
)).rows.map((row) => row.id)
const servedName = async (id: string) => (await db.pool.query<{ name: string }>(
  'SELECT name FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3', [WS.landscapeId, WS.versionId, id],
)).rows[0]?.name ?? null
const degradedSince = async () => (await db.pool.query<{ at: Date | null }>(
  'SELECT degraded_since AS at FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2',
  [WS.landscapeId, WS.versionId])).rows[0]?.at ?? null

/** A running projector, every `repo.find` recorded, and a document another
 * process has created but not saved yet (`arrive` saves it). */
async function running<T extends object>(content: T, network: NetworkAdapter[] = []) {
  const { pool, state } = recordedPool()
  const ws = await workspace(storageRepo(pool, network))
  const elsewhere = storageRepo(db.pool)
  const late = elsewhere.create<T>(content)
  const residency = new AutomergeResidencyLeases(ws.repo)
  const finds: number[] = []
  const handles: Array<Promise<DocHandle<unknown>>> = []
  /** Set by a case: what a lookup of the late document waits on, once found. */
  const hold: { until: Promise<void> | null } = { until: null }
  const find = ws.repo.find.bind(ws.repo)
  vi.spyOn(ws.repo, 'find').mockImplementation((async (...args: Parameters<Repo['find']>) => {
    if (args[0] !== late.url) return find(...args)
    finds.push(Date.now())
    const lookup = find(...args)
    handles.push(lookup)
    const handle = await lookup
    if (hold.until) await hold.until
    return handle
  }) as Repo['find'])
  const stop = await startReadModelProjector(ws.repo, ws.rootUrl, pool, WS, residency, 0, 2_000)
  await awaitInitialDiagramProbe(WS)
  return {
    ws, late, residency, finds, hold, state, stop,
    lateId: late.documentId,
    /** The handles the projector's lookups were given, each once. */
    found: async () => [...new Set((await Promise.allSettled(handles)).flatMap((l) => (l.status === 'fulfilled' ? [l.value] : [])))],
    arrive: () => elsewhere.flush([late.documentId]),
    listObjects: () => ws.meta.change((doc) => { doc.objectShardUrls.push(late.url) }),
    listConnections: () => ws.meta.change((doc) => { doc.connectionShardUrls.push(late.url) }),
    listRegistry: () => ws.root.change((doc) => { doc.shardUrls.push(late.url) }),
    listDiagram: () => ws.registry.change((doc) => {
      doc.diagrams.d1 = { id: 'd1', name: 'D', docUrl: late.url, objectIds: ['b'], connectionIds: ['c1'] }
    }),
  }
}
const LATE_OBJECTS = { objects: { late: { id: 'late', name: 'Late', type: 'system' } } }
const LATE_CONNECTIONS = { connections: { cl: { id: 'cl', fromId: 'b', toId: 'b' } } }
const LATE_REGISTRY = { diagrams: {} }
const LATE_DIAGRAM = { flows: {} }
const list = (run: Record<'listObjects' | 'listConnections' | 'listRegistry' | 'listDiagram', () => void>, kind: 'object' | 'connection' | 'registry' | 'diagram') =>
  ({ object: run.listObjects, connection: run.listConnections, registry: run.listRegistry, diagram: run.listDiagram })[kind]()

describe.skipIf(!connection)('a stopped projector looks for no document and keeps no lease (real projector, leases, Repo, PostgreSQL)', () => {
  beforeAll(async () => {
    db = await createIsolatedSchemaDb(connection!, 'projector_stop_lookup')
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
  let restoreRegistration: () => void = () => {}
  beforeEach(async () => {
    const roTables = (await db.pool.query<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_name LIKE 'ro\\_%'`,
    )).rows.map((row) => row.t)
    await db.pool.query(`TRUNCATE automerge_storage, automerge_document_workspace, ${roTables.join(', ')},
      read_model_projection_state, read_model_change_events, read_model_overlay_batch_acks,
      read_model_overlay_entity_bases, read_model_ordinary_head_retirements, read_model_document_watermarks,
      read_model_ordinary_chain_folds, read_model_adopt_watermarks, read_model_adopt_state,
      read_model_sealed_product_extracts, read_model_sealed_product_entities`)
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
  afterEach(() => {
    restoreRegistration()
    vi.restoreAllMocks()
  })

  it.each([
    { kind: 'object', content: LATE_OBJECTS },
    { kind: 'connection', content: LATE_CONNECTIONS },
    { kind: 'registry', content: LATE_REGISTRY },
  ] as const)('a late $kind shard that arrives AFTER stop(): not looked for, not leased, not projected, not a failure', async ({ kind, content }) => {
    const run = await running<object>(content)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    list(run, kind)
    expect(await until(() => run.finds.length, (n) => n > 0), 'control: the projector was looking for it').toBeGreaterThan(0)
    expect(run.residency.isLeased(run.lateId), 'control: not there yet, so not leased').toBe(false)
    run.stop()
    const stoppedAt = Date.now()
    await run.arrive()
    await settle(TWO_TRIES_MS)
    await run.residency.drain()
    expect.soft(run.finds.filter((at) => at > stoppedAt).length, 'looked for after the stop').toBe(0)
    expect.soft(await roConnectionIds(), 'a stopped projector published it').not.toContain('cl')
    expect.soft(errors.mock.calls.map(([line]) => String(line)).filter((line) => /initial apply failed|shard watch failed/.test(line)), 'a stop logged as a failure').toEqual([])
    expect.soft(run.residency.isLeased(run.lateId), 'a lease nobody will give back').toBe(false)
    expect.soft(await roObjectIds(), 'a stopped projector published it').not.toContain('late')
    expect.soft(await degradedSince(), 'a stop is not a degradation').toBeNull()
  }, 60_000)

  it.each([
    { kind: 'object', content: LATE_OBJECTS },
    { kind: 'connection', content: LATE_CONNECTIONS },
    { kind: 'registry', content: LATE_REGISTRY },
    { kind: 'diagram', content: LATE_DIAGRAM },
  ] as const)('a $kind document whose lookup is IN FLIGHT when stop() runs: found afterwards, not leased, not watched', async ({ kind, content }) => {
    const run = await running<object>(content)
    await run.arrive()
    const opened = deferred()
    run.hold.until = opened.promise
    list(run, kind)
    expect(await until(() => run.finds.length, (n) => n > 0), 'control: the lookup had begun').toBeGreaterThan(0)
    await settle(200)
    expect(run.residency.isLeased(run.lateId), 'control: held before its lease').toBe(false)
    run.stop()
    opened.resolve()
    await settle(TURN_MS)
    await run.residency.drain()
    expect.soft(run.residency.isLeased(run.lateId), 'a lease nobody will give back').toBe(false)
    expect.soft((await run.found()).map((handle) => handle.listenerCount('change')), 'a watcher nobody will remove').toEqual([0])
    expect.soft(inMemory(run.ws.repo, run.lateId), 'still in memory, used by nobody').toBe(false)
    expect.soft(await degradedSince(), 'a stop is not a degradation').toBeNull()
  }, 60_000)

  it('stopped while STORAGE is still being read: the document that comes out of it does not stay in memory', async () => {
    const run = await running(LATE_OBJECTS)
    await run.arrive()
    const reached = deferred()
    const release = deferred()
    const loadRange = PostgresStorageAdapter.prototype.loadRange
    vi.spyOn(PostgresStorageAdapter.prototype, 'loadRange').mockImplementation(async function (this: PostgresStorageAdapter, key) {
      if (key[0] === run.lateId) { reached.resolve(); await release.promise }
      return loadRange.call(this, key)
    })
    run.listObjects()
    await reached.promise
    const loading = run.ws.repo.handles[run.lateId]!
    expect(loading.heads(), 'control: nothing read yet').toEqual([])
    run.stop()
    await settle(100)
    release.resolve()
    expect(await until(() => loading.heads().length, (n) => n > 0), 'control: it was read in the end').toBeGreaterThan(0)
    await settle(TURN_MS)
    await run.residency.drain()
    expect.soft(run.residency.isLeased(run.lateId)).toBe(false)
    expect.soft(inMemory(run.ws.repo, run.lateId), 'still in memory, used by nobody').toBe(false)
  }, 60_000)

  /** A late shard found by a lookup that is held; `meanwhile` runs before the stop, the lookup goes on after it. */
  async function foundAfterStop(meanwhile: (run: Awaited<ReturnType<typeof running<typeof LATE_OBJECTS>>>, handle: DocHandle<typeof LATE_OBJECTS>) => Promise<void> | void, network: NetworkAdapter[] = []) {
    const run = await running(LATE_OBJECTS, network)
    await run.arrive()
    const opened = deferred()
    run.hold.until = opened.promise
    run.listObjects()
    const handle = await until(() => run.ws.repo.handles[run.lateId], (h) => Boolean(h?.heads().length)) as DocHandle<typeof LATE_OBJECTS>
    await meanwhile(run, handle)
    run.stop()
    opened.resolve()
    await settle(TURN_MS)
    await run.residency.drain()
    return { run, handle }
  }
  const stored = async (url: AutomergeUrl) => (await storageRepo(db.pool).find<typeof LATE_OBJECTS>(url)).doc().objects.late.name

  /** The stopped projector and somebody else wait for ONE read of the late document. */
  async function sharedRead<T extends object>(content: T, kind: Parameters<typeof list>[1]) {
    const run = await running(content)
    await run.arrive()
    const release = deferred()
    const reached = deferred()
    const loadRange = PostgresStorageAdapter.prototype.loadRange
    vi.spyOn(PostgresStorageAdapter.prototype, 'loadRange').mockImplementation(async function (this: PostgresStorageAdapter, key) {
      if (key[0] === run.lateId) { reached.resolve(); await release.promise }
      return loadRange.call(this, key)
    })
    list(run, kind)
    await reached.promise
    const loading = run.ws.repo.handles[run.lateId]!
    expect(loading.heads(), 'control: nothing read yet').toEqual([])
    await run.ws.repo.flush([run.ws.meta.documentId, run.ws.registry.documentId])
    run.stop()
    return { run, open: release.resolve, loading }
  }

  it('a DIAGRAM the new projector was given with the stopped one: watched and projected, no sweep needed', async () => {
    const { run, open, loading } = await sharedRead(LATE_DIAGRAM, 'diagram')
    const before = run.finds.length
    // The resident sweep is off (0), as in `running`.
    const starting = startReadModelProjector(run.ws.repo, run.ws.rootUrl, db.pool, WS, run.residency, 0, 5_000)
    expect(await until(() => run.finds.length, (n) => n > before), 'control: the new one looks for it too').toBeGreaterThan(before)
    open()
    const stop = await starting
    try {
      await awaitInitialDiagramProbe(WS)
      await settle(TURN_MS)
      const diagram = await run.ws.repo.find<{ flows: Record<string, unknown> }>(run.late.url)
      expect(diagram, 'the document both were given').toBe(loading)
      diagram.change((doc) => { doc.flows.f = { id: 'f', name: 'F', steps: [] } })
      const flows = async () => (await db.pool.query('SELECT 1 FROM ro_flows WHERE landscape_id = $1 AND flow_id = $2', [WS.landscapeId, 'f'])).rowCount
      expect(await until(flows, (n) => n === 1, 5_000), 'a later change is projected').toBe(1)
    } finally { stop() }
  }, 60_000)

  it('a WRITER given a shard with the stopped projector: its write is confirmed, and the document left to the idle sweep', async () => {
    const { run, open, loading } = await sharedRead(LATE_OBJECTS, 'object')
    const writing = runConfirmed(run.ws.repo, async () => {
      const handle = await run.ws.repo.find<typeof LATE_OBJECTS>(run.late.url)
      // What a writer awaits between its read and its write.
      await settle(200)
      changeNoted(handle, (doc) => { doc.objects.late.name = 'Written' })
      return 'written'
    })
    open()
    await expect(writing).resolves.toBe('written')
    await run.residency.drain()
    expect(run.ws.repo.handles[run.lateId], 'the document both were given').toBe(loading)
    expect(await stored(run.late.url)).toBe('Written')
    expect(run.residency.isLeased(run.lateId)).toBe(false)
    expect(await run.residency.evict(run.lateId), 'the idle sweep may take it').toBe(true)
  }, 60_000)

  it('control: a diagram found while the projector RUNS stays in memory, watched, though nothing leases it', async () => {
    const run = await running(LATE_DIAGRAM)
    await run.arrive()
    run.listDiagram()
    const watchers = () => run.ws.repo.handles[run.lateId]?.listenerCount('change') ?? 0
    expect(await until(watchers, (n) => n > 0), 'watched').toBeGreaterThan(0)
    await settle(TURN_MS)
    await run.residency.drain()
    expect(run.residency.isLeased(run.lateId)).toBe(false)
    expect(watchers(), 'still in memory, still watched').toBeGreaterThan(0)
    run.stop()
  }, 60_000)

  it('found after the stop, but another owner LEASES it: it stays', async () => {
    const { run, handle } = await foundAfterStop((r, h) => { r.residency.acquire(h as DocHandle<unknown>, 'another-projector', 'ls/v') })
    expect(run.ws.repo.handles[run.lateId]).toBe(handle)
    run.residency.releaseOwner('another-projector')
    await run.residency.drain()
    expect(inMemory(run.ws.repo, run.lateId), 'gone with its last owner').toBe(false)
  }, 60_000)

  it('found after the stop, but a client is CONNECTED to it: it stays, and the client keeps editing it', async () => {
    const [server, browser] = [new LinkedAdapter(), new LinkedAdapter()]
    server.other = browser
    browser.other = server
    let client!: DocHandle<typeof LATE_OBJECTS>
    const { run, handle } = await foundAfterStop(async (r) => {
      client = await new Repo({ network: [browser] }).find<typeof LATE_OBJECTS>(r.late.url)
      expect(r.residency.hasActivePeers(r.lateId), 'control: a client is on it').toBe(true)
    }, [server])
    expect(run.ws.repo.handles[run.lateId]).toBe(handle)
    client.change((doc) => { doc.objects.late.name = 'From the client' })
    expect(await until(() => handle.doc().objects.late.name, (name) => name === 'From the client')).toBe('From the client')
  }, 60_000)

  it('found after the stop, already in memory BEFORE the lookup: whoever loaded it keeps it', async () => {
    const run = await running(LATE_OBJECTS)
    await run.arrive()
    const theirs = await run.ws.repo.find(run.late.url)
    const opened = deferred()
    run.hold.until = opened.promise
    const before = run.finds.length
    run.listObjects()
    expect(await until(() => run.finds.length, (n) => n > before), 'control: the lookup had begun').toBeGreaterThan(before)
    run.stop()
    opened.resolve()
    await settle(TURN_MS)
    await run.residency.drain()
    expect(run.ws.repo.handles[run.lateId]).toBe(theirs)
  }, 60_000)

  it('a lookup that FAILED while the projector ran, its document read only after the stop: not in memory', async () => {
    const run = await running(LATE_OBJECTS)
    await run.arrive()
    const release = deferred()
    const loadRange = PostgresStorageAdapter.prototype.loadRange
    vi.spyOn(PostgresStorageAdapter.prototype, 'loadRange').mockImplementation(async function (this: PostgresStorageAdapter, key) {
      if (key[0] === run.lateId) await release.promise
      return loadRange.call(this, key)
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    run.listObjects()
    // Each try gives up after 2 s (`running`), its storage read still under way.
    expect(await until(() => run.finds.length, (n) => n > 1), 'control: one lookup gave up').toBeGreaterThan(1)
    const loading = run.ws.repo.handles[run.lateId]!
    run.stop()
    await settle(2_500)
    release.resolve()
    expect(await until(() => loading.heads().length, (n) => n > 0), 'control: read in the end, longer after the stop than a lookup waits').toBeGreaterThan(0)
    await settle(TURN_MS)
    await run.residency.drain()
    expect(inMemory(run.ws.repo, run.lateId), 'still in memory, used by nobody').toBe(false)
  }, 60_000)

  it('found after the stop, held for a pass (`acquireTransient`): it stays for the pass and goes with it', async () => {
    const { run, handle } = await foundAfterStop((r, h) => { r.residency.acquireTransient(h as DocHandle<unknown>, 'a-pass', 'ls/v') })
    expect(run.ws.repo.handles[run.lateId]).toBe(handle)
    run.residency.relinquish(run.lateId, 'a-pass')
    await run.residency.drain()
    expect(inMemory(run.ws.repo, run.lateId), 'gone with the pass').toBe(false)
  }, 60_000)

  it('found after the stop with a change nobody saved: saved, then unloaded', async () => {
    const { run } = await foundAfterStop(async (r, h) => {
      h.change((doc) => { doc.objects.late.name = 'Not saved yet' })
      expect(await stored(r.late.url), 'control: only in memory').toBe('Late')
    })
    expect.soft(inMemory(run.ws.repo, run.lateId)).toBe(false)
    expect(await stored(run.late.url), 'the only copy of a change').toBe('Not saved yet')
  }, 60_000)

  it.each([
    { how: 'whose save FAILS', saved: false },
    { how: 'changed again WHILE it is saved', saved: true },
  ])('found after the stop, a document $how: it stays, with the change', async ({ saved }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { run, handle } = await foundAfterStop((r, h) => {
      h.change((doc) => { doc.objects.late.name = 'First' })
      const flush = r.ws.repo.flush.bind(r.ws.repo)
      vi.spyOn(r.ws.repo, 'flush').mockImplementation(async (ids) => {
        if (!ids?.includes(r.lateId)) return flush(ids)
        if (!saved) throw new Error('storage refused')
        await flush(ids)
        h.change((doc) => { doc.objects.late.name = 'Second' })
      })
    })
    expect(run.ws.repo.handles[run.lateId], 'the only copy of a change').toBe(handle)
    expect(handle.doc().objects.late.name).toBe(saved ? 'Second' : 'First')
  }, 60_000)

  it('stopped between a registry shard found and its watcher (`rereadStored`): no watcher is left', async () => {
    const run = await running<object>(LATE_REGISTRY)
    await run.arrive()
    const reached = deferred()
    const release = deferred()
    try {
      const arm = deferred()
      run.hold.until = arm.promise
      run.listRegistry()
      expect(await until(() => run.finds.length, (n) => n > 0), 'control: the lookup had begun').toBeGreaterThan(0)
      await settle(100)
      // Marked now: the load itself settles the mark. `rereadStored` reads the rows of a marked document only.
      loadedShort().add(run.lateId)
      run.state.holdQueryOf = { text: run.lateId, hold: async () => { reached.resolve(); await release.promise } }
      arm.resolve()
      await reached.promise
      expect(run.residency.isLeased(run.lateId), 'control: found and leased, its rows being read').toBe(true)
      expect((await run.found()).map((handle) => handle.listenerCount('change')), 'control: not watched yet').toEqual([0])
      run.stop()
      release.resolve()
      await settle(TURN_MS)
      await run.residency.drain()
      expect(run.residency.isLeased(run.lateId)).toBe(false)
      expect((await run.found()).map((handle) => handle.listenerCount('change')), 'a watcher nobody will remove').toEqual([0])
      expect(inMemory(run.ws.repo, run.lateId), 'still in memory, used by nobody').toBe(false)
    } finally {
      release.resolve()
      loadedShort().delete(run.lateId)
    }
  }, 60_000)

  it('an attach that FAILS while another lookup of it is in flight: found afterwards, not leased', async () => {
    const seed = storageRepo(db.pool)
    const ws = await workspace(seed)
    const slow = seed.create<object>({ diagrams: {} })
    const broken = seed.create<object>({ diagrams: {} })
    ws.root.change((doc) => { doc.shardUrls.push(slow.url, broken.url) })
    await seed.flush()
    const repo = storageRepo(db.pool)
    const opened = deferred()
    const begun = deferred()
    const find = repo.find.bind(repo)
    vi.spyOn(repo, 'find').mockImplementation((async (...args: Parameters<Repo['find']>) => {
      if (args[0] === broken.url) { await begun.promise; throw new Error('storage refused') }
      const lookup = find(...args)
      if (args[0] === slow.url) { begun.resolve(); await opened.promise }
      return lookup
    }) as Repo['find'])
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const residency = new AutomergeResidencyLeases(repo)
    await expect(startReadModelProjector(repo, ws.rootUrl, db.pool, WS, residency, 0, 2_000)).rejects.toThrow('storage refused')
    await residency.drain()
    expect((await residency.snapshot()).leasedDocuments, 'control: the failed attach gave its leases back').toBe(0)
    opened.resolve()
    await settle(TURN_MS)
    await residency.drain()
    expect(residency.isLeased(slow.documentId), 'a lease nobody will give back').toBe(false)
    expect(Object.keys(repo.handles), 'still in memory, used by nobody').toEqual([])
  }, 60_000)

  it('after stop() and the turn under way: no lookup, no SQL — and a pool closed then gets no request', async () => {
    const run = await running(LATE_OBJECTS)
    run.listObjects()
    expect(await until(() => run.finds.length, (n) => n > 1), 'control: it was retrying').toBeGreaterThan(1)
    run.stop()
    const stoppedAt = Date.now()
    await settle(TURN_MS)
    run.state.closed = true
    await settle(TWO_TRIES_MS)
    expect.soft(run.finds.filter((at) => at > stoppedAt + TURN_MS).length, 'lookups after the stop').toBe(0)
    expect.soft(run.state.queries.filter((q) => q.at > stoppedAt + TURN_MS).map((q) => q.text.slice(0, 80)), 'SQL after the stop').toEqual([])
  }, 60_000)

  // The rows a stopped projector still writes. Its first projection of a late
  // shard is held with an OLD sample in hand, a new projector takes the
  // workspace and serves a NEWER value, then the old one goes on.
  // `sample`: held before it reads the fence. `transaction`: held after its
  // begin, so that only the assert INSIDE the transaction can refuse it.
  it.each([
    { taker: 'the same server', adopt: 'off', held: 'sample' },
    { taker: 'the same server', adopt: 'off', held: 'transaction' },
    { taker: 'another server', adopt: 'off', held: 'sample' },
    { taker: 'another server', adopt: 'off', held: 'transaction' },
    { taker: 'another server', adopt: 'on', held: 'sample' },
    { taker: 'another server', adopt: 'on', held: 'transaction' },
  ] as const)('$taker took the workspace (adopt $adopt), the old projector held at its $held: the newer value stays served', async ({ taker, adopt, held }) => {
    const warnings: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')) })
    const run = await running(LATE_OBJECTS)
    await run.arrive()
    const reached = deferred()
    const release = deferred()
    const hold = async () => { reached.resolve(); await release.promise }
    if (held === 'transaction') run.state.holdTransaction = hold
    else {
      const flush = run.ws.repo.flush.bind(run.ws.repo)
      let armed = true
      vi.spyOn(run.ws.repo, 'flush').mockImplementation(async (ids) => {
        if (armed && ids?.includes(run.lateId)) { armed = false; await hold() }
        return flush(ids)
      })
    }
    // Straight to the shard's own projection: the metadata pass before it
    // opens a transaction too, so the hold is armed on the late shard's flush.
    if (held === 'transaction') {
      const holdNow = run.state.holdTransaction
      run.state.holdTransaction = null
      const flush = run.ws.repo.flush.bind(run.ws.repo)
      vi.spyOn(run.ws.repo, 'flush').mockImplementation(async (ids) => {
        await flush(ids)
        if (ids?.includes(run.lateId)) { run.state.begun = false; run.state.holdTransaction = holdNow }
      })
    }
    run.listObjects()
    await reached.promise
    expect(await servedName('late'), 'control: the old projector has written nothing yet').toBeNull()
    // Saved BEFORE the stop: its eviction saves nothing, and this Repo's own
    // save is a minute away.
    await run.ws.repo.flush([run.ws.meta.documentId])
    run.stop()
    await run.residency.drain()
    vi.mocked(run.ws.repo.flush).mockRestore()

    const repo = taker === 'the same server' ? run.ws.repo : storageRepo(db.pool)
    const residency = taker === 'the same server' ? run.residency : new AutomergeResidencyLeases(repo)
    const stop = await startReadModelProjector(repo, run.ws.rootUrl, db.pool, WS, residency, 0, 2_000,
      undefined, undefined, undefined, undefined, { adopt })
    try {
      const late = await repo.find<typeof LATE_OBJECTS>(run.late.url)
      late.change((doc) => { doc.objects.late.name = 'Newer' })
      expect(await until(() => servedName('late'), (name) => name === 'Newer', 20_000), 'control: the new projector serves the newer value').toBe('Newer')
      release.resolve()
      const refused = () => warnings.some((line) => /object_shard projection rolled back/.test(line))
      await until(refused, Boolean, 5_000)
      await settle(300)
      expect.soft(await servedName('late'), 'an old value over a newer one').toBe('Newer')
      expect.soft(refused(), 'control: the old projector did try, and was refused').toBe(true)
    } finally {
      release.resolve()
      stop()
      await settle(200)
    }
  }, 60_000)

  it.each([
    { kind: 'object', content: LATE_OBJECTS, id: 'late', ids: roObjectIds, already: 'b' },
    { kind: 'connection', content: LATE_CONNECTIONS, id: 'cl', ids: roConnectionIds, already: 'c1' },
  ] as const)('stopped while it applies a late $kind shard, the document evicted under it: what it read is written, nothing else moves, no watcher is left', async ({ kind, content, id, ids: roIds, already }) => {
    const run = await running<object>(content)
    await run.arrive()
    const reached = deferred()
    const release = deferred()
    const flush = run.ws.repo.flush.bind(run.ws.repo)
    let armed = true
    vi.spyOn(run.ws.repo, 'flush').mockImplementation(async (ids) => {
      if (armed && ids?.includes(run.lateId)) { armed = false; reached.resolve(); await release.promise }
      return flush(ids)
    })
    list(run, kind)
    await reached.promise
    const before = await roIds()
    expect(before, 'control: the shard before it is served').toContain(already)
    const held = await run.ws.repo.find(run.late.url)
    expect(run.residency.isLeased(run.lateId), 'control: leased while it runs').toBe(true)
    run.stop()
    await run.residency.drain()
    expect(run.ws.repo.handles[run.lateId], 'control: evicted under the pass').toBeUndefined()
    release.resolve()
    expect(await until(roIds, (ids) => ids.includes(id), 5_000), 'the pass under way finishes').toEqual([...before, id])
    await settle(TURN_MS)
    expect.soft(await roIds(), 'nothing projected from the evicted document').toEqual([...before, id])
    expect.soft(held.listenerCount('change'), 'a watcher nobody will remove').toBe(0)
    expect.soft(run.residency.isLeased(run.lateId)).toBe(false)
  }, 60_000)

  it.each(['off', 'on'] as const)('stopped then started again in the same process (adopt %s), the old lookup still in flight: the new projector takes its own leases, and gives them all back', async (adopt) => {
    const run = await running(LATE_OBJECTS)
    const listed = [...(run.ws.meta.doc()?.objectShardUrls ?? []), ...(run.ws.meta.doc()?.connectionShardUrls ?? [])]
      .map((url) => parseAutomergeUrl(url as AutomergeUrl).documentId)
    await run.arrive()
    const opened = deferred()
    run.hold.until = opened.promise
    run.listObjects()
    expect(await until(() => run.finds.length, (n) => n > 0), 'control: the old lookup had begun').toBeGreaterThan(0)
    await run.ws.repo.flush([run.ws.meta.documentId])
    run.stop()
    await run.residency.drain()
    expect(listed.filter((id) => run.residency.isLeased(id)), 'control: the old one gave everything back').toEqual([])
    // The new projector's own lookups are not held; the old one's still is.
    run.hold.until = null
    const stop = await startReadModelProjector(run.ws.repo, run.ws.rootUrl, db.pool, WS, run.residency, 0, 2_000,
      undefined, undefined, undefined, undefined, { adopt })
    try {
      expect(await until(roObjectIds, (ids) => ids.includes('late'), 20_000), 'control: the new one serves the late shard').toContain('late')
      const own = [...listed, run.lateId, run.ws.meta.documentId]
      await until(() => own.every((id) => run.residency.isLeased(id)), Boolean, 5_000)
      expect(own.filter((id) => !run.residency.isLeased(id)), 'documents the new projector watches without a lease').toEqual([])
      opened.resolve()
      await settle(TURN_MS)
      expect.soft(own.filter((id) => !run.residency.isLeased(id)), 'the old lookup took one of them away').toEqual([])
      const late = await run.ws.repo.find<typeof LATE_OBJECTS>(run.late.url)
      late.change((doc) => { doc.objects.late.name = 'Newer' })
      expect(await until(() => servedName('late'), (name) => name === 'Newer', 10_000), 'the new one still projects it').toBe('Newer')
    } finally {
      opened.resolve()
      stop()
    }
    await run.residency.drain()
    expect((await run.residency.snapshot()).leasedDocuments, 'a lease left by one of the two').toBe(0)
  }, 60_000)

  /** A workspace a projector served and gave back, ready for a new one to ADOPT it. */
  async function givenBack() {
    const run = await running(LATE_OBJECTS)
    await run.ws.repo.flush([run.ws.meta.documentId])
    run.stop()
    await run.residency.drain()
    const meta = await run.ws.repo.find<Meta>(run.ws.meta.url)
    return { run, listLate: () => meta.change((doc) => { doc.objectShardUrls.push(run.late.url) }) }
  }

  it('a lookup begun WHILE the attach adopts, the projector stopped after it: not looked for any more, not leased', async () => {
    const { run, listLate } = await givenBack()
    const { pool, state } = recordedPool()
    const reached = deferred()
    const release = deferred()
    // The registry pass of the last adoption stage, held while it reads a shard, the ModelMeta already read: a shard
    // listed from here on is only the ModelMeta watcher's to find, and the attach does not wait for it.
    const listedUrl = run.ws.meta.doc()!.objectShardUrls[0]!
    let lastStage = false
    state.holdQueryOf = { text: 'AS held(id)', hold: async () => { lastStage = true } }
    const find = vi.mocked(run.ws.repo.find).getMockImplementation()!
    vi.spyOn(run.ws.repo, 'find').mockImplementation((async (...args: Parameters<Repo['find']>) => {
      const handle = await find(...args)
      if (lastStage && args[0] === listedUrl) { lastStage = false; reached.resolve(); await release.promise }
      return handle
    }) as Repo['find'])
    const starting = startReadModelProjector(run.ws.repo, run.ws.rootUrl, pool, WS, run.residency, 0, 2_000,
      undefined, undefined, undefined, undefined, { adopt: 'on' })
    try {
      await Promise.race([reached.promise, starting.then(() => { throw new Error('control: the attach did not adopt') })])
      listLate()
      expect(await until(() => run.finds.length, (n) => n > 0), 'control: the lookup began during the adoption').toBeGreaterThan(0)
    } finally { release.resolve() }
    const stop = await starting
    const before = run.finds.length
    const more = await until(() => run.finds.length, (n) => n > before)
    stop()
    const stoppedAt = Date.now()
    expect(more, 'control: still looking for it once attached').toBeGreaterThan(before)
    await run.arrive()
    await settle(TWO_TRIES_MS)
    await run.residency.drain()
    expect.soft(run.finds.filter((at) => at > stoppedAt).length, 'looked for after the stop').toBe(0)
    expect.soft(run.residency.isLeased(run.lateId), 'a lease nobody will give back').toBe(false)
    expect.soft(await degradedSince(), 'a stop is not a degradation').toBeNull()
  }, 60_000)

  it('an adoption CANCELLED while it waits for a new shard: it ends at once, looks no further and keeps no lease', async () => {
    const { run } = await givenBack()
    // Listed, never projected and not in storage yet: what an adoption waits for as a new shard.
    const [url] = run.ws.meta.doc()?.objectShardUrls.slice(1) ?? []
    const id = parseAutomergeUrl(url as AutomergeUrl).documentId
    await db.pool.query('DELETE FROM read_model_document_watermarks WHERE document_id = $1', [id])
    await db.pool.query('DELETE FROM automerge_storage WHERE key LIKE $1', [`${id}%`])
    const finds: number[] = []
    const find = vi.mocked(run.ws.repo.find).getMockImplementation()!
    vi.spyOn(run.ws.repo, 'find').mockImplementation(((...args: Parameters<Repo['find']>) => {
      if (args[0] === url) finds.push(Date.now())
      return find(...args)
    }) as Repo['find'])
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const caller = new AbortController()
    const starting = startReadModelProjector(run.ws.repo, run.ws.rootUrl, db.pool, WS, run.residency, 0, 2_000,
      undefined, undefined, undefined, undefined, { adopt: 'on', signal: caller.signal })
    const ended = starting.then(() => 'attached', (error: Error) => error.message)
    expect(await until(() => finds.length, (n) => n > 0), 'control: it was waiting for the shard').toBeGreaterThan(0)
    caller.abort()
    const cancelledAt = Date.now()
    expect(await Promise.race([ended, settle(5_000).then(() => 'still waiting')])).toMatch(/at B3: aborted/)
    await settle(TWO_TRIES_MS)
    await run.residency.drain()
    expect.soft(finds.filter((at) => at > cancelledAt).length, 'looked for after the cancellation').toBe(0)
    expect.soft((await run.residency.snapshot()).leasedDocuments, 'a lease nobody will give back').toBe(0)
  }, 60_000)

  it('control: a projector that RUNS still attaches a late shard — leased, watched, projected', async () => {
    const run = await running(LATE_OBJECTS)
    try {
      run.listObjects()
      expect(await until(() => run.finds.length, (n) => n > 1), 'it retries').toBeGreaterThan(1)
      await run.arrive()
      expect(await until(roObjectIds, (ids) => ids.includes('late'), 15_000)).toContain('late')
      expect(run.residency.isLeased(run.lateId), 'leased while it runs').toBe(true)
    } finally {
      run.stop()
    }
    await run.residency.drain()
    expect(run.residency.isLeased(run.lateId), 'given back by the stop').toBe(false)
  }, 60_000)

  it('control: a projector that RUNS keeps its twenty tries for a shard that does not come, then degrades', async () => {
    const run = await running(LATE_OBJECTS)
    try {
      run.listObjects()
      expect(await until(degradedSince, (at) => at !== null, 40_000), 'it gave up in the end').not.toBeNull()
      expect(run.finds.length, 'SHARD_ARRIVAL_TRIES').toBe(20)
    } finally {
      run.stop()
    }
  }, 60_000)
})
