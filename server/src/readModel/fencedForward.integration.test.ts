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
 * a classic tab writes a
 * summary workspace's FROZEN baseline over a real WebSocket, the real
 * baseline write fence (real SQL) drops the write, and the server forwards it
 * (`fencedForward.ts`) into the summary write paths: the object overlay head
 * for an `object-base` rename, the registry fold for a diagram created in a
 * frozen `registry` shard. A second client (Marie) sees the result through
 * the documents a summary client reads. The tab is never reloaded: this is
 * the "classic tab left OPEN across the promotion" case.
 *
 * The baseline itself must stay frozen (the fence's whole point), the writer
 * stays unacknowledged on it, a deletion of a baseline entity is reported and
 * not forwarded, a newer edit by another writer is never reverted, and an
 * unauthorised peer forwards nothing.
 *
 * Real PostgreSQL in an isolated schema, real Automerge repos, the real
 * `AuthenticatedWSServerAdapter` gate chain and the real projector; skips
 * without TEST_DATABASE_URL.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { WebSocketServer } from 'ws'
import * as A from '@automerge/automerge'
import { getChanges, getHeads } from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle, type PeerId } from '@automerge/automerge-repo'
import { NodeWSServerAdapter, BrowserWebSocketClientAdapter } from '@automerge/automerge-repo-network-websocket'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { AuthenticatedWSServerAdapter, fencedForwarderPeers, fencedWriteSink } from '../automergeServer.js'
import { acknowledgeDurableHeads } from '../durableHeads.js'
import { createSyncWriteGate } from '../syncWriteGate.js'
import { buildBaselineWriteFence } from '../rbac/docScope.js'
import { ensureReadModelSchema } from './schema.js'
import { MODEL_EPOCH_DOC_ROLES } from './modelEpochStore.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { adoptScalarMetaUrls, appendMetaUrl, writeMetaUrl } from '../modelMetaUrls.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { FENCED_CHANGES_PER_DOCUMENT_CAP, buildFencedChangeForwarder, decodeFencedChanges, recordFencedChanges } from './fencedForward.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const WS = { landscapeId: 'ls-fenced-forward', versionId: 'v1' }

type Obj = { id: string; name: string; description?: string }
type ObjectDoc = { objects: Record<string, Obj>; writeHeadVersion?: number; writeBatchIds?: string[] }
type Meta = { id: string; name: string; type: string; docUrl: string; objectIds: string[]; connectionIds: string[]; groupIds: string[] }
type Shard = { diagrams: Record<string, Meta> }
type Root = { registrySummaryOnly: boolean; modelMetaUrl: string; shardUrls: string[]; registryWriteUrl?: string }
type ModelMetaDoc = {
  groups: Record<string, unknown>
  editsObjectShardUrl: string
  editsObjectShardUrls: string[]
  deletedObjectIds: string[]
  deletedDiagramIds: string[]
  registryInboxUrls: string[]
}

const meta = (id: string, name = `Diagram ${id}`): Meta => ({
  id, name, type: 'context', docUrl: `automerge:${id}doc`, objectIds: [], connectionIds: [], groupIds: [],
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(what: string, predicate: () => Promise<boolean> | boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await predicate()) && Date.now() < deadline) await sleep(25)
  expect(await predicate(), what).toBe(true)
}

/** `retryMs`: the client's own reconnect delay (5 s when a browser runs it). */
function client(port: number, peerId: string, retryMs = 5_000): { repo: Repo; close: () => Promise<void> } {
  const adapter = new BrowserWebSocketClientAdapter(`ws://127.0.0.1:${port}`, retryMs)
  const repo = new Repo({ network: [adapter], sharePolicy: async () => true, peerId: peerId as PeerId })
  return {
    repo,
    close: async () => {
      try { adapter.disconnect() } catch { /* already closed */ }
      await repo.shutdown().catch(() => undefined)
    },
  }
}

