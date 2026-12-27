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
 * The REAL bridge on the RESIDENT path (Phase-4 flags off): an object
 * deleted while the server cannot confirm it, then the default version moves.
 * Before this, the resident path journaled no delete, so the follow carried
 * nothing and the delete was lost with the badge at « Synced » (measured in
 * the browser).
 * Same fixture shape as `bridgeHeldDelete.test.ts` (boot-from-server),
 * with the model resident in sharded documents and no edits overlay.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DocHandle, type PeerId } from '@automerge/automerge-repo'
import * as repoModule from './repo'
import { repo } from './repo'
import * as durableSync from './durableSync'
import { pendingEntityIntents } from './entityIntents'
import type { ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  noteWorkspaceBinding,
  rememberResolvedWorkspace,
} from './workspaceBinding'
import { createMemoryKvStore, workspaceKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useEpochOverridesStore } from '../../stores/epochOverridesStore'
import { loadRepointOverrides } from './repointOverrides'
import { heldDeleteOf } from './epochOverrides'

vi.mock('../api/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/http')>(),
  apiFetch: vi.fn(async () => { throw new TypeError('Failed to fetch') }),
}))
const reads = vi.hoisted(() => ({
  fetchDiagramListPage: vi.fn(),
  fetchDiagramMeta: vi.fn(),
  fetchDiagramRender: vi.fn(),
}))
vi.mock('../modelQuery/diagrams', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagrams')>(),
  fetchDiagramListPage: reads.fetchDiagramListPage,
}))
vi.mock('../modelQuery/diagramMeta', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramMeta')>(),
  fetchDiagramMeta: reads.fetchDiagramMeta,
}))
vi.mock('../modelQuery/diagramRender', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramRender')>(),
  fetchDiagramRender: reads.fetchDiagramRender,
}))

const REF: WorkspaceRef = { landscapeId: 'default', versionId: 'current' }
const KEY = workspaceRefKey(REF)
const peer = 'server-peer' as PeerId

/** Every model shard handle the tests created, by url (the resident boot
 * resolves them through `getModelShardHandles`). */
const shardsByUrl = new Map<string, unknown>()

/** A version whose model is resident: one object shard, one connection
 * shard, a ModelMeta whose overlay write heads are those shards (as the server
 * creates every workspace), one empty registry shard. */
function versionGraph() {
  const objects = repo.create<Record<string, unknown>>({ objects: {} })
  const connections = repo.create<Record<string, unknown>>({ connections: {} })
  shardsByUrl.set(objects.url, objects)
  shardsByUrl.set(connections.url, connections)
  const meta = repo.create<ModelMeta>({
    objectShardUrls: [objects.url],
    connectionShardUrls: [connections.url],
    // What the server gives every workspace it creates (`buildModelMeta`):
    // the shards are their own overlay write heads. Without them this suite
    // passed while the browser's replay was refused on every pass.
    editsObjectShardUrl: objects.url,
    editsObjectShardUrls: [objects.url],
    editsConnectionShardUrl: connections.url,
    editsConnectionShardUrls: [connections.url],
    groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
    deletedObjectIds: [], deletedConnectionIds: [],
  } as unknown as ModelMeta)
  const shard = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const root = repo.create<RootDoc>({ modelUrl: '', modelMetaUrl: meta.url, shardUrls: [shard.url] } as unknown as RootDoc)
  return { root, meta, shard, objects, connections }
}
type Graph = ReturnType<typeof versionGraph>

const read = (handle: { doc(): unknown }) => handle.doc() as any
const copy = (from: unknown) => JSON.parse(JSON.stringify(from))
const intentOf = (kind: string, id: string) =>
  pendingEntityIntents.folded(KEY).find((intent) => intent.kind === kind && intent.id === id)

function mountVersion(graph: Graph, versionId: string) {
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId }, { from: 'root-fetch', rootUrl: graph.root.url })
    return graph.root as any
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(graph.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([graph.shard] as any)
}

async function boot(graph: Graph, versionId: string) {
  mountVersion(graph, versionId)
  const { startBridge, isBootFromServerActive } = await import('./bridge')
  await startBridge(REF)
  expect(isBootFromServerActive(), 'void-run guard: the resident path').toBe(false)
}

async function settleWrites(): Promise<void> {
  for (const ms of [300, 0, 0, 100, 0, 0]) await new Promise((resolve) => setTimeout(resolve, ms))
}

function resetStores() {
  useModelStore.setState({
    objects: [], connections: [], groups: [], domains: [], tags: [],
    diagrams: [], comments: [], flows: [], decisionRecords: [],
    currentDiagramId: null, selectedItems: [], workspaceReadOnly: false,
    pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [],
    pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [],
    deletedDiagramIds: [],
  })
  useAutomergeStatus.setState({
    status: 'connecting', ready: false, visualReady: false, editReady: false,
    projectedWorkspace: null, error: null, bootFallbackActive: false, workspaceRepointNotice: null,
  })
}

const incidentIn = (graph: Graph, objectId: string) =>
  Object.values(read(graph.connections).connections as Record<string, any>)
    .filter((c) => c.fromId === objectId || c.toId === objectId)
    .map((c) => copy(c))

/** What V2's server answers to the incident question. */
interface Server {
  /** False: a projector behind, no absence proof. */
  provable: boolean
  /** Connections V2's SERVER holds to X that this tab's V2 copy lacks (a
   * colleague's work not synced yet). */
  serverOnly?: (ids: { x: string; z: string }) => any[]
  /** At the click, the same, if different. */
  clickServerOnly?: (ids: { x: string; z: string }) => any[]
  /** V1's server answers too (default: only V2's, the outage being V1's). */
  v1Answers?: boolean
  /** Objects the server still holds though this tab's copy lacks them (a
   * write that never reached it: a tab killed before its save). */
  stillHolds?: (ids: { x: string }) => string[]
  /** Held before the answer (a slow server), per version. */
  gate?: (versionId: string) => Promise<void> | void
  /** Per request, instead of `provable` (one chunk proved, the next not). */
  provableFor?: (body: { objects?: string[]; connections?: string[]; incidentOf?: string[] }) => boolean
}

