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

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { WebSocketServer } from 'ws'
import * as A from '@automerge/automerge'
import { getChanges, getHeads } from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle, type DocumentId, type PeerId } from '@automerge/automerge-repo'
import { NodeWSServerAdapter, BrowserWebSocketClientAdapter } from '@automerge/automerge-repo-network-websocket'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { AuthenticatedWSServerAdapter } from '../automergeServer.js'
import { createSyncWriteGate } from '../syncWriteGate.js'
import { buildBaselineWriteFence } from '../rbac/docScope.js'
import { ensureReadModelSchema } from './schema.js'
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

function client(port: number, peerId: string): { repo: Repo; close: () => Promise<void> } {
  const adapter = new BrowserWebSocketClientAdapter(`ws://127.0.0.1:${port}`)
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
    http = createServer()
    wss = new WebSocketServer({ noServer: true })
    http.on('upgrade', (req, socket, headBytes) => wss.handleUpgrade(req, socket, headBytes, (ws) => wss.emit('connection', ws, req)))
    type WssParam = ConstructorParameters<typeof NodeWSServerAdapter>[0]
    const adapter = new AuthenticatedWSServerAdapter(wss as unknown as WssParam)
    serverRepo = new Repo({ network: [adapter], sharePolicy: async () => true })
    projector = new StaticDeltaProjector(serverRepo, database.pool)
    const forwarder = buildFencedChangeForwarder({
      pool: database.pool,
      authorize: async () => {
        if (authorizeFaults > 0) {
          authorizeFaults -= 1
          throw new Error('the permission lookup failed (injected)')
        }
        return authorized
      },
      // The production remedy (automergeServer.ts): a new sync session.
      onUnrecorded: (peerId) => { reconnects += Number(adapter.reconnectPeer(peerId, 'test')) },
      onRecorded: (key, documentId) => { if (forwardingOn) projector.noteFencedChanges(key, documentId) },
      serverDoc: (documentId) => {
        const handle = serverRepo.handles[documentId as DocumentId]
        return handle?.isReady() ? handle.doc() : undefined
      },
      log: () => undefined,
    })
    // The production wiring (automergeServer.ts): the REAL fence, its drop
    // handed to the forwarder. No RBAC gate: the AUTH=off chain.
    adapter.baselineWriteFence = createSyncWriteGate({
      stage: () => 'on',
      canWrite: buildBaselineWriteFence(database.pool),
      onDropped: (message) => forwarder({
        peerId: String(message.senderId), documentId: String(message.documentId), data: message.data,
      }),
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

  async function open<T>(peer: string, url: AutomergeUrl): Promise<{ repo: Repo; handle: DocHandle<T> }> {
    const tab = client(port, peer)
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
})