describe.skipIf(!CONNECTION)('T-SUM-1 (4) — a fenced baseline write is FORWARDED by the server (sync loop)', () => {
  let database: IsolatedSchemaDb
  let http: Server
  let wss: WebSocketServer
  let serverRepo: Repo
  let projector: StaticDeltaProjector
  let port: number
  let authorized: boolean
  let forwardingOn: boolean
  let authorizeFaults = 0
  let reconnects = 0
  let resends = 0
  /** Off: the server that never asked (the defect). */
  let resendsOn = true
  /** Off: the baseline was evicted, the forwarder has to load it. */
  let resident = true
  /** Off: the workspace was demoted, its documents are ordinary again. */
  let fenceUp = true
  /** Pauses of the next permission lookups, in order. */
  let authorizeWaits: number[] = []
  /** Loads of an evicted baseline that fail. */
  let loadFaults = 0
  const forwarderLog: Array<Record<string, unknown>> = []
  const clients: Array<{ close: () => Promise<void> }> = []
  let base: DocHandle<ObjectDoc>
  let overlayHead: DocHandle<ObjectDoc>
  let frozenRegistry: DocHandle<Shard>
  let head: DocHandle<Shard>
  let root: DocHandle<Root>
  let modelMeta: DocHandle<ModelMetaDoc>

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'fenced_forward')
    await ensureReadModelSchema(database.pool)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version',
      status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB,
      PRIMARY KEY (landscape_id, id))`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT)`)
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root') ON CONFLICT DO NOTHING`,
      [WS.landscapeId, WS.versionId],
    )
  })
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    for (const table of [
      'ro_diagrams', 'ro_diagram_summaries', 'read_model_static_documents', 'read_model_static_document_queue',
      'read_model_static_membership_deltas', 'ro_workspace_stats', 'automerge_document_workspace',
      'read_model_registry_folds', 'read_model_registry_fold_sources', 'read_model_registry_head_rotations',
      'read_model_fenced_changes', 'read_model_fenced_documents', 'read_model_fenced_forward_sources',
      'read_model_overlay_conflicts',
    ]) {
      await database.pool.query(`DELETE FROM ${table} WHERE landscape_id = $1 AND version_id = $2`, [WS.landscapeId, WS.versionId])
    }
    authorized = true
    forwardingOn = true
    authorizeFaults = 0
    reconnects = 0
    resends = 0
    resendsOn = true
    resident = true
    fenceUp = true
    authorizeWaits = []
    loadFaults = 0
    forwarderLog.length = 0
    http = createServer()
    wss = new WebSocketServer({ noServer: true })
    http.on('upgrade', (req, socket, headBytes) => wss.handleUpgrade(req, socket, headBytes, (ws) => wss.emit('connection', ws, req)))
    type WssParam = ConstructorParameters<typeof NodeWSServerAdapter>[0]
    const adapter = new AuthenticatedWSServerAdapter(wss as unknown as WssParam)
    serverRepo = new Repo({ network: [adapter], sharePolicy: async () => true })
    projector = new StaticDeltaProjector(serverRepo, database.pool)
    const peers = fencedForwarderPeers(adapter, serverRepo)
    const forwarder = buildFencedChangeForwarder({
      pool: database.pool,
      authorize: async () => {
        const wait = authorizeWaits.shift()
        if (wait) await sleep(wait)
        if (authorizeFaults > 0) {
          authorizeFaults -= 1
          throw new Error('the permission lookup failed (injected)')
        }
        return authorized
      },
      onRecorded: (key, documentId) => { if (forwardingOn) projector.noteFencedChanges(key, documentId) },
      ...peers,
      // The production remedy, counted: a new sync session.
      onUnrecorded: (...args) => { reconnects += 1; peers.onUnrecorded(...args) },
      requestResend: (...args) => { resends += 1; return resendsOn && peers.requestResend(...args) },
      loadServerDoc: async (documentId) => {
        if (loadFaults > 0) {
          loadFaults -= 1
          throw new Error('the load failed (injected)')
        }
        return peers.loadServerDoc(documentId)
      },
      serverDoc: (documentId) => (resident ? peers.serverDoc(documentId) : undefined),
      log: (line) => { forwarderLog.push(line) },
    })
    // The production wiring (automergeServer.ts): the REAL fence, its drop
    // handed to the forwarder. No RBAC gate: the AUTH=off chain.
    const fence = buildBaselineWriteFence(database.pool)
    adapter.baselineWriteFence = createSyncWriteGate({
      stage: () => 'on',
      canWrite: async (peerId, documentId) => !fenceUp || fence(peerId, documentId),
      onDropped: fencedWriteSink(adapter, () => forwarder),
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    port = (http.address() as { port: number }).port

    // The promoted workspace, as the server holds it.
    base = serverRepo.create<ObjectDoc>({ objects: {
      o1: { id: 'o1', name: 'Carrier API' },
      o2: { id: 'o2', name: 'Billing' },
    } })
    overlayHead = serverRepo.create<ObjectDoc>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    frozenRegistry = serverRepo.create<Shard>({ diagrams: { base1: meta('base1') } })
    head = serverRepo.create<Shard>({ diagrams: {} })
    modelMeta = serverRepo.create<ModelMetaDoc>({
      groups: {}, editsObjectShardUrl: overlayHead.url, editsObjectShardUrls: [overlayHead.url],
      deletedObjectIds: [], deletedDiagramIds: [], registryInboxUrls: [],
    })
    root = serverRepo.create<Root>({
      registrySummaryOnly: true, modelMetaUrl: modelMeta.url,
      shardUrls: [frozenRegistry.url, head.url], registryWriteUrl: head.url,
    })
    await markStaticReadModelWorkspace(database.pool, WS, 'test')
    await registerStaticReadModelDocuments(database.pool, WS, [
      { documentId: root.documentId, kind: 'root' },
      { documentId: modelMeta.documentId, kind: 'model-meta' },
      { documentId: base.documentId, kind: 'object-base' },
      { documentId: overlayHead.documentId, kind: 'object-overlay' },
      { documentId: frozenRegistry.documentId, kind: 'registry' },
      { documentId: head.documentId, kind: 'registry-shard' },
    ])
    await (projector as unknown as { reloadDescriptors(): Promise<void> }).reloadDescriptors()
  })

  afterEach(async () => {
    for (const open of clients.splice(0)) await open.close()
    await projector?.stop()
    await serverRepo?.shutdown().catch(() => undefined)
    wss?.close()
    http?.closeAllConnections?.()
    await new Promise<void>((resolve) => http.close(() => resolve()))
  })

  async function open<T>(peer: string, url: AutomergeUrl, retryMs?: number): Promise<{ repo: Repo; handle: DocHandle<T> }> {
    const tab = client(port, peer, retryMs)
    clients.push(tab)
    const handle = await tab.repo.find<T>(url)
    await handle.whenReady()
    return { repo: tab.repo, handle }
  }

  async function dispatch(handle: DocHandle<unknown>, kind: string): Promise<void> {
    const internal = projector as unknown as {
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }
    await internal.project({ ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null }, handle)
  }

  const fencedRows = async () => Number((await database.pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM read_model_fenced_changes WHERE landscape_id = $1 AND version_id = $2`,
    [WS.landscapeId, WS.versionId],
  )).rows[0].count)

  it('an OBJECT rename written into object-base by an open classic tab reaches the overlay head, and Marie sees it; the baseline stays frozen', async () => {
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    const frozenHeads = getHeads(base.doc()!)
    paul.handle.change((doc) => { doc.objects.o1.name = 'Carrier API (renamed by Paul)' })

    await until('the rename reached the CURRENT overlay head on the server',
      () => overlayHead.doc()?.objects?.o1?.name === 'Carrier API (renamed by Paul)')
    expect(overlayHead.doc()?.objects?.o1, 'the whole entity is forwarded').toEqual({ id: 'o1', name: 'Carrier API (renamed by Paul)' })
    expect(overlayHead.doc()?.objects?.o2, 'an entity the writer did not touch is not copied').toBeUndefined()
    expect(base.doc()?.objects?.o1?.name, 'the baseline stays frozen').toBe('Carrier API')
    expect(getHeads(base.doc()!), 'the fenced change was never applied to the baseline').toEqual(frozenHeads)

    // Marie, another client, reads the head a summary client reads.
    const marie = await open<ObjectDoc>('marie-summary-tab', overlayHead.url)
    await until('Marie sees Paul\'s rename', () => marie.handle.doc()?.objects?.o1?.name === 'Carrier API (renamed by Paul)')

    // The acknowledgement commits AFTER the head flush: polled, not read once
    // (read once, it raced the commit under load).
    await until('the forwarded revision is acknowledged', async () => {
      const { rows } = await database.pool.query<{ received_revision: string; forwarded_revision: string }>(
        `SELECT received_revision::text, forwarded_revision::text FROM read_model_fenced_documents
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
        [WS.landscapeId, WS.versionId, base.documentId],
      )
      return Number(rows[0]?.received_revision ?? 0) > 0 && rows[0]?.forwarded_revision === rows[0]?.received_revision
    })
  }, 30_000)

  it('a set that could not be recorded makes the open tab reconnect, and its next session forwards everything', async () => {
    authorizeFaults = 1
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'First edit (lookup failed)' })
    paul.handle.change((doc) => { doc.objects.o1.description = 'Second edit' })
    await until('the tab was made to reconnect', () => reconnects > 0)
    await until('after the reconnect, both edits reached the head', () => (
      overlayHead.doc()?.objects?.o1?.name === 'First edit (lookup failed)'
      && overlayHead.doc()?.objects?.o1?.description === 'Second edit'
    ), 20_000)
  }, 40_000)

  /** What a new session makes the tab send while the server applies nothing:
   * fresh sync states on both sides, and no answer to a message with changes. */
  function sentInANewSession(server: A.Doc<ObjectDoc>, tab: A.Doc<ObjectDoc>): Set<string> {
    let [here, there] = [A.clone(server), A.clone(tab)]
    let [s, c] = [A.initSyncState(), A.initSyncState()]
    const sent = new Set<string>()
    for (let round = 0; round < 10; round += 1) {
      const [nextC, up] = A.generateSyncMessage(there, c)
      c = nextC
      if (up) {
        const { changes } = A.decodeSyncMessage(up)
        for (const one of decodeFencedChanges(changes)) sent.add(one.hash)
        if (!changes.length) [here, s] = A.receiveSyncMessage(here, s, up)
      }
      const [nextS, down] = A.generateSyncMessage(here, s)
      s = nextS
      if (down) [there, c] = A.receiveSyncMessage(there, c, down)
    }
    return sent
  }

  /** Two edits by the tab, the first of which a new session does NOT send: a
   * false positive of the server's Bloom filter, searched for (about 1 %). */
  function editWithAFalsePositive(tab: DocHandle<ObjectDoc>): string {
    const first = (n: number) => (doc: ObjectDoc) => { doc.objects.o1.name = `First edit ${n}` }
    const second = (doc: ObjectDoc) => { doc.objects.o1.description = 'Second edit' }
    const actor = A.getActorId(tab.doc()!)
    for (let n = 0; n < 20_000; n += 1) {
      const one = A.change(A.clone(tab.doc()! as A.Doc<ObjectDoc>, { actor }), { time: 1 }, first(n))
      const two = A.change(one, { time: 1 }, second)
      if (sentInANewSession(base.doc()! as A.Doc<ObjectDoc>, two).has(getHeads(one)[0])) continue
      tab.change(first(n), { time: 1 })
      expect(getHeads(tab.doc()!), 'the change searched for is the one made').toEqual(getHeads(one))
      tab.change(second, { time: 1 })
      return `First edit ${n}`
    }
    throw new Error('no false positive found')
  }
  const revisions = async () => (await database.pool.query<{ received: string; forwarded: string }>(
    `SELECT received_revision::text AS received, forwarded_revision::text AS forwarded FROM read_model_fenced_documents
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
    [WS.landscapeId, WS.versionId, base.documentId],
  )).rows[0]
  const bothEditsArrived = (name: string) => () => (
    overlayHead.doc()?.objects?.o1?.name === name && overlayHead.doc()?.objects?.o1?.description === 'Second edit'
  )

  it.each([
    ['resident', true],
    ['not resident, so loaded, at the second attempt', false],
  ])('an edit that the new session does not send (a Bloom false positive) is ASKED for, and both edits arrive (the baseline %s)', async (_what, isResident) => {
    authorizeFaults = 1
    resident = isResident
    loadFaults = isResident ? 0 : 1
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url, 300)
    const name = editWithAFalsePositive(paul.handle)
    await until('the tab was made to reconnect', () => reconnects > 0)
    await until('both edits reached the head', bothEditsArrived(name), 20_000)
    expect(resends, 'the server had to ask').toBeGreaterThan(0)
    let messages = 0
    for (const socket of wss.clients) socket.on('message', () => { messages += 1 })
    await sleep(500)
    expect(messages, 'the exchange ended: the tab and the server do not answer each other for ever').toBeLessThan(5)
    await until('acknowledged once whole', async () => {
      const row = await revisions()
      return Number(row?.received) > 0 && row?.forwarded === row?.received
    })
    expect(forwarderLog.filter((line) => line.event === 'sync.baseline_fence.forward_gap').map((line) => [line.missing, line.serverCopy, line.resendRequested]))
      .toEqual([[1, true, true]])
  }, 60_000)

  it('a set with a gap stays OWED, and a later session closes a gap that an earlier build left', async () => {
    authorizeFaults = 1
    resendsOn = false
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url, 300)
    const name = editWithAFalsePositive(paul.handle)
    await until('the second edit is recorded alone', async () => await fencedRows() === 1, 20_000)
    await sleep(1_000)
    expect(await revisions(), 'not acknowledged: the reaper keeps this base').toEqual({ received: '1', forwarded: '0' })
    expect(overlayHead.doc()?.objects?.o1).toBeUndefined()
    // The build before this change acknowledged it all the same.
    await database.pool.query('UPDATE read_model_fenced_documents SET forwarded_revision = received_revision WHERE document_id = $1', [base.documentId])
    resendsOn = true
    for (const socket of wss.clients) socket.close(1013, 'a new session')
    await until('both edits reached the head', bothEditsArrived(name), 20_000)
  }, 60_000)

  it('a tab whose writes were fenced reconnects: the exchange ends, and its later edits and the server\'s news still pass', async () => {
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url, 300)
    paul.handle.change((doc) => { doc.objects.o1.name = 'First edit' })
    await until('the edit reached the head', () => overlayHead.doc()?.objects?.o1?.name === 'First edit')
    let messages = 0
    wss.on('connection', (socket) => socket.on('message', () => { messages += 1 }))
    for (const socket of wss.clients) socket.close(1013, 'a new session')
    await until('the tab is back', () => messages > 2)
    await sleep(500)
    const before = messages
    await sleep(1_000)
    expect(messages - before, 'messages of the tab in one quiet second').toBe(0)

    paul.handle.change((doc) => { doc.objects.o1.description = 'Later edit' })
    await until('a later edit reached the head', () => overlayHead.doc()?.objects?.o1?.description === 'Later edit')
    // The server's own copy moves (a demotion lifts the fence): the tab hears it.
    base.change((doc) => { doc.objects.o2.name = 'Billing, changed on the server' })
    await until('the tab has the server\'s news', () => paul.handle.doc()?.objects.o2.name === 'Billing, changed on the server')
    expect(paul.handle.doc()?.objects.o1.description, 'with its own edits').toBe('Later edit')
  }, 30_000)

  it('asking a tab that has nothing more to send starts no exchange without end', async () => {
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url, 300)
    paul.handle.change((doc) => { doc.objects.o1.name = 'First edit' })
    await until('the edit is recorded', async () => await fencedRows() === 1)
    // What a change refused for good (too large) leaves behind: a dependency
    // that the tab counts as sent.
    await database.pool.query('DELETE FROM read_model_fenced_changes WHERE document_id = $1', [base.documentId])
    paul.handle.change((doc) => { doc.objects.o1.description = 'Second edit' })
    await until('the server asked', () => resends > 0)
    let messages = 0
    for (const socket of wss.clients) socket.on('message', () => { messages += 1 })
    await sleep(500)
    expect(messages).toBeLessThan(5)
  }, 30_000)

  /** What the client does after three answers "not durable yet"
   * (`resetDocumentSyncState`), on the same socket. */
  const startOver = (tab: { repo: Repo }): void => {
    const synchronizer = tab.repo.synchronizer.docSynchronizers[base.documentId]
    for (const peerId of tab.repo.synchronizer.peers) synchronizer.addPeer(peerId, Promise.resolve(A.initSyncState()))
  }

  it('a tab that starts its sync over on the same socket, after it was asked, sends everything again', async () => {
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'First edit' })
    await until('the edit is recorded', async () => await fencedRows() === 1)
    await database.pool.query('DELETE FROM read_model_fenced_changes WHERE document_id = $1', [base.documentId])
    paul.handle.change((doc) => { doc.objects.o1.description = 'Second edit' })
    await until('the server asked', () => resends > 0)
    await until('the second is recorded, the first is missing', async () => await fencedRows() === 1)
    startOver(paul)
    await until('the first came again', async () => await fencedRows() === 2)
    await until('both edits reached the head', bothEditsArrived('First edit'))
    let messages = 0
    for (const socket of wss.clients) socket.on('message', () => { messages += 1 })
    await sleep(300)
    const before = messages
    await sleep(700)
    expect(messages - before, 'and the exchange ends again').toBeLessThan(5)
    expect(reconnects, 'VACUITY: the same socket').toBe(0)
  }, 30_000)

  it('the fence lifted, a tab that starts over on the same socket gives the server its edits', async () => {
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'First edit' })
    await until('the edit is recorded', async () => await fencedRows() === 1)
    await sleep(300)
    fenceUp = false
    startOver(paul)
    await until('the server has the edit itself', () => base.doc()?.objects?.o1?.name === 'First edit')
    paul.handle.change((doc) => { doc.objects.o1.description = 'Second edit' })
    await until('and the next one', () => base.doc()?.objects?.o1?.description === 'Second edit')
    expect(reconnects, 'VACUITY: the same socket').toBe(0)
  }, 30_000)

  /** The next `left` messages with changes leave this tab damaged. */
  function damageMessages(tab: { repo: Repo }, left: number): { left: number; done: number } {
    const [adapter] = tab.repo.networkSubsystem.adapters
    const send = adapter.send.bind(adapter)
    const wire = { left, done: 0 }
    adapter.send = (message) => {
      const decoded = message.type === 'sync' && message.data ? A.decodeSyncMessage(message.data) : null
      if (!decoded?.changes.length || wire.left <= 0) return send(message)
      wire.left -= 1
      wire.done += 1
      // A wrong checksum: the framing reads, the change does not.
      const changes = decoded.changes.map((entry) => { const copy = new Uint8Array(entry); copy[4] ^= 0xff; return copy })
      return send({ ...message, data: A.encodeSyncMessage({ ...decoded, changes } as never) } as typeof message)
    }
    return wire
  }

  it('one tab\'s unreadable entry does not use up another tab\'s reconnect', async () => {
    for (const [name, edit] of [
      ['paul', (doc: ObjectDoc) => { doc.objects.o1.name = 'First edit' }],
      ['ann', (doc: ObjectDoc) => { doc.objects.o1.description = 'Second edit' }],
    ] as const) {
      const tab = await open<ObjectDoc>(name, base.url, 300)
      damageMessages(tab, 1)
      tab.handle.change(edit)
    }
    await until('both edits reached the head', bothEditsArrived('First edit'))
    expect(reconnects).toBe(2)
  }, 30_000)

  it('an entry that does not read makes the tab reconnect, once a minute at most, and the edit arrives', async () => {
    for (let n = 0; n < 30; n += 1) base.change((doc) => { doc.objects.o2.name = `Billing ${n}` })
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url, 300)
    const wire = damageMessages(paul, 1)
    paul.handle.change((doc) => { doc.objects.o1.name = 'First edit' })
    paul.handle.change((doc) => { doc.objects.o1.description = 'Second edit' })
    await until('both edits reached the head all the same', bothEditsArrived('First edit'))
    expect(wire.done, 'VACUITY').toBe(1)
    expect(forwarderLog.filter((line) => line.reason === 'unreadable'))
      .toMatchObject([{ event: 'sync.baseline_fence.forward_unrecorded', unreadable: 1 }])

    // A second one within the minute: no reconnect. The client's own reset,
    // after three answers "not durable", brings it back.
    wire.left = 1
    paul.handle.change((doc) => { doc.objects.o1.name = 'Second damage' })
    await until('VACUITY: damaged again', () => wire.done === 2)
    await sleep(300)
    expect(overlayHead.doc()?.objects?.o1?.name, 'VACUITY: held up').toBe('First edit')
    expect(forwarderLog.filter((line) => line.reason === 'unreadable').map((line) => line.reconnect)).toEqual([true, false])
    startOver(paul)
    await until('it arrived', () => overlayHead.doc()?.objects?.o1?.name === 'Second damage')

    wire.left = Infinity
    paul.handle.change((doc) => { doc.objects.o1.name = 'Never readable' })
    await until('VACUITY: damaged again', () => wire.done > 2)
    await sleep(1_000)
    expect(wire.done, 'no exchange without end').toBeLessThan(5)
    expect(reconnects, 'the same bytes over and over: no reconnect loop').toBe(1)
  }, 30_000)

  it('a HEAD the writer announces and does not send (two edits side by side, one hidden by the filter) is asked for', async () => {
    for (let n = 0; n < 30; n += 1) base.change((doc) => { doc.objects.o2.name = `Billing ${n}` })
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url, 300)
    await until('the tab has the baseline', () => paul.handle.doc()?.objects.o2.name === 'Billing 29')
    const [adapter] = paul.repo.networkSubsystem.adapters
    const send = adapter.send.bind(adapter)
    const mine = A.clone(paul.handle.doc()! as A.Doc<ObjectDoc>)
    const one = A.change(A.clone(mine), (doc) => { doc.objects.o1.name = 'First edit' })
    const two = A.change(A.clone(mine), (doc) => { doc.objects.o1.description = 'Second edit' })
    const [hidden] = getHeads(one)
    // What the filter does to one change of a hundred: announced, not sent.
    let hid = 0
    adapter.send = (message) => {
      const decoded = message.type === 'sync' && message.data ? A.decodeSyncMessage(message.data) : null
      const sent = decodeFencedChanges(decoded?.changes ?? [])
      if (hid || !decoded || !sent.some((change) => change.hash === hidden)) return send(message)
      hid += 1
      const changes = sent.filter((change) => change.hash !== hidden).map((change) => change.bytes)
      return send({ ...message, data: A.encodeSyncMessage({ ...decoded, changes } as never) } as typeof message)
    }
    paul.handle.update((doc) => A.merge(A.merge(doc, one as never), two as never))
    expect(getHeads(paul.handle.doc()!), 'VACUITY: two heads').toHaveLength(2)
    await until('the second is recorded', async () => await fencedRows() >= 1)
    expect(hid, 'VACUITY').toBe(1)
    await until('the server asked', () => resends > 0)
    expect(forwarderLog).toMatchObject([{ event: 'sync.baseline_fence.forward_gap', missing: 1, resendRequested: true }])
  }, 30_000)

  it('a gap pass forwards what it can; when the rest arrives, a colleague\'s later rename stands, with no false conflict', async () => {
    let doc = A.clone(base.doc()! as A.Doc<ObjectDoc>)
    const make = (edit: (d: ObjectDoc) => void) => {
      doc = A.change(doc, edit)
      return decodeFencedChanges([A.getLastLocalChange(doc)!])
    }
    const first = make((d) => { d.objects.o1.name = 'Paul' })
    const second = make((d) => { d.objects.o1.description = 'By Paul' })
    const third = make((d) => { d.objects.o2.name = 'Paul too' })
    const internal = projector as unknown as { forwardFencedDocumentNow(key: typeof WS, documentId: string): Promise<boolean | 'gap'> }
    const forward = () => internal.forwardFencedDocumentNow(WS, base.documentId)
    await recordFencedChanges(database.pool, base.documentId, first)
    await recordFencedChanges(database.pool, base.documentId, third)
    expect(await forward()).toBe('gap')
    expect(overlayHead.doc()?.objects?.o1?.name).toBe('Paul')
    overlayHead.change((d) => { d.objects.o1.name = 'Marie' })
    await recordFencedChanges(database.pool, base.documentId, second)
    expect(await forward()).toBe(true)
    expect(overlayHead.doc()?.objects?.o1).toMatchObject({ name: 'Marie', description: 'By Paul' })
    const { rows } = await database.pool.query('SELECT conflict_paths FROM read_model_overlay_conflicts WHERE landscape_id = $1', [WS.landscapeId])
    expect(rows).toEqual([])
  }, 30_000)

  it('a baseline that is not resident is loaded before a gap is declared: nothing is asked', async () => {
    resident = false
    for (let n = 0; n < 30; n += 1) base.change((doc) => { doc.objects.o2.name = `Billing ${n}` })
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url, 300)
    await until('the tab has the baseline', () => paul.handle.doc()?.objects.o2.name === 'Billing 29')
    paul.handle.change((doc) => { doc.objects.o1.name = 'First edit' })
    await until('the first', () => overlayHead.doc()?.objects?.o1?.name === 'First edit')
    paul.handle.change((doc) => { doc.objects.o1.description = 'Second edit' })
    await until('both edits reached the head', bothEditsArrived('First edit'))
    await sleep(500)
    expect(resends).toBe(0)
  }, 30_000)

  it('two messages recorded out of order are no gap: nothing is asked', async () => {
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url, 300)
    authorizeWaits = [500]
    paul.handle.change((doc) => { doc.objects.o1.name = 'First edit' })
    await until('the first message is on its way', () => authorizeWaits.length === 0)
    paul.handle.change((doc) => { doc.objects.o1.description = 'Second edit' })
    await until('the second is recorded', async () => await fencedRows() === 1)
    const { rows } = await database.pool.query<{ change: Buffer }>('SELECT change FROM read_model_fenced_changes WHERE document_id = $1', [base.documentId])
    expect(A.decodeChange(new Uint8Array(rows[0].change)).hash, 'VACUITY: the second alone').toBe(getHeads(paul.handle.doc()!)[0])
    await until('both edits reached the head', bothEditsArrived('First edit'))
    await sleep(500)
    expect(resends).toBe(0)
  }, 30_000)

  it.each([
    ['made together', 0],
    ['resent together by a new session', 1],
  ])('two edits of a baseline WITH A HISTORY, %s, both arrive (one entry of the message holds both)', async (_how, faults) => {
    // With little history the writer sends its whole document instead.
    for (let n = 0; n < 30; n += 1) base.change((doc) => { doc.objects.o2.name = `Billing ${n}` })
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url, 300)
    await until('the tab has the baseline', () => paul.handle.doc()?.objects.o2.name === 'Billing 29')
    authorizeFaults = faults
    paul.handle.change((doc) => { doc.objects.o1.name = 'First edit' })
    paul.handle.change((doc) => { doc.objects.o1.description = 'Second edit' })
    await until('both edits reached the head', bothEditsArrived('First edit'), 20_000)
    expect(reconnects).toBe(faults)
    expect(await fencedRows(), 'the baseline\'s own history is not stored').toBe(2)
    expect(forwarderLog.filter((line) => line.reason === 'unreadable')).toEqual([])
    // The ids are random: the server's filter hides one of the two now and then,
    // in a new session (3 runs of 400) and in the first one (4 of 400, the same
    // four that this predicts, 2026-12-28), and only then may the server ask.
    const frozen = base.doc()! as A.Doc<ObjectDoc>
    const mine = decodeFencedChanges(A.getChanges(frozen, paul.handle.doc()! as A.Doc<ObjectDoc>))
    const sent = sentInANewSession(frozen, paul.handle.doc()! as A.Doc<ObjectDoc>)
    const hidden = mine.filter((change) => !sent.has(change.hash)).length
    expect(resends, 'a dependency on the baseline itself is no gap: nothing is asked').toBe(hidden === 1 ? 1 : 0)
  }, 60_000)

  it('a REGISTRY gap stays owed too; the recovery waits out its rest, and the missing change does not', async () => {
    const mine = A.clone(frozenRegistry.doc()! as A.Doc<Shard>)
    const created = A.change(mine, (doc) => { doc.diagrams['dg-gap'] = meta('dg-gap', 'Created') })
    const renamed = A.change(created, (doc) => { doc.diagrams['dg-gap'].name = 'Renamed' })
    const [creation, rename] = decodeFencedChanges(A.getChanges(frozenRegistry.doc()! as A.Doc<Shard>, renamed))
    const internal = projector as unknown as {
      forwardFencedDocumentNow(key: typeof WS, documentId: string): Promise<boolean | 'gap'>
      recoverFencedForwards(): Promise<void>
    }
    const passes: Array<boolean | 'gap' | 'fault'> = []
    let faults = 0
    const forward = internal.forwardFencedDocumentNow.bind(projector)
    internal.forwardFencedDocumentNow = async (...args) => {
      if (faults > 0) {
        faults -= 1
        passes.push('fault')
        throw new Error('the forward failed (injected)')
      }
      const outcome = await forward(...args)
      passes.push(outcome)
      return outcome
    }
    const record = async (change: typeof creation) => {
      const outcome = await recordFencedChanges(database.pool, frozenRegistry.documentId, [change])
      projector.noteFencedChanges(WS, frozenRegistry.documentId)
      return outcome
    }
    const owed = async () => (await database.pool.query(
      `SELECT 1 FROM read_model_fenced_documents WHERE document_id = $1 AND forwarded_revision < received_revision`, [frozenRegistry.documentId],
    )).rows.length

    expect(await record(rename)).toMatchObject({ status: 'recorded', inserted: 1, missing: [creation.hash] })
    await until('the first pass', () => passes.length === 1)
    await internal.recoverFencedForwards()
    await sleep(300)
    expect(passes, 'the recovery does not run it again at once').toEqual(['gap'])
    expect(await owed()).toBe(1)

    faults = 1
    await record(rename)
    await until('a pass that failed on the way', () => passes.length === 2)
    await sleep(50)

    await record(creation)
    await until('the diagram reached the registry head', () => head.doc()?.diagrams?.['dg-gap']?.name === 'Renamed', 900)
    await until('acknowledged', async () => await owed() === 0)
    expect(passes).toEqual(['gap', 'fault', true])
    const again = A.change(A.clone(renamed), (doc) => { doc.diagrams['dg-gap'].name = 'Renamed again' })
    const [last] = decodeFencedChanges([A.getLastLocalChange(again)!])
    expect(last.deps, 'VACUITY').toEqual([rename.hash])
    expect(await record(last), 'a stored dependency is not missing').toMatchObject({ inserted: 1, missing: [] })
  }, 30_000)

  it('a RE-EDIT by the open tab after another writer\'s rename wins (it is the latest edit)', async () => {
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'Paul name' })
    await until('first forward', () => overlayHead.doc()?.objects?.o1?.name === 'Paul name')
    const marie = await open<ObjectDoc>('marie-summary-tab', overlayHead.url)
    await until('Marie has the head', () => marie.handle.doc()?.objects?.o1?.name === 'Paul name')
    marie.handle.change((doc) => { doc.objects.o1.name = 'Marie name' })
    await until('Marie\'s rename reached the server head', () => overlayHead.doc()?.objects?.o1?.name === 'Marie name')
    paul.handle.change((doc) => { doc.objects.o1.name = 'Paul, later' })
    await until('Paul\'s later rename wins', () => overlayHead.doc()?.objects?.o1?.name === 'Paul, later')
  }, 40_000)

  it('an object the open tab CREATED and then deleted is tombstoned, not resurrected', async () => {
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o3 = { id: 'o3', name: 'Created by Paul' } })
    await until('the creation is forwarded', () => overlayHead.doc()?.objects?.o3?.name === 'Created by Paul')
    paul.handle.change((doc) => { delete doc.objects.o3 })
    await until('its deletion is a ModelMeta tombstone', () => (modelMeta.doc()?.deletedObjectIds ?? []).includes('o3'))
  }, 30_000)

  it('a registry forward whose fold cannot finish is NOT acknowledged', async () => {
    root.change((doc) => { doc.registrySummaryOnly = false })
    const paul = await open<Shard>('paul-classic-tab', frozenRegistry.url)
    paul.handle.change((doc) => { doc.diagrams['dg-owed'] = meta('dg-owed') })
    await until('the change is recorded', async () => await fencedRows() > 0)
    await sleep(800)
    const { rows } = await database.pool.query<{ received_revision: string; forwarded_revision: string }>(
      `SELECT received_revision::text, forwarded_revision::text FROM read_model_fenced_documents
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [WS.landscapeId, WS.versionId, frozenRegistry.documentId],
    )
    expect(rows[0]?.received_revision).toBe('1')
    expect(rows[0]?.forwarded_revision, 'owed, for the recovery tick').toBe('0')
    expect(head.doc()?.diagrams?.['dg-owed']).toBeUndefined()
  }, 30_000)

  it('a RE-MARKED workspace (a new baseline) drops the fenced change sets, documents and contributions of the old one', async () => {
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'Before the re-mark' })
    await until('forwarded', () => overlayHead.doc()?.objects?.o1?.name === 'Before the re-mark')
    await until('contribution recorded', async () => (await database.pool.query(
      `SELECT 1 FROM read_model_fenced_forward_sources WHERE landscape_id = $1 AND version_id = $2`, [WS.landscapeId, WS.versionId],
    )).rows.length > 0)
    await markStaticReadModelWorkspace(database.pool, WS, 'test')
    for (const table of ['read_model_fenced_changes', 'read_model_fenced_documents', 'read_model_fenced_forward_sources']) {
      const { rows } = await database.pool.query(`SELECT 1 FROM ${table} WHERE landscape_id = $1 AND version_id = $2`, [WS.landscapeId, WS.versionId])
      expect(rows.length, `${table} after the re-mark`).toBe(0)
    }
  }, 30_000)

  it('the recovery pass is not starved by owed rows of workspaces this cell does not hold', async () => {
    forwardingOn = false
    await database.pool.query(
      `INSERT INTO read_model_fenced_documents (landscape_id, version_id, document_id, kind, received_revision, received_at)
       SELECT 'ls-foreign', 'v1', 'foreign-' || n, 'object-base', 1, now() - interval '1 day'
         FROM generate_series(1, 1100) AS n`,
    )
    try {
      const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
      paul.handle.change((doc) => { doc.objects.o1.name = 'Behind 1 100 foreign rows' })
      await until('the change is recorded', async () => await fencedRows() > 0)
      await (projector as unknown as { recoverFencedForwards(): Promise<void> }).recoverFencedForwards()
      await until('the owned row was forwarded', () => overlayHead.doc()?.objects?.o1?.name === 'Behind 1 100 foreign rows')
    } finally {
      await database.pool.query(`DELETE FROM read_model_fenced_documents WHERE landscape_id = 'ls-foreign'`)
    }
  }, 30_000)

  it('a DIAGRAM created in a frozen registry shard by an open classic tab is folded into the server head and served by ro_diagrams', async () => {
    const paul = await open<Shard>('paul-classic-tab', frozenRegistry.url)
    paul.handle.change((doc) => { doc.diagrams['dg-new'] = meta('dg-new', 'Created by the classic tab') })

    await until('the creation reached the registry HEAD', () => Boolean(head.doc()?.diagrams?.['dg-new']))
    expect(head.doc()?.diagrams?.['dg-new']?.name).toBe('Created by the classic tab')
    expect(head.doc()?.diagrams?.base1, 'a baseline entry is never copied into the head').toBeUndefined()
    expect(frozenRegistry.doc()?.diagrams?.['dg-new'], 'the frozen shard stays frozen').toBeUndefined()
    const { rows: ledger } = await database.pool.query<{ diagram_id: string; source_document_id: string; head_document_id: string }>(
      `SELECT diagram_id, source_document_id, head_document_id FROM read_model_registry_folds
        WHERE landscape_id = $1 AND version_id = $2 ORDER BY diagram_id`,
      [WS.landscapeId, WS.versionId],
    )
    expect(ledger).toEqual([{ diagram_id: 'dg-new', source_document_id: frozenRegistry.documentId, head_document_id: head.documentId }])
    await dispatch(head as DocHandle<unknown>, 'registry-shard')
    const { rows: served } = await database.pool.query<{ id: string; name: string }>(
      `SELECT id, data->>'name' AS name FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = 'dg-new'`,
      [WS.landscapeId, WS.versionId],
    )
    expect(served).toEqual([{ id: 'dg-new', name: 'Created by the classic tab' }])

    // A rename of its OWN creation follows it into the head.
    paul.handle.change((doc) => { doc.diagrams['dg-new'].name = 'Renamed by the classic tab' })
    await until('the rename followed', () => head.doc()?.diagrams?.['dg-new']?.name === 'Renamed by the classic tab')
  }, 30_000)

  it('a re-offer forwards nothing twice, and a NEWER edit by another writer is never reverted', async () => {
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'Paul name' })
    await until('first forward', () => overlayHead.doc()?.objects?.o1?.name === 'Paul name')
    // Marie (summary) renames it later, in the overlay head.
    const marie = await open<ObjectDoc>('marie-summary-tab', overlayHead.url)
    await until('Marie has the head', () => marie.handle.doc()?.objects?.o1?.name === 'Paul name')
    marie.handle.change((doc) => { doc.objects.o1.name = 'Marie name' })
    await until('Marie\'s rename reached the server head', () => overlayHead.doc()?.objects?.o1?.name === 'Marie name')
    // Paul's tab, still open, edits ANOTHER field of the same object.
    paul.handle.change((doc) => { doc.objects.o1.description = 'Paul description' })
    await until('Paul\'s new field is forwarded', () => overlayHead.doc()?.objects?.o1?.description === 'Paul description')
    expect(overlayHead.doc()?.objects?.o1?.name, 'Paul\'s older name does not revert Marie\'s newer one').toBe('Marie name')
    // Edge-triggered on what this document last forwarded: Paul's name was
    // forwarded once, so his new field is not a conflict with Marie's name.
    const { rows: conflicts } = await database.pool.query<{ conflict_paths: string[] }>(
      `SELECT conflict_paths FROM read_model_overlay_conflicts
        WHERE landscape_id = $1 AND version_id = $2 AND entity_id = 'o1'`,
      [WS.landscapeId, WS.versionId],
    )
    expect(conflicts, 'no false conflict on a field Paul did not change again').toEqual([])
    // The same changes arriving again (a reconnect resends everything after
    // the frozen heads the server acknowledged) store nothing and move no
    // revision; a forward of an unchanged set writes nothing.
    const stored = await fencedRows()
    const { rows: before } = await database.pool.query<{ received_revision: string }>(
      `SELECT received_revision::text FROM read_model_fenced_documents WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [WS.landscapeId, WS.versionId, base.documentId],
    )
    const resent = getChanges(base.doc()!, paul.handle.doc()!)
    expect(resent.length, 'control: the tab still holds changes the server never applied').toBeGreaterThan(0)
    const outcome = await recordFencedChanges(database.pool, base.documentId, decodeFencedChanges(resent))
    expect(outcome).toMatchObject({ status: 'recorded', inserted: 0 })
    expect(await fencedRows()).toBe(stored)
    const { rows: after } = await database.pool.query<{ received_revision: string }>(
      `SELECT received_revision::text FROM read_model_fenced_documents WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [WS.landscapeId, WS.versionId, base.documentId],
    )
    expect(after[0].received_revision).toBe(before[0].received_revision)
    const headsBefore = getHeads(overlayHead.doc()!)
    await (projector as unknown as { forwardFencedDocumentNow(key: unknown, id: string): Promise<boolean> })
      .forwardFencedDocumentNow(WS, base.documentId)
    await database.pool.query(
      `UPDATE read_model_fenced_documents SET forwarded_revision = 0 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [WS.landscapeId, WS.versionId, base.documentId],
    )
    expect(await (projector as unknown as { forwardFencedDocumentNow(key: unknown, id: string): Promise<boolean> })
      .forwardFencedDocumentNow(WS, base.documentId), 'a forced re-forward completes').toBe(true)
    expect(getHeads(overlayHead.doc()!), 'and writes nothing').toEqual(headsBefore)
    expect(overlayHead.doc()?.objects?.o1?.name).toBe('Marie name')
  }, 40_000)

  it('an edit landing in the head WHILE a first forward runs is kept, and the same-field clash is reported', async () => {
    forwardingOn = false
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'Paul, offline' })
    await until('the fenced change is recorded', async () => await fencedRows() > 0)
    // The plan is made, then the fenced ownership check commits: Marie's
    // rename lands in that round trip, the last await before the change.
    const internal = projector as unknown as {
      transactionNow(...args: unknown[]): Promise<boolean>
      forwardFencedDocumentNow(key: unknown, id: string): Promise<boolean>
    }
    const real = internal.transactionNow.bind(projector)
    let landed = 0
    internal.transactionNow = async (...args) => {
      const committed = await real(...args)
      if (!landed) {
        landed += 1
        overlayHead.change((doc) => { doc.objects.o1 = { id: 'o1', name: 'Marie' } })
      }
      return committed
    }
    expect(await internal.forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    expect(landed, 'anti-void: the rename landed inside the forward').toBe(1)
    expect(overlayHead.doc()?.objects?.o1?.name).toBe('Marie')
    const { rows } = await database.pool.query<{ conflict_paths: string[]; current_name: string }>(
      `SELECT conflict_paths, current_value->>'name' AS current_name FROM read_model_overlay_conflicts
        WHERE landscape_id = $1 AND version_id = $2 AND entity_id = 'o1'`,
      [WS.landscapeId, WS.versionId],
    )
    expect(rows).toEqual([{ conflict_paths: ['name'], current_name: 'Marie' }])
  }, 30_000)

  it('a rotation WHILE a forward runs: nothing lands in the head it retired, the revision stays owed, the rerun reaches the new head', async () => {
    forwardingOn = false
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'Paul' })
    await until('the fenced change is recorded', async () => await fencedRows() > 0)
    const next = serverRepo.create<ObjectDoc>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const internal = projector as unknown as {
      transactionNow(...args: unknown[]): Promise<boolean>
      forwardFencedDocumentNow(key: unknown, id: string): Promise<boolean>
    }
    const real = internal.transactionNow.bind(projector)
    let landed = 0
    internal.transactionNow = async (...args) => {
      const committed = await real(...args)
      if (!landed) {
        landed += 1
        modelMeta.change((doc) => {
          doc.editsObjectShardUrls.push(next.url)
          doc.editsObjectShardUrl = next.url
        })
      }
      return committed
    }
    expect(await internal.forwardFencedDocumentNow(WS, base.documentId), 'owed').toBe(false)
    expect(landed, 'anti-void: the head moved inside the forward').toBe(1)
    expect(overlayHead.doc()?.objects).toEqual({})
    expect(await internal.forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    expect(next.doc()?.objects?.o1?.name).toBe('Paul')
    expect(overlayHead.doc()?.objects).toEqual({})
  }, 30_000)

  it('a deletion landing in ModelMeta WHILE a forward runs stands: the late rename is not written over it', async () => {
    forwardingOn = false
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'Paul' })
    await until('the fenced change is recorded', async () => await fencedRows() > 0)
    const internal = projector as unknown as {
      transactionNow(...args: unknown[]): Promise<boolean>
      forwardFencedDocumentNow(key: unknown, id: string): Promise<boolean>
    }
    const real = internal.transactionNow.bind(projector)
    let landed = 0
    internal.transactionNow = async (...args) => {
      const committed = await real(...args)
      if (!landed) {
        landed += 1
        modelMeta.change((doc) => { doc.deletedObjectIds.push('o1') })
      }
      return committed
    }
    await internal.forwardFencedDocumentNow(WS, base.documentId)
    expect(landed, 'anti-void: the deletion landed inside the forward').toBe(1)
    expect(overlayHead.doc()?.objects).toEqual({})
    expect(modelMeta.doc()?.deletedObjectIds).toEqual(['o1'])
  }, 30_000)

  it('a ModelMeta EPOCH rotated since its birth: the forward reaches the head its scalar fields name, not the frozen text mirror', async () => {
    forwardingOn = false
    // `middle` was the head for a while and holds Marie's rename of o2.
    const middle = serverRepo.create<ObjectDoc>({ objects: { o2: { id: 'o2', name: 'Marie' } }, writeHeadVersion: 2, writeBatchIds: [] })
    const next = serverRepo.create<ObjectDoc>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    modelMeta.change((doc) => {
      adoptScalarMetaUrls(doc)
      appendMetaUrl(doc, 'editsObjectShardUrls', middle.url)
      appendMetaUrl(doc, 'editsObjectShardUrls', next.url)
      writeMetaUrl(doc, 'editsObjectShardUrl', next.url)
    })
    expect(modelMeta.doc()?.editsObjectShardUrl, 'anti-void: the text mirror still names the old head').toBe(overlayHead.url)
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'Paul'; doc.objects.o2.description = 'Paul' })
    await until('the fenced change is recorded', async () => await fencedRows() > 0)
    const internal = projector as unknown as { forwardFencedDocumentNow(key: unknown, id: string): Promise<boolean> }
    expect(await internal.forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    expect(next.doc()?.objects?.o1?.name).toBe('Paul')
    expect(next.doc()?.objects?.o2, 'merged over every listed head').toEqual({ id: 'o2', name: 'Marie', description: 'Paul' })
    expect(overlayHead.doc()?.objects).toEqual({})
  }, 30_000)

  it('a DELETION of a baseline entity is reported as a conflict and NOT forwarded (no tombstone, nothing removed)', async () => {
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { delete doc.objects.o2 })
    await until('the deletion is reported', async () => (await database.pool.query(
      `SELECT 1 FROM read_model_overlay_conflicts
        WHERE landscape_id = $1 AND version_id = $2 AND entity_id = 'o2' AND '$fenced-deletion' = ANY(conflict_paths)`,
      [WS.landscapeId, WS.versionId],
    )).rows.length === 1)
    expect(modelMeta.doc()?.deletedObjectIds ?? [], 'no tombstone is written').toEqual([])
    expect(overlayHead.doc()?.objects?.o2, 'the overlay head is untouched').toBeUndefined()
    expect(base.doc()?.objects?.o2?.name, 'the baseline keeps it').toBe('Billing')
  }, 30_000)

  it('an UNAUTHORISED peer forwards nothing', async () => {
    authorized = false
    const paul = await open<ObjectDoc>('read-only-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'Not allowed' })
    await sleep(1_000)
    expect(await fencedRows(), 'nothing recorded').toBe(0)
    expect(overlayHead.doc()?.objects?.o1, 'nothing forwarded').toBeUndefined()
  }, 30_000)

  it('a document past its bound records NOTHING of the offending set (capacity), and says so', async () => {
    let writer = A.clone(base.doc()!)
    for (let index = 0; index <= FENCED_CHANGES_PER_DOCUMENT_CAP; index += 1) {
      writer = A.change(writer, (doc) => { doc.objects.o1.name = `n${index}` })
    }
    const changes = decodeFencedChanges(getChanges(base.doc()!, writer))
    expect(changes.length).toBe(FENCED_CHANGES_PER_DOCUMENT_CAP + 1)
    expect(await recordFencedChanges(database.pool, base.documentId, changes)).toMatchObject({ status: 'capacity' })
    expect(await fencedRows(), 'nothing of the set is stored').toBe(0)
    expect(await recordFencedChanges(database.pool, base.documentId, changes.slice(0, 3)))
      .toMatchObject({ status: 'recorded', inserted: 3 })
  }, 60_000)

  it('recorded changes a projector never forwarded (a crash) are forwarded by the recovery pass', async () => {
    forwardingOn = false
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.name = 'Recorded, not forwarded' })
    await until('the change is recorded', async () => await fencedRows() > 0)
    await sleep(300)
    expect(overlayHead.doc()?.objects?.o1, 'control: nothing forwarded without the note').toBeUndefined()
    await (projector as unknown as { recoverFencedForwards(): Promise<void> }).recoverFencedForwards()
    await until('the recovery pass forwarded it', () => overlayHead.doc()?.objects?.o1?.name === 'Recorded, not forwarded')
  }, 30_000)

  it('[QA-sf F10] the fenced forward writes leaf by leaf: a peer writing into the entity map meanwhile is not orphaned', async () => {
    forwardingOn = false
    overlayHead.change((doc) => { doc.objects.o1 = { id: 'o1', name: 'Marie' } })
    const peer = serverRepo.clone(overlayHead)
    peer.change((doc) => { doc.objects.o1.technology = 'Peer' })
    const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
    paul.handle.change((doc) => { doc.objects.o1.description = 'Paul' })
    await until('the fenced change is recorded', async () => await fencedRows() > 0)
    const internal = projector as unknown as { forwardFencedDocumentNow(key: unknown, id: string): Promise<boolean> }
    expect(await internal.forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    overlayHead.merge(peer)
    expect(overlayHead.doc()?.objects?.o1).toMatchObject({ name: 'Marie', description: 'Paul', technology: 'Peer' })
  }, 30_000)

  describe('what the server answers a tab that asks whether its fenced write is safe', () => {
    /** The answer for the heads this tab holds, as the badge asks for them. */
    const ask = async (handle: DocHandle<unknown>, heads = getHeads(handle.doc()!)) => {
      await database.pool.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [handle.documentId, WS.landscapeId, WS.versionId])
      return (await acknowledgeDurableHeads(serverRepo, database.pool, WS, [{ documentId: handle.documentId, heads }]))[0]
    }
    const forwardNow = (documentId: string) => (projector as unknown as {
      forwardFencedDocumentNow(key: unknown, id: string): Promise<boolean | 'gap'>
    }).forwardFencedDocumentNow(WS, documentId)
    const stored = (count: number) => until(`${count} change(s) recorded`, async () => await fencedRows() === count)
    /** One change recorded straight, as the socket would have. */
    const record = async (edit: (doc: ObjectDoc) => void, from: A.Doc<ObjectDoc> = base.doc()!) => {
      const written = A.change(A.clone(from), edit)
      const outcome = await recordFencedChanges(database.pool, base.documentId, decodeFencedChanges(getChanges(base.doc()!, written)))
      return { written, heads: getHeads(written), outcome }
    }

    it('an edit: no while it is only stored, yes once it is where everyone reads it', async () => {
      forwardingOn = false
      const paul = await open<ObjectDoc>('paul-classic-tab', base.url)
      paul.handle.change((doc) => { doc.objects.o1.name = 'Paul' })
      await stored(1)
      expect(await ask(paul.handle)).toMatchObject({ durable: false })
      expect(await forwardNow(base.documentId)).toBe(true)
      expect(overlayHead.doc()?.objects?.o1?.name).toBe('Paul')
      expect(await ask(paul.handle)).toEqual({ documentId: base.documentId, durable: true })
      // The next one is judged on its own.
      const first = getHeads(paul.handle.doc()!)
      paul.handle.change((doc) => { doc.objects.o2.name = 'Paul too' })
      expect((await ask(paul.handle)).durable, 'not even received').toBe(false)
      await stored(2)
      expect((await ask(paul.handle)).durable, 'received, not forwarded').toBe(false)
      expect((await ask(paul.handle, first)).durable, 'the document still owes a forward').toBe(false)
      expect(await forwardNow(base.documentId)).toBe(true)
      expect((await ask(paul.handle)).durable).toBe(true)
    }, 40_000)

    it('a diagram created in a frozen registry shard: the same', async () => {
      const paul = await open<Shard>('paul-classic-tab', frozenRegistry.url)
      forwardingOn = false
      paul.handle.change((doc) => { doc.diagrams.mine = meta('mine') })
      await stored(1)
      expect((await ask(paul.handle)).durable, 'received, not forwarded').toBe(false)
      expect(await forwardNow(frozenRegistry.documentId)).toBe(true)
      await until('yes in the end', async () => (await ask(paul.handle)).durable, 20_000)
      expect(Object.keys(head.doc()?.diagrams ?? {}), 'and it is in the head').toContain('mine')
    }, 40_000)

    it('refused, or past the bound: never yes, whatever was forwarded before', async () => {
      const before = await record((doc) => { doc.objects.o1.name = 'before' })
      expect(await forwardNow(base.documentId)).toBe(true)
      expect((await ask(base, before.heads)).durable, 'control').toBe(true)
      authorized = false
      const reader = await open<ObjectDoc>('read-only-tab', base.url)
      reader.handle.change((doc) => { doc.objects.o1.name = 'Not allowed' })
      await until('refused', () => forwarderLog.some((line) => line.event === 'sync.baseline_fence.forward_refused'))
      expect((await ask(reader.handle)).durable).toBe(false)
      let writer = A.clone(before.written)
      for (let index = 0; index <= FENCED_CHANGES_PER_DOCUMENT_CAP; index += 1) writer = A.change(writer, (doc) => { doc.objects.o1.name = `n${index}` })
      expect(await recordFencedChanges(database.pool, base.documentId, decodeFencedChanges(getChanges(base.doc()!, writer)))).toMatchObject({ status: 'capacity' })
      expect((await ask(base, getHeads(writer))).durable).toBe(false)
    }, 60_000)

    it('a kind the server does not forward: never yes', async () => {
      const decisions = serverRepo.create<{ records: Record<string, string> }>({ records: {} })
      await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: decisions.documentId, kind: 'decision-record-base' }])
      const written = A.change(A.clone(decisions.doc()!), (doc) => { doc.records.d1 = 'Paul' })
      expect(await recordFencedChanges(database.pool, decisions.documentId, decodeFencedChanges(getChanges(decisions.doc()!, written))))
        .toMatchObject({ status: 'not-forwardable' })
      expect((await ask(decisions as DocHandle<unknown>, getHeads(written))).durable).toBe(false)
    }, 30_000)

    it('a change whose dependency is missing: no, even when an earlier build acknowledged it', async () => {
      const one = A.change(A.clone(base.doc()!), (doc) => { doc.objects.o1.name = 'one' })
      const two = A.change(A.clone(one), (doc) => { doc.objects.o2.name = 'two' })
      await recordFencedChanges(database.pool, base.documentId, decodeFencedChanges(getChanges(one, two)))
      expect(await fencedRows(), 'void-run guard: the later change alone').toBe(1)
      await database.pool.query('UPDATE read_model_fenced_documents SET forwarded_revision = received_revision WHERE document_id = $1', [base.documentId])
      expect((await ask(base, getHeads(two))).durable).toBe(false)
    }, 30_000)

    it('a field Marie had changed: the server kept hers, so Paul is not told his is saved; Marie deletes the object: nothing left to say', async () => {
      overlayHead.change((doc) => { doc.objects.o1 = { id: 'o1', name: 'Marie' } })
      const paul = await record((doc) => { doc.objects.o1.name = 'Paul, offline' })
      expect(await forwardNow(base.documentId)).toBe(true)
      expect(overlayHead.doc()?.objects?.o1?.name).toBe('Marie')
      const answer = await ask(base, paul.heads)
      expect(answer.durable).toBe(false)
      expect(answer).not.toHaveProperty('deletionsLeftAside')
      modelMeta.change((doc) => { doc.deletedObjectIds.push('o1') })
      expect((await ask(base, paul.heads)).durable).toBe(true)
    }, 30_000)

    it('a deletion: named as left aside until ModelMeta lists it', async () => {
      const paul = await record((doc) => { delete doc.objects.o2; doc.objects.o1.name = 'Paul' })
      expect(await forwardNow(base.documentId)).toBe(true)
      expect(await ask(base, paul.heads)).toMatchObject({ durable: false, deletionsLeftAside: ['o2'] })
      modelMeta.change((doc) => { doc.deletedObjectIds.push('other') })
      expect(await ask(base, paul.heads)).toMatchObject({ durable: false, deletionsLeftAside: ['o2'] })
      modelMeta.change((doc) => { doc.deletedObjectIds.push('o2') })
      expect(await ask(base, paul.heads)).toEqual({ documentId: base.documentId, durable: true })
    }, 30_000)

    it('a deletion ModelMeta holds in memory only: no while its save fails', async () => {
      const paul = await record((doc) => { delete doc.objects.o2 })
      expect(await forwardNow(base.documentId)).toBe(true)
      modelMeta.change((doc) => { doc.deletedObjectIds.push('o2') })
      const flush = vi.spyOn(serverRepo, 'flush').mockRejectedValue(new Error('storage refused (injected)'))
      expect((await ask(base, paul.heads)).durable).toBe(false)
      flush.mockRestore()
      expect((await ask(base, paul.heads)).durable).toBe(true)
    }, 30_000)

    it('a baseline diagram deleted in a frozen registry shard is left aside too', async () => {
      const written = A.change(A.clone(frozenRegistry.doc()!), (doc) => { delete doc.diagrams.base1 })
      await recordFencedChanges(database.pool, frozenRegistry.documentId, decodeFencedChanges(getChanges(frozenRegistry.doc()!, written)))
      expect(await forwardNow(frozenRegistry.documentId)).toBe(true)
      expect(await ask(frozenRegistry as DocHandle<unknown>, getHeads(written))).toMatchObject({ durable: false, deletionsLeftAside: ['base1'] })
      modelMeta.change((doc) => { doc.deletedDiagramIds.push('base1') })
      expect((await ask(frozenRegistry as DocHandle<unknown>, getHeads(written))).durable).toBe(true)
    }, 30_000)

    it('a closed diagram renamed from the list: no while everyone reads the old name, and no composition holds it up', async () => {
      const rename = async (edit: (doc: Shard) => void) => {
        const written = A.change(A.clone(frozenRegistry.doc()!), edit)
        await recordFencedChanges(database.pool, frozenRegistry.documentId, decodeFencedChanges(getChanges(frozenRegistry.doc()!, written)))
        expect(await forwardNow(frozenRegistry.documentId)).toBe(true)
        return getHeads(written)
      }
      const serve = (name: string) => database.pool.query(
        `INSERT INTO ro_diagrams (landscape_id, version_id, id, data) VALUES ($1, $2, 'base1', $3::jsonb)
         ON CONFLICT (landscape_id, version_id, id) DO UPDATE SET data = EXCLUDED.data`,
        [WS.landscapeId, WS.versionId, JSON.stringify(meta('base1', name))])
      const heads = await rename((doc) => { doc.diagrams.base1.name = 'Paul'; doc.diagrams.base1.objectIds.push('o1') })
      expect(await ask(frozenRegistry as DocHandle<unknown>, heads), 'no row').toMatchObject({ durable: false, diagramsLeftAside: ['base1'] })
      await serve('Diagram base1')
      expect(await ask(frozenRegistry as DocHandle<unknown>, heads), 'the old name').toMatchObject({ durable: false, diagramsLeftAside: ['base1'] })
      await serve('Paul')
      expect((await ask(frozenRegistry as DocHandle<unknown>, heads)).durable).toBe(true)
    }, 30_000)

    it('the tab deletes what it had created and Marie has changed since: left aside, not saved; taken back, saved', async () => {
      const created = await record((doc) => { doc.objects.mine = { id: 'mine', name: 'Paul' } })
      expect(await forwardNow(base.documentId)).toBe(true)
      overlayHead.change((doc) => { doc.objects.mine.name = 'Marie' })
      const gone = await record((doc) => { delete doc.objects.mine }, created.written)
      expect(await forwardNow(base.documentId)).toBe(true)
      expect(overlayHead.doc()?.objects?.mine?.name, 'control: it stays for everyone').toBe('Marie')
      expect(await ask(base, gone.heads)).toMatchObject({ durable: false, deletionsLeftAside: ['mine'] })
      const back = await record((doc) => { doc.objects.mine = { id: 'mine', name: 'Marie' } }, gone.written)
      expect(await forwardNow(base.documentId)).toBe(true)
      expect((await ask(base, back.heads)).durable).toBe(true)
    }, 30_000)

    it('the change that made a deletion: held, stored apart, or never seen, whatever else is wrong in the document', async () => {
      const everyones = A.change(A.clone(base.doc()!), (doc) => { delete doc.objects.o2 })
      const early = getHeads(everyones)
      serverRepo.handles[base.documentId].merge(serverRepo.import(A.save(everyones)) as never)
      base.change((doc) => { doc.objects.o2 = { id: 'o2', name: 'Marie put it back' } })
      expect(await ask(base, early), 'received by all, the object is there again').toEqual({ documentId: base.documentId, durable: true })
      overlayHead.change((doc) => { doc.objects.o1 = { id: 'o1', name: 'Marie' } })
      const edited = await record((doc) => { doc.objects.o1.name = 'Paul, offline' })
      const late = await record((doc) => { delete doc.objects.o2 }, edited.written)
      expect(await ask(base, late.heads), 'not forwarded yet').toMatchObject({ durable: false, storedApart: true })
      expect(await forwardNow(base.documentId)).toBe(true)
      const answer = await ask(base, late.heads)
      expect(answer, 'beside an open conflict').toMatchObject({ durable: false, storedApart: true })
      expect(answer, 'void-run guard: the list says nothing').not.toHaveProperty('deletionsLeftAside')
      expect(await ask(base, early)).toMatchObject({ durable: true })
      const unsent = A.change(A.clone(late.written), (doc) => { doc.objects.o1.name = 'never sent' })
      expect(await ask(base, getHeads(unsent))).not.toHaveProperty('storedApart')
    }, 30_000)

    it('« missing » is not said of a write this version received', async () => {
      const unsent = A.change(A.clone(base.doc()!), (doc) => { doc.objects.o1.name = 'never sent' })
      const received = await record((doc) => { doc.objects.o1.name = 'received' })
      expect(await ask(base, received.heads)).toEqual({ documentId: base.documentId, durable: false, storedApart: true })
      expect(await ask(base, getHeads(unsent)), 'control').toEqual({ documentId: base.documentId, durable: false, missing: true })
    }, 30_000)

    it('the missing dependency reaches the document itself: judged again at the same revision', async () => {
      const one = A.change(A.clone(base.doc()!), (doc) => { doc.objects.o1.name = 'one' })
      const two = A.change(A.clone(one), (doc) => { doc.objects.o2.name = 'two' })
      await recordFencedChanges(database.pool, base.documentId, decodeFencedChanges(getChanges(one, two)))
      expect(await fencedRows(), 'void-run guard: the later change alone').toBe(1)
      await database.pool.query('UPDATE read_model_fenced_documents SET forwarded_revision = received_revision WHERE document_id = $1', [base.documentId])
      expect((await ask(base, getHeads(two))).durable, 'control').toBe(false)
      base.update((doc) => A.merge(doc, one))
      expect((await ask(base, getHeads(two))).durable).toBe(true)
    }, 30_000)

    it('a tab that also holds a head of the document itself: that head is not asked of the stored changes', async () => {
      const paul = await record((doc) => { doc.objects.o1.name = 'Paul' })
      base.change((doc) => { doc.objects.o2.name = 'before the promotion' })
      expect(await forwardNow(base.documentId)).toBe(true)
      const heads = getHeads(A.merge(A.clone(paul.written), base.doc()!))
      expect(heads, 'void-run guard: two heads side by side').toHaveLength(2)
      expect((await ask(base, heads)).durable).toBe(true)
    }, 30_000)

    it('a conflict somebody resolved holds nothing up', async () => {
      overlayHead.change((doc) => { doc.objects.o1 = { id: 'o1', name: 'Marie' } })
      const paul = await record((doc) => { doc.objects.o1.name = 'Paul, offline' })
      expect(await forwardNow(base.documentId)).toBe(true)
      expect((await ask(base, paul.heads)).durable, 'control').toBe(false)
      const { rowCount } = await database.pool.query(
        `UPDATE read_model_overlay_conflicts SET status = 'resolved', resolved_at = now() WHERE historical_document_id = $1`, [base.documentId])
      expect(rowCount, 'void-run guard').toBe(1)
      expect((await ask(base, paul.heads)).durable).toBe(true)
    }, 30_000)

    it('a diagram deleted and another renamed: both are named', async () => {
      frozenRegistry.change((doc) => { doc.diagrams.base2 = meta('base2') })
      const written = A.change(A.clone(frozenRegistry.doc()!), (doc) => { delete doc.diagrams.base1; doc.diagrams.base2.name = 'Paul' })
      await recordFencedChanges(database.pool, frozenRegistry.documentId, decodeFencedChanges(getChanges(frozenRegistry.doc()!, written)))
      expect(await forwardNow(frozenRegistry.documentId)).toBe(true)
      expect(await ask(frozenRegistry as DocHandle<unknown>, getHeads(written)))
        .toMatchObject({ durable: false, deletionsLeftAside: ['base1'], diagramsLeftAside: ['base2'] })
    }, 30_000)

    it('a document of a past epoch is never judged here: its own forward answers for it', async () => {
      const paul = await record((doc) => { doc.objects.o1.name = 'Paul' })
      expect(await forwardNow(base.documentId)).toBe(true)
      expect((await ask(base, paul.heads)).durable, 'control').toBe(true)
      await database.pool.query(
        `INSERT INTO read_model_model_epoch_docs (document_id, landscape_id, version_id, created_epoch, role, superseded_epoch)
         VALUES ($1, $2, $3, 0, $4, 1)`, [base.documentId, WS.landscapeId, WS.versionId, MODEL_EPOCH_DOC_ROLES[0]])
      try {
        expect(await ask(base, paul.heads)).toEqual({ documentId: base.documentId, durable: false, forwarded: false })
      } finally {
        await database.pool.query('DELETE FROM read_model_model_epoch_docs WHERE document_id = $1', [base.documentId])
      }
    }, 30_000)

    it('two ModelMeta listed, or the document no longer listed, or a failed read: no', async () => {
      const paul = await record((doc) => { delete doc.objects.o2 })
      expect(await forwardNow(base.documentId)).toBe(true)
      modelMeta.change((doc) => { doc.deletedObjectIds.push('o2') })
      expect((await ask(base, paul.heads)).durable, 'control').toBe(true)
      const other = serverRepo.create<Record<string, unknown>>({ deletedObjectIds: ['o2'] })
      await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: other.documentId, kind: 'model-meta' }])
      expect((await ask(base, paul.heads)).durable).toBe(false)
      await database.pool.query('DELETE FROM read_model_static_documents WHERE document_id = $1', [other.documentId])
      expect((await ask(base, paul.heads)).durable, 'control').toBe(true)
      // Not judged: neither « safe » nor « missing », which lets a repoint write over it.
      const unsent = getHeads(A.change(A.clone(base.doc()!), (doc) => { doc.objects.o1.name = 'never sent' }))
      expect(await ask(base, unsent), 'control').toHaveProperty('missing', true)
      const notJudged = { documentId: base.documentId, durable: false }
      for (const failing of ['SELECT document_id FROM read_model_fenced_documents', 'in_conflict']) {
        const query = vi.spyOn(database.pool, 'query') as unknown as { mockImplementation(run: (...args: unknown[]) => unknown): void; mockRestore(): void }
        const real = Object.getPrototypeOf(database.pool).query as (...args: unknown[]) => unknown
        let failed = 0
        query.mockImplementation((...args) => {
          if (typeof args[0] === 'string' && args[0].includes(failing)) { failed += 1; return Promise.reject(new Error('read refused (injected)')) }
          return real.apply(database.pool, args)
        })
        try {
          expect([await ask(base, paul.heads), await ask(base, unsent)], failing).toEqual([notJudged, notJudged])
          expect(failed, 'void-run guard').toBeGreaterThan(1)
        } finally { query.mockRestore() }
      }
      await database.pool.query('DELETE FROM read_model_static_documents WHERE document_id = $1', [base.documentId])
      expect((await ask(base, paul.heads)).durable).toBe(false)
    }, 40_000)
  })
})