/**
 * Marie, resident in V1: X, Y, Z, her connection Y→X and a witness Y→Z. The
 * server stops confirming (offline: no durable-heads answer), she deletes X,
 * and the default moves to V2, a copy made before her delete — where Paul
 * may have drawn Z→X. Returns once the delete is journaled and the follow
 * started.
 */
async function deleteThenMove(paulInV2Local: boolean, server: Server, options: {
  before?: (ids: { x: string; v1: Graph; v2: Graph }) => void
  /** The tab closes right after the delete: the session ends before its SENT mark lands. */
  closeAtOnce?: boolean
  /** No binding frame: the default does not move during this session. */
  noBinding?: boolean
} = {}) {
  const v1 = versionGraph()
  const v2 = versionGraph()
  await boot(v1, 'V1')
  const add = (name: string) => useModelStore.getState().addObject({
    type: 'system', name, position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
  } as any)
  const [x, y, z] = ['X', 'Y', 'Z'].map(add)
  const mine = useModelStore.getState().addConnection({ fromId: y, toId: x, label: 'mine' } as any)
  const witness = useModelStore.getState().addConnection({ fromId: y, toId: z, label: 'witness' } as any)
  await vi.waitFor(() => expect(read(v1.connections).connections[witness], 'landed in V1').toBeTruthy(), { timeout: 5_000 })
  v2.objects.change((doc: any) => { for (const id of [x, y, z]) doc.objects[id] = copy(read(v1.objects).objects[id]) })
  v2.connections.change((doc: any) => { for (const id of [mine, witness]) doc.connections[id] = copy(read(v1.connections).connections[id]) })
  const paul = 'paul-z-x'
  const paulConnection = { id: paul, fromId: z, toId: x, label: 'Paul’s', type: 'solid' }
  if (paulInV2Local) v2.connections.change((doc: any) => { doc.connections[paul] = copy(paulConnection) })

  const asked: Array<{ versionId: string; incidentOf: string[] }> = []
  let clicking = false
  const { __setServerFetchForTest } = await import('../modelQuery/server')
  __setServerFetchForTest(async (url, init) => {
    const parsed = new URL(String(url), 'http://x')
    if (parsed.pathname !== '/api/model/durability-witness') throw new TypeError('Failed to fetch')
    const versionId = parsed.searchParams.get('versionId') ?? ''
    const body = JSON.parse(String(init?.body)) as { objects?: string[]; connections?: string[]; incidentOf?: string[] }
    const incidentOf = body.incidentOf ?? []
    asked.push({ versionId, incidentOf })
    await server.gate?.(versionId)
    if (versionId !== 'V2' && !(versionId === 'V1' && server.v1Answers)) throw new TypeError('Failed to fetch')
    const held = versionId === 'V1' ? v1 : v2
    const extra = (clicking && server.clickServerOnly ? server.clickServerOnly : server.serverOnly)?.({ x, z }) ?? []
    const incident = Object.fromEntries(incidentOf.map((id) => {
      const listed = new Map(incidentIn(held, id).map((c: any) => [c.id, c]))
      for (const c of extra) if (c.fromId === id || c.toId === id) listed.set(c.id, c)
      return [id, [...listed.values()]]
    }))
    const objects = Object.fromEntries((body.objects ?? []).filter((id) => read(held.objects).objects[id]).map((id) => [id, copy(read(held.objects).objects[id])]))
    const connections = Object.fromEntries((body.connections ?? []).filter((id) => read(held.connections).connections[id]).map((id) => [id, copy(read(held.connections).connections[id])]))
    for (const id of server.stillHolds?.({ x }) ?? []) if ((body.objects ?? []).includes(id)) objects[id] = { id }
    return new Response(JSON.stringify({
      landscapeId: 'default', versionId, absenceProvable: server.provableFor ? server.provableFor(body) : server.provable, objects, connections, batches: {}, incident,
    }))
  })

  let answer: (versionId: string) => void = () => undefined
  vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
  mountVersion(v2, 'V2')
  vi.spyOn(repo, 'peers', 'get').mockReturnValue([peer])
  // Offline as far as durability goes: nothing is ever confirmed.
  vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockRejectedValue(new TypeError('Failed to fetch'))
  if (!options.noBinding) noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
  options.before?.({ x, v1, v2 })
  useModelStore.getState().deleteObject(x)
  if (options.closeAtOnce) {
    // pagehide: the model write lands, the asynchronous SENT mark does not.
    const { stopBridge } = await import('./bridge')
    stopBridge()
  } else await settleWrites()
  return { v1, v2, x, y, z, mine, witness, paul, paulConnection, asked, answer, setClicking: (on: boolean) => { clicking = on } }
}

const gone = (graph: Graph, kind: 'objects' | 'connections', id: string) => read(graph[kind])[kind][id] === undefined

async function heldRowFor(id: string) {
  const rows = await loadRepointOverrides(workspaceKvStore())
  return rows.find((row) => row.entityId === id && heldDeleteOf(row as any) !== null)
}

describe('the real bridge on the resident path: a delete made offline survives a default-version change', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'false')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    setActiveWorkspaceRef(REF)
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    reads.fetchDiagramMeta.mockResolvedValue(undefined)
    resetStores()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'getModelShardHandles').mockImplementation(async (urls: readonly string[]) =>
      urls.map((url) => shardsByUrl.get(url)) as any)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    const { __setServerFetchForTest } = await import('../modelQuery/server')
    __setServerFetchForTest(null)
    stopBridge()
    repoModule.activeDocumentShare.beginSession('rc16: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    shardsByUrl.clear()
    localStorage.clear()
    // The journal is a module singleton; a record a test leaves
    // (a deferred delete) otherwise arms the next test's retry for it.
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    vi.restoreAllMocks()
  })

  it('the delete and its cascade are journaled, and written into V1 as SENT, not forgotten', async () => {
    const { v1, x, mine } = await deleteThenMove(false, { provable: true })
    expect(intentOf('object', x)?.op, 'the object delete is journaled').toBe('delete')
    expect(intentOf('connection', mine)?.op, 'so is its cascade').toBe('delete')
    expect(gone(v1, 'objects', x), 'void-run guard: written into V1').toBe(true)
    await vi.waitFor(() => expect(intentOf('object', x)?.sent?.workspace, 'SENT to V1 once flushed').toBe('default/V1'), { timeout: 5_000 })
    expect(intentOf('connection', mine)?.sent?.workspace).toBe('default/V1')
  }, 30_000)

  it('nothing new in V2: X and her connection are deleted there, no row', async () => {
    const { v2, x, y, mine, witness, answer } = await deleteThenMove(false, { provable: true })
    expect(intentOf('object', x)?.op, 'void-run guard: journaled').toBe('delete')
    const recorded = vi.spyOn(pendingEntityIntents, 'recordDelete')
    answer('V2')
    await vi.waitFor(() => expect(gone(v2, 'objects', x), 'X deleted in V2').toBe(true), { timeout: 12_000 })
    expect(gone(v2, 'connections', mine), 'her connection goes with X').toBe(true)
    expect(gone(v2, 'objects', y), 'void-run guard: Y kept').toBe(false)
    expect(gone(v2, 'connections', witness), 'void-run guard: the witness kept').toBe(false)
    expect(await heldRowFor(x)).toBeUndefined()
    // The replay's own deletes are not re-journaled (a fresh record would lose
    // `carried`): the record the replay sent to V2 is the carried one.
    await vi.waitFor(() => expect(intentOf('object', x)?.sent?.workspace).toBe('default/V2'), { timeout: 5_000 })
    expect(recorded, 'not re-recorded').not.toHaveBeenCalled()
  }, 30_000)

  it('Paul’s Z→X in this tab’s copy of V2: held as a row naming it, nothing deleted', async () => {
    const { v2, x, mine, paul, answer } = await deleteThenMove(true, { provable: true })
    answer('V2')
    await vi.waitFor(async () => expect(await heldRowFor(x), 'offered for review').toBeDefined(), { timeout: 12_000 })
    const row = await heldRowFor(x)
    expect(heldDeleteOf(row as any)?.connections.map((c) => c.id), 'the row names Paul’s').toContain(paul)
    expect(gone(v2, 'objects', x)).toBe(false)
    expect(gone(v2, 'connections', paul)).toBe(false)
    expect(gone(v2, 'connections', mine)).toBe(false)
  }, 30_000)

  it('Paul’s Z→X on the server, not synced to this tab yet: held as a row naming it, nothing deleted', async () => {
    const { v2, x, mine, paul, asked, answer } = await deleteThenMove(false, {
      provable: true,
      serverOnly: ({ x: target, z }) => [{ id: 'paul-z-x', fromId: z, toId: target, label: 'Paul’s', type: 'solid' }],
    })
    answer('V2')
    await vi.waitFor(async () => expect(await heldRowFor(x), 'offered for review').toBeDefined(), { timeout: 12_000 })
    const row = await heldRowFor(x)
    expect(heldDeleteOf(row as any)?.connections.map((c) => c.id), 'the row names the connection it has not seen').toContain(paul)
    expect(asked.some((call) => call.versionId === 'V2' && call.incidentOf.includes(x)), 'V2’s server was asked').toBe(true)
    expect(gone(v2, 'objects', x), 'X kept: deleting it would orphan Paul’s once synced').toBe(false)
    expect(gone(v2, 'connections', mine)).toBe(false)
  }, 30_000)

  it('V2’s server cannot prove its list: deferred, no row, nothing deleted, still journaled', async () => {
    const { v2, x, asked, answer } = await deleteThenMove(false, { provable: false })
    answer('V2')
    await vi.waitFor(() => expect(asked.some((call) => call.versionId === 'V2' && call.incidentOf.includes(x)), 'asked').toBe(true), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    expect(await heldRowFor(x), 'no row from an unproved list').toBeUndefined()
    expect(gone(v2, 'objects', x)).toBe(false)
    const intent = intentOf('object', x)
    expect(intent?.op, 'still journaled').toBe('delete')
    expect(intent?.sent, 'pending, so counted by the badge').toBeUndefined()
  }, 30_000)

  it('X back in the store by a local change before the move (an undo): the delete is forgotten, V2 keeps X', async () => {
    let before: { objects: any[]; connections: any[] } = { objects: [], connections: [] }
    const { v2, x, mine, answer } = await deleteThenMove(false, { provable: true }, {
      before: () => {
        const state = useModelStore.getState()
        before = { objects: state.objects, connections: state.connections }
      },
    })
    expect(intentOf('object', x)?.op, 'void-run guard: journaled').toBe('delete')
    // What the undo applies: the slices as they were (a local change).
    useModelStore.setState({ objects: before.objects, connections: before.connections })
    await settleWrites()
    expect(intentOf('object', x), 'the delete is forgotten').toBeUndefined()
    expect(intentOf('connection', mine), 'so is its cascade').toBeUndefined()
    // A marker only V2 holds: the tab has followed once it shows (a test that
    // ends mid-follow leaves the next test's session paused).
    const marker = 'v2-marker'
    v2.objects.change((doc: any) => { doc.objects[marker] = { id: marker, type: 'system', name: 'V2 only', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } })
    answer('V2')
    await vi.waitFor(() => expect(useModelStore.getState().objects.some((o) => o.id === marker), 'followed to V2').toBe(true), { timeout: 12_000 })
    await settleWrites()
    expect(gone(v2, 'objects', x)).toBe(false)
    expect(gone(v2, 'connections', mine)).toBe(false)
    expect(useModelStore.getState().objects.some((o) => o.id === x), 'X in the tab, in V2').toBe(true)
  }, 30_000)

  it('online: the server confirms V1’s heads and the journal drains (the badge can say Synced)', async () => {
    const { x, mine } = await deleteThenMove(false, { provable: true })
    await vi.waitFor(() => expect(intentOf('object', x)?.sent?.workspace).toBe('default/V1'), { timeout: 5_000 })
    vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
      documents.map(({ documentId }) => ({ documentId, durable: true })))
    // A later edit runs the durability round as the app does.
    useModelStore.getState().addObject({ type: 'system', name: 'later', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
    await vi.waitFor(() => {
      expect(intentOf('object', x), 'released').toBeUndefined()
      expect(intentOf('connection', mine)).toBeUndefined()
    }, { timeout: 12_000 })
  }, 30_000)

  describe('a session that ends before the SENT mark lands', () => {
    it('reopened in the same version: the record is tagged with it, and its replay marks it SENT, never deferred for good', async () => {
      const { v1, x, mine } = await deleteThenMove(false, { provable: true, v1Answers: true }, { closeAtOnce: true, noBinding: true })
      const left = intentOf('object', x)
      expect(left?.op, 'void-run guard: journaled').toBe('delete')
      expect(left?.sent, 'void-run guard: the session ended before the SENT mark').toBeUndefined()
      expect(left?.writtenInWorkspace, 'tagged with the version it was written into').toBe('default/V1')
      expect(gone(v1, 'objects', x), 'void-run guard: the write landed in V1').toBe(true)
      await boot(v1, 'V1')
      await vi.waitFor(() => {
        expect(intentOf('object', x)?.sent?.workspace, 'SENT on V1’s own documents').toBe('default/V1')
        expect(intentOf('connection', mine)?.sent?.workspace).toBe('default/V1')
      }, { timeout: 8_000 })
      vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
        documents.map(({ documentId }) => ({ documentId, durable: true })))
      useModelStore.getState().addObject({ type: 'system', name: 'later', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
      await vi.waitFor(() => expect(intentOf('object', x), 'released once the server confirms').toBeUndefined(), { timeout: 12_000 })
    }, 40_000)

    it('reopened in the same version, V1’s server unreachable: the local absence alone settles nothing; SENT once the server proves it', async () => {
      const server: Server = { provable: true }
      const { v1, x, asked } = await deleteThenMove(false, server, { closeAtOnce: true, noBinding: true })
      expect(intentOf('object', x)?.sent, 'void-run guard: pending').toBeUndefined()
      await boot(v1, 'V1')
      await vi.waitFor(() => expect(asked.some((call) => call.versionId === 'V1'), 'void-run guard: the server was asked').toBe(true), { timeout: 8_000 })
      await settleWrites()
      expect(intentOf('object', x)?.op, 'still journaled').toBe('delete')
      expect(intentOf('object', x)?.sent, 'not settled on a local absence').toBeUndefined()
      server.v1Answers = true
      await vi.waitFor(() => expect(intentOf('object', x)?.sent?.workspace, 'SENT once proved (the retry)').toBe('default/V1'), { timeout: 20_000 })
    }, 45_000)

    it('reopened in the same version, the server STILL holds X (the write never reached it): never settled, X stays journaled', async () => {
      const { v1, x, asked } = await deleteThenMove(false, { provable: true, v1Answers: true, stillHolds: ({ x }) => [x] }, { closeAtOnce: true, noBinding: true })
      await boot(v1, 'V1')
      await vi.waitFor(() => expect(asked.filter((call) => call.versionId === 'V1').length, 'void-run guard: asked').toBeGreaterThan(0), { timeout: 8_000 })
      await settleWrites()
      await settleWrites()
      expect(intentOf('object', x)?.op).toBe('delete')
      expect(intentOf('object', x)?.sent, 'pending, counted by the badge').toBeUndefined()
    }, 40_000)

    it('reopened after the default moved to V2: carried by its tag, so the rule of a carried delete holds — Paul’s Z→X makes a row, nothing deleted', async () => {
      const { v2, x, mine, paul } = await deleteThenMove(true, { provable: true }, { closeAtOnce: true, noBinding: true })
      expect(intentOf('object', x)?.sent, 'void-run guard: still pending').toBeUndefined()
      await boot(v2, 'V2')
      await vi.waitFor(async () => expect(await heldRowFor(x), 'offered for review').toBeDefined(), { timeout: 12_000 })
      expect(gone(v2, 'objects', x)).toBe(false)
      expect(gone(v2, 'connections', paul), 'Paul’s connection kept').toBe(false)
      expect(gone(v2, 'connections', mine)).toBe(false)
    }, 40_000)

    it('reopened after the default moved to V2, nothing new there: applied in V2', async () => {
      const { v2, x, mine } = await deleteThenMove(false, { provable: true }, { closeAtOnce: true, noBinding: true })
      await boot(v2, 'V2')
      await vi.waitFor(() => expect(gone(v2, 'objects', x), 'X deleted in V2').toBe(true), { timeout: 12_000 })
      expect(gone(v2, 'connections', mine), 'her connection goes with X').toBe(true)
    }, 40_000)
  })

  it('a copy of X still in V2’s documents after the replayed delete: not SENT, kept pending; SENT once the copy is gone', async () => {
    const { v2, x, answer } = await deleteThenMove(false, { provable: true })
    // V2's object shard as it is before the replay: it keeps serving X, as a
    // copy left in an overlay segment would.
    const before = read(v2.objects)
    expect(before.objects[x], 'void-run guard: X in V2').toBeTruthy()
    const stale = vi.spyOn(v2.objects, 'doc').mockReturnValue(before)
    answer('V2')
    await vi.waitFor(() => expect(stale, 'void-run guard: the replay read V2').toHaveBeenCalled(), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    expect(intentOf('object', x)?.op, 'still journaled').toBe('delete')
    expect(intentOf('object', x)?.sent, 'not SENT while a copy remains').toBeUndefined()
    stale.mockRestore()
    await vi.waitFor(() => expect(intentOf('object', x)?.sent?.workspace, 'SENT once gone (the retry)').toBe('default/V2'), { timeout: 20_000 })
  }, 45_000)

  it('the same with two object shards, the copy in one of them: EVERY shard must lack X, not one (kills "every to some")', async () => {
    const { v2, x, answer } = await deleteThenMove(false, { provable: true }, {
      before: ({ v2: graph }) => {
        const second = repo.create<Record<string, unknown>>({ objects: {} })
        shardsByUrl.set(second.url, second)
        graph.meta.change((doc: any) => { doc.objectShardUrls.push(second.url) })
      },
    })
    expect(read(v2.meta).objectShardUrls.length, 'void-run guard: two object shards').toBe(2)
    const before = read(v2.objects)
    expect(before.objects[x], 'void-run guard: X in V2').toBeTruthy()
    const stale = vi.spyOn(v2.objects, 'doc').mockReturnValue(before)
    answer('V2')
    await vi.waitFor(() => expect(stale, 'void-run guard: the replay read V2').toHaveBeenCalled(), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    expect(intentOf('object', x)?.op, 'still journaled').toBe('delete')
    expect(intentOf('object', x)?.sent, 'not SENT while one shard still holds X').toBeUndefined()
  }, 45_000)

  it('a carried delete of an object V2 never had: settled by the server’s absence, not left pending', async () => {
    let late = ''
    const { v2, x, answer } = await deleteThenMove(false, { provable: true }, {
      before: () => {
        late = useModelStore.getState().addObject({ type: 'system', name: 'late', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
        useModelStore.getState().deleteObject(late)
      },
    })
    expect(intentOf('object', late)?.op, 'void-run guard: journaled').toBe('delete')
    answer('V2')
    await vi.waitFor(() => expect(gone(v2, 'objects', x), 'void-run guard: the pass ran in V2').toBe(true), { timeout: 12_000 })
    await vi.waitFor(() => expect(intentOf('object', late)?.sent?.workspace, 'settled in V2, SENT there').toBe('default/V2'), { timeout: 8_000 })
  }, 40_000)

  it('the same, but V2’s server cannot prove absence: it waits, pending', async () => {
    let late = ''
    const { v2, asked, answer } = await deleteThenMove(false, { provable: false }, {
      before: () => {
        late = useModelStore.getState().addObject({ type: 'system', name: 'late', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
        useModelStore.getState().deleteObject(late)
      },
    })
    answer('V2')
    await vi.waitFor(() => expect(asked.some((call) => call.versionId === 'V2'), 'asked').toBe(true), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    expect(intentOf('object', late)?.op).toBe('delete')
    expect(intentOf('object', late)?.sent, 'still pending, counted by the badge').toBeUndefined()
    expect(gone(v2, 'objects', late), 'void-run guard').toBe(true)
  }, 40_000)

  it('deferred because the server could not prove its list, then it can: applied by the retry, without a reconnect', async () => {
    const server: Server = { provable: false }
    const { v2, x, mine, asked, answer } = await deleteThenMove(false, server)
    answer('V2')
    await vi.waitFor(() => expect(asked.some((call) => call.versionId === 'V2' && call.incidentOf.includes(x)), 'asked').toBe(true), { timeout: 12_000 })
    await settleWrites()
    expect(gone(v2, 'objects', x), 'void-run guard: deferred first').toBe(false)
    server.provable = true
    await vi.waitFor(() => expect(gone(v2, 'objects', x), 'applied by the retry').toBe(true), { timeout: 20_000 })
    expect(gone(v2, 'connections', mine)).toBe(true)
  }, 45_000)

  describe('the click, through the port the bridge installs on the resident path', () => {
    async function heldThenClick(server: Server) {
      const ids = await deleteThenMove(true, server)
      ids.answer('V2')
      await vi.waitFor(async () => expect(await heldRowFor(ids.x)).toBeDefined(), { timeout: 12_000 })
      const controller = await import('./epochOverridesController')
      await controller.refreshOverrides({ force: true })
      await vi.waitFor(() => expect(useEpochOverridesStore.getState().rows.some((row) => row.entityId === ids.x), 'offered').toBe(true), { timeout: 8_000 })
      const row = useEpochOverridesStore.getState().rows.find((r) => r.entityId === ids.x)!
      controller.heldConnectionsShown(row)
      ids.setClicking(true)
      const diagramId = useModelStore.getState().addDiagram({
        name: 'Review', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
      } as any)
      useModelStore.setState({ currentDiagramId: diagramId })
      await settleWrites()
      vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
        documents.map(({ documentId }) => ({ documentId, durable: true })))
      const result = await controller.reapplyChecked()
      expect(useEpochOverridesStore.getState().refusal, 'void-run guard: the click was not refused').toBeNull()
      expect(useEpochOverridesStore.getState().error, 'void-run guard: the click did not fail').toBeNull()
      await settleWrites()
      return { ...ids, row, result }
    }

    it('the list named is the list now: X and both connections go, in V2', async () => {
      const { v2, x, mine, paul, row, result } = await heldThenClick({ provable: true })
      expect(result?.reapplied).toContain(row.id)
      await vi.waitFor(() => expect(gone(v2, 'objects', x)).toBe(true), { timeout: 8_000 })
      expect(gone(v2, 'connections', paul), 'Paul’s goes with X, no orphan').toBe(true)
      expect(gone(v2, 'connections', mine)).toBe(true)
    }, 40_000)

    it('the server lists, at the click, a connection to X this tab does not hold yet: pulled, nothing deleted', async () => {
      const { v2, x, paul, row, result } = await heldThenClick({
        provable: true,
        clickServerOnly: ({ x: target, z }) => [{ id: 'later-z-x', fromId: z, toId: target, label: 'later', type: 'solid' }],
      })
      expect(result?.reapplied ?? []).not.toContain(row.id)
      expect(result?.pulled, 'pulled by the check').toContain(row.id)
      expect(gone(v2, 'objects', x)).toBe(false)
      expect(gone(v2, 'connections', paul)).toBe(false)
    }, 40_000)

    it('the server cannot prove its list at the click: pulled, nothing deleted', async () => {
      const ids = await deleteThenMove(true, { provable: true })
      ids.answer('V2')
      await vi.waitFor(async () => expect(await heldRowFor(ids.x)).toBeDefined(), { timeout: 12_000 })
      const controller = await import('./epochOverridesController')
      await controller.refreshOverrides({ force: true })
      await vi.waitFor(() => expect(useEpochOverridesStore.getState().rows.some((row) => row.entityId === ids.x)).toBe(true), { timeout: 8_000 })
      const row = useEpochOverridesStore.getState().rows.find((r) => r.entityId === ids.x)!
      controller.heldConnectionsShown(row)
      const { __setServerFetchForTest } = await import('../modelQuery/server')
      __setServerFetchForTest(async () => { throw new TypeError('Failed to fetch') })
      const diagramId = useModelStore.getState().addDiagram({
        name: 'Review', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
      } as any)
      useModelStore.setState({ currentDiagramId: diagramId })
      await settleWrites()
      const result = await controller.reapplyChecked()
      expect(result?.reapplied ?? []).not.toContain(row.id)
      expect(gone(ids.v2, 'objects', ids.x)).toBe(false)
      expect(gone(ids.v2, 'connections', ids.paul)).toBe(false)
    }, 40_000)
  })

  describe('the port drop rule, both sides', () => {
    async function rowOffered(ids: Awaited<ReturnType<typeof deleteThenMove>>) {
      ids.answer('V2')
      await vi.waitFor(async () => expect(await heldRowFor(ids.x)).toBeDefined(), { timeout: 12_000 })
    }
    async function click(ids: Awaited<ReturnType<typeof deleteThenMove>>) {
      const controller = await import('./epochOverridesController')
      await controller.refreshOverrides({ force: true })
      await vi.waitFor(() => expect(useEpochOverridesStore.getState().rows.some((row) => row.entityId === ids.x), 'offered').toBe(true), { timeout: 8_000 })
      const row = useEpochOverridesStore.getState().rows.find((r) => r.entityId === ids.x)!
      controller.heldConnectionsShown(row)
      ids.setClicking(true)
      const diagramId = useModelStore.getState().addDiagram({
        name: 'Review', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
      } as any)
      useModelStore.setState({ currentDiagramId: diagramId })
      await settleWrites()
      vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
        documents.map(({ documentId }) => ({ documentId, durable: true })))
      const result = await controller.reapplyChecked()
      await settleWrites()
      return { row, result }
    }

    it('a connection THIS session deleted in V2, still listed by the server: dropped, the click goes through (kills "never drop")', async () => {
      let extra: any[] = []
      const ids = await deleteThenMove(true, { provable: true, serverOnly: () => extra })
      await rowOffered(ids)
      // In V2, before the click, Marie deletes her Y→X herself; the server has
      // not received that delete yet and still lists it.
      const mineBefore = copy(read(ids.v2.connections).connections[ids.mine])
      expect(mineBefore, 'void-run guard: her connection is in V2').toBeTruthy()
      useModelStore.getState().deleteConnection(ids.mine)
      await settleWrites()
      expect(gone(ids.v2, 'connections', ids.mine), 'void-run guard: written into V2').toBe(true)
      extra = [mineBefore]
      const { row, result } = await click(ids)
      expect(result?.reapplied, 'her own delete is on its way: not a reason to pull').toContain(row.id)
      await vi.waitFor(() => expect(gone(ids.v2, 'objects', ids.x)).toBe(true), { timeout: 8_000 })
      expect(gone(ids.v2, 'connections', ids.paul)).toBe(true)
    }, 45_000)

    it('a connection a PREVIOUS session deleted (carried), held by V2’s server, not by this tab: pulled (kills "stop keeps the captured set")', async () => {
      let q = ''
      let qConnection: any = null
      const ids = await deleteThenMove(true, { provable: true, serverOnly: () => (qConnection ? [qConnection] : []) }, {
        before: ({ x }) => {
          const zId = useModelStore.getState().objects.find((o) => o.name === 'Z')!.id
          q = useModelStore.getState().addConnection({ fromId: zId, toId: x, label: 'Q' } as any)
          qConnection = { ...copy(useModelStore.getState().connections.find((c) => c.id === q)), id: q }
          useModelStore.getState().deleteConnection(q)
        },
      })
      expect(intentOf('connection', q)?.op, 'void-run guard: Q delete journaled in V1').toBe('delete')
      expect(gone(ids.v2, 'connections', q), 'void-run guard: this tab’s V2 copy lacks Q').toBe(true)
      await rowOffered(ids)
      const { row, result } = await click(ids)
      expect(result?.reapplied ?? [], 'Q would hang from nothing once synced').not.toContain(row.id)
      expect(gone(ids.v2, 'objects', ids.x)).toBe(false)
    }, 45_000)
  })

  it('the review names the list as it is NOW on the resident path — a colleague’s connection synced after the row was recorded (kills the controller’s resident branch)', async () => {
    const ids = await deleteThenMove(true, { provable: true })
    ids.answer('V2')
    await vi.waitFor(async () => expect(await heldRowFor(ids.x)).toBeDefined(), { timeout: 12_000 })
    // After the row was recorded, a colleague's Y→X reaches this tab's V2.
    const late = 'late-y-x'
    ids.v2.connections.change((doc: any) => { doc.connections[late] = { id: late, fromId: ids.y, toId: ids.x, label: 'late', type: 'solid' } })
    await vi.waitFor(() => expect(useModelStore.getState().connections.some((c) => c.id === late), 'void-run guard: synced into the tab').toBe(true), { timeout: 8_000 })
    const controller = await import('./epochOverridesController')
    await controller.refreshOverrides({ force: true })
    await vi.waitFor(() => expect(useEpochOverridesStore.getState().rows.some((row) => row.entityId === ids.x)).toBe(true), { timeout: 8_000 })
    const row = useEpochOverridesStore.getState().rows.find((r) => r.entityId === ids.x)!
    await vi.waitFor(() => expect(controller.heldConnectionsNow(row).map((c) => c.id), 'the review names the late connection').toContain(late), { timeout: 8_000 })
    controller.heldConnectionsShown(row)
    const diagramId = useModelStore.getState().addDiagram({
      name: 'Review', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {},
    } as any)
    useModelStore.setState({ currentDiagramId: diagramId })
    await settleWrites()
    vi.spyOn(durableSync, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
      documents.map(({ documentId }) => ({ documentId, durable: true })))
    const result = await controller.reapplyChecked()
    await settleWrites()
    expect(result?.reapplied, 'consented on the list shown').toContain(row.id)
    await vi.waitFor(() => expect(gone(ids.v2, 'objects', ids.x)).toBe(true), { timeout: 8_000 })
    expect(gone(ids.v2, 'connections', late), 'no orphan').toBe(true)
  }, 45_000)

  it('more than one chunk of deletes, the server still holding all of them: none settled (kills the chunk loop slicing)', async () => {
    const many: string[] = []
    const { v1, asked } = await deleteThenMove(false, { provable: true, v1Answers: true, stillHolds: () => many }, {
      closeAtOnce: true,
      noBinding: true,
      before: () => {
        for (let i = 0; i < 520; i += 1) {
          many.push(useModelStore.getState().addObject({ type: 'system', name: `bulk-${i}`, position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any))
        }
        for (const id of many) useModelStore.getState().deleteObject(id)
      },
    })
    expect(intentOf('object', many[519])?.op, 'void-run guard: journaled').toBe('delete')
    await boot(v1, 'V1')
    await vi.waitFor(() => expect(asked.filter((call) => call.versionId === 'V1').length, 'void-run guard: asked').toBeGreaterThan(0), { timeout: 8_000 })
    await settleWrites()
    await settleWrites()
    expect(gone(v1, 'objects', many[519]), 'void-run guard: the write landed').toBe(true)
    const settled = many.filter((id) => intentOf('object', id)?.sent !== undefined)
    expect(settled, 'the server holds every one: none settled').toEqual([])
  }, 90_000)

  it('an undone delete is forgotten ON DISK too — a hard kill after the undo does not bring it back (kills "forget not persisted")', async () => {
    let before: { objects: any[]; connections: any[] } = { objects: [], connections: [] }
    const { x, mine } = await deleteThenMove(false, { provable: true }, {
      noBinding: true,
      before: () => {
        const state = useModelStore.getState()
        before = { objects: state.objects, connections: state.connections }
      },
    })
    expect(intentOf('object', x)?.op, 'void-run guard: journaled').toBe('delete')
    useModelStore.setState({ objects: before.objects, connections: before.connections })
    await settleWrites()
    expect(intentOf('object', x), 'void-run guard: forgotten in memory').toBeUndefined()
    // Hard kill: no pagehide, the memory is lost; the next page load adopts what is on disk.
    const { durabilityKvStore } = await import('./durabilityNamespace')
    const { hydrateEntityIntents } = await import('./entityIntents')
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    await hydrateEntityIntents(durabilityKvStore(), KEY)
    expect(intentOf('object', x), 'not resurrected from disk').toBeUndefined()
    expect(intentOf('connection', mine), 'nor its cascade').toBeUndefined()
  }, 40_000)

  it('with overlay write heads, a journaled upsert is NOT replayed by the pass that applies the deletes (kills "overlay replays upserts")', async () => {
    let y = ''
    const { v2, x, answer } = await deleteThenMove(false, { provable: true }, {
      before: () => {
        const yObject = useModelStore.getState().objects.find((o) => o.name === 'Y')!
        y = yObject.id
        // An upsert left by an earlier session (a BFS one, or a flag flip).
        pendingEntityIntents.recordUpsert(KEY, 'object', y, { ...copy(yObject), name: 'Y renamed' } as any)
      },
    })
    expect(intentOf('object', y)?.op, 'void-run guard: the upsert is journaled').toBe('upsert')
    answer('V2')
    await vi.waitFor(() => expect(gone(v2, 'objects', x), 'void-run guard: the delete pass ran in V2').toBe(true), { timeout: 12_000 })
    await settleWrites()
    expect(read(v2.objects).objects[y].name, 'the upsert is refused under overlay content').toBe('Y')
    expect(intentOf('object', y)?.op, 'still journaled').toBe('upsert')
    expect(intentOf('object', y)?.sent, 'not consumed by the delete pass').toBeUndefined()
  }, 40_000)

  // Mutants that survived an earlier battery, closed.

  it('a connection shard unresolved at the SENT mark: the cascade’s delete stays pending, unknown is not absent (kills "unresolved counts as lacking")', async () => {
    const original = DocHandle.prototype.doc
    const { x, mine } = await deleteThenMove(false, { provable: true }, {
      noBinding: true,
      before: () => {
        vi.spyOn(DocHandle.prototype, 'doc').mockImplementation(function (this: DocHandle<unknown>) {
          const doc = original.call(this) as Record<string, unknown> | undefined
          if (!doc || !('connections' in doc)) return doc
          const limit = Error.stackTraceLimit
          Error.stackTraceLimit = 40
          const stack = new Error().stack ?? ''
          Error.stackTraceLimit = limit
          // Unresolved only for the check that decides SENT.
          return stack.includes('residentDocsLack') ? undefined : doc
        })
      },
    })
    expect(intentOf('object', x)?.sent, 'void-run guard: the SENT mark ran').toBeDefined()
    expect(intentOf('connection', mine)?.op, 'still journaled').toBe('delete')
    expect(intentOf('connection', mine)?.sent, 'its shard unread: not SENT').toBeUndefined()
  }, 40_000)

  it('a pass torn down while V2’s server answers: neither its plan nor its review row reaches the next session (kills the epoch recheck after the witness)', async () => {
    let open: () => void = () => undefined
    const opened = new Promise<void>((resolve) => { open = resolve })
    // Paul's Z→X, held by V2's server only: the stale plan would record a
    // review row (into the store, before its own epoch check) for a version
    // this tab no longer shows.
    const ids = await deleteThenMove(false, {
      provable: true,
      serverOnly: ({ x, z }) => [{ id: 'paul-z-x', fromId: z, toId: x, label: 'Paul’s', type: 'solid' }],
      gate: (versionId) => (versionId === 'V2' ? opened : undefined),
    })
    // V3, a later default holding X, whose server never answers.
    const v3 = versionGraph()
    v3.objects.change((doc: any) => { for (const id of [ids.x, ids.y, ids.z]) doc.objects[id] = copy(read(ids.v2.objects).objects[id]) })
    v3.connections.change((doc: any) => { for (const id of [ids.mine, ids.witness]) doc.connections[id] = copy(read(ids.v2.connections).connections[id]) })
    ids.answer('V2')
    await vi.waitFor(() => expect(ids.asked.some((call) => call.versionId === 'V2' && call.incidentOf.includes(ids.x)), 'void-run guard: the V2 pass waits on its server').toBe(true), { timeout: 8_000 })
    const { stopBridge } = await import('./bridge')
    stopBridge()
    await boot(v3, 'V3')
    expect(useModelStore.getState().objects.some((o) => o.id === ids.x), 'void-run guard: V3 holds X').toBe(true)
    open()
    await settleWrites()
    await settleWrites()
    expect(ids.asked.some((call) => call.versionId === 'V3'), 'void-run guard: V3’s own pass asked').toBe(true)
    expect(gone(v3, 'objects', ids.x), 'V3’s server never answered: X stays in V3').toBe(false)
    expect(intentOf('object', ids.x)?.op, 'still journaled').toBe('delete')
    expect(intentOf('object', ids.x)?.sent, 'not SENT on V2’s answer').toBeUndefined()
    expect(await heldRowFor(ids.x), 'no review row from the stale pass').toBeUndefined()
  }, 45_000)

  it('more than one chunk, the second unproved: no delete of the first chunk is applied either (kills the all-or-nothing wipe)', async () => {
    const many: string[] = []
    const ids = await deleteThenMove(false, { provable: true, provableFor: (body) => !(body.incidentOf ?? []).includes(many[519]) }, {
      before: ({ v2 }) => {
        for (let i = 0; i < 520; i += 1) {
          many.push(useModelStore.getState().addObject({ type: 'system', name: `bulk-${i}`, position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any))
        }
        const byId = new Map(useModelStore.getState().objects.map((o) => [o.id, o]))
        v2.objects.change((doc: any) => { for (const id of many) doc.objects[id] = copy(byId.get(id)) })
        for (const id of many) useModelStore.getState().deleteObject(id)
      },
    })
    ids.answer('V2')
    await vi.waitFor(() => expect(ids.asked.some((call) => call.versionId === 'V2' && call.incidentOf.includes(many[519])), 'void-run guard: the unproved chunk was asked').toBe(true), { timeout: 15_000 })
    await settleWrites()
    await settleWrites()
    expect(ids.asked.filter((call) => call.versionId === 'V2' && call.incidentOf.length > 0).length, 'void-run guard: more than one chunk').toBeGreaterThan(1)
    expect(many.filter((id) => gone(ids.v2, 'objects', id)), 'one chunk unproved: nothing applied').toEqual([])
    expect(gone(ids.v2, 'objects', ids.x)).toBe(false)
  }, 90_000)

  it('a derived (lower) edge touching X is not named in the review (kills "lower kept")', async () => {
    const ids = await deleteThenMove(true, { provable: true })
    ids.answer('V2')
    await vi.waitFor(async () => expect(await heldRowFor(ids.x)).toBeDefined(), { timeout: 12_000 })
    const lower = { id: 'lower:X-Y', fromId: ids.x, toId: ids.y, kind: 'lower', type: 'dashed', label: '' }
    useModelStore.setState({ connections: [...useModelStore.getState().connections, lower as any] })
    const controller = await import('./epochOverridesController')
    await controller.refreshOverrides({ force: true })
    await vi.waitFor(() => expect(useEpochOverridesStore.getState().rows.some((row) => row.entityId === ids.x)).toBe(true), { timeout: 8_000 })
    const row = useEpochOverridesStore.getState().rows.find((r) => r.entityId === ids.x)!
    expect(useModelStore.getState().connections.some((c) => c.id === lower.id), 'void-run guard: the store holds it').toBe(true)
    const named = controller.heldConnectionsNow(row).map((c) => c.id)
    expect(named, 'void-run guard: Paul’s is named').toContain(ids.paul)
    expect(named).not.toContain(lower.id)
  }, 45_000)
})
