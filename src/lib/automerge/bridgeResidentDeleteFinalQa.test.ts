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
 * Before the fix the resident path journaled no delete, so the follow carried
 * nothing and the delete was lost with the badge at « Synced » (measured in
 * the browser).
 * Same fixture shape as `bridgeHeldDelete.test.ts` (boot-from-server),
 * copied from `bridgeResidentDelete.test.ts` with one server option added
 * (`stillHoldsConnections`),
 * with the model resident in sharded documents and no edits overlay.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type PeerId } from '@automerge/automerge-repo'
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
function versionGraph(twoObjectShards = false) {
  const objects = repo.create<Record<string, unknown>>({ objects: {} })
  const objects2 = twoObjectShards ? repo.create<Record<string, unknown>>({ objects: {} }) : null
  if (objects2) shardsByUrl.set(objects2.url, objects2)
  const connections = repo.create<Record<string, unknown>>({ connections: {} })
  shardsByUrl.set(objects.url, objects)
  shardsByUrl.set(connections.url, connections)
  const meta = repo.create<ModelMeta>({
    objectShardUrls: objects2 ? [objects.url, objects2.url] : [objects.url],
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
  /** Connections the server still holds though this tab’s copy lacks them. */
  stillHoldsConnections?: () => string[]
  /** The incident list is left out of the answer for these objects (a malformed list). */
  noIncidentFor?: (ids: { x: string }) => string[]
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
  /** V2 holds a second, empty object shard. */
  v2TwoObjectShards?: boolean
} = {}) {
  const v1 = versionGraph()
  const v2 = versionGraph(options.v2TwoObjectShards === true)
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
    const withoutList = new Set(server.noIncidentFor?.({ x }) ?? [])
    const incident = Object.fromEntries(incidentOf.filter((id) => !withoutList.has(id)).map((id) => {
      const listed = new Map(incidentIn(held, id).map((c: any) => [c.id, c]))
      for (const c of extra) if (c.fromId === id || c.toId === id) listed.set(c.id, c)
      return [id, [...listed.values()]]
    }))
    const objects = Object.fromEntries((body.objects ?? []).filter((id) => read(held.objects).objects[id]).map((id) => [id, copy(read(held.objects).objects[id])]))
    const connections = Object.fromEntries((body.connections ?? []).filter((id) => read(held.connections).connections[id]).map((id) => [id, copy(read(held.connections).connections[id])]))
    for (const id of server.stillHolds?.({ x }) ?? []) if ((body.objects ?? []).includes(id)) objects[id] = { id }
    const askedConnections = new Set(body.connections ?? [])
    for (const id of server.stillHoldsConnections?.() ?? []) if (askedConnections.has(id)) connections[id] = { id }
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

describe('the resident delete journal, mutation survivors', () => {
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

  // Mutation survivors that
  // change a value written to the journal in a reachable state.

  it('a previous session’s pending delete is not marked SENT by this session’s model write on a local absence alone (kills "acknowledge takes any pending delete")', async () => {
    // The tab closed before its SENT mark; reopened in V1 while V1’s server
    // cannot answer. The user edits: the model write runs.
    const { v1, x, mine, asked } = await deleteThenMove(false, { provable: true }, { closeAtOnce: true, noBinding: true })
    expect(intentOf('object', x)?.sent, 'void-run guard: pending').toBeUndefined()
    expect(gone(v1, 'objects', x), 'void-run guard: the write landed in V1').toBe(true)
    await boot(v1, 'V1')
    await vi.waitFor(() => expect(asked.some((call) => call.versionId === 'V1'), 'void-run guard: the replay asked V1').toBe(true), { timeout: 8_000 })
    // A delete of this session (so the SENT mark of the model write has work).
    const y = useModelStore.getState().objects.find((o) => o.name === 'Y')!.id
    useModelStore.getState().deleteObject(y)
    await vi.waitFor(() => expect(intentOf('object', y)?.sent?.workspace, 'void-run guard: this session’s own delete was SENT').toBe('default/V1'), { timeout: 8_000 })
    await settleWrites()
    expect(intentOf('object', x)?.op, 'still journaled').toBe('delete')
    expect(intentOf('object', x)?.sent, 'not SENT: the server never proved it absent').toBeUndefined()
    expect(intentOf('connection', mine)?.sent, 'nor its cascade').toBeUndefined()
  }, 40_000)

  it('the server proves absence but leaves one carried object’s list out: nothing is settled on that answer (kills "a missing list keeps the proof")', async () => {
    let late = ''
    const { v2, x, asked, answer } = await deleteThenMove(false, { provable: true, noIncidentFor: ({ x: target }) => [target] }, {
      before: () => {
        late = useModelStore.getState().addObject({ type: 'system', name: 'late', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
        useModelStore.getState().deleteObject(late)
      },
    })
    expect(intentOf('object', late)?.op, 'void-run guard: journaled').toBe('delete')
    answer('V2')
    await vi.waitFor(() => expect(asked.some((call) => call.versionId === 'V2' && call.incidentOf.includes(x)), 'void-run guard: asked').toBe(true), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    expect(gone(v2, 'objects', x), 'X deferred: no list').toBe(false)
    expect(intentOf('object', late)?.sent, 'an answer missing a list proves nothing: still pending').toBeUndefined()
  }, 40_000)

  it('the delete is on disk at once — a hard kill before the model write keeps it (kills "capture not persisted")', async () => {
    const v1 = versionGraph()
    await boot(v1, 'V1')
    const x = useModelStore.getState().addObject({ type: 'system', name: 'X', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } } as any)
    await vi.waitFor(() => expect(read(v1.objects).objects[x], 'landed in V1').toBeTruthy(), { timeout: 5_000 })
    await settleWrites()
    useModelStore.getState().deleteObject(x)
    // The memory store's writes are promise chains: let them run, not the
    // write debounce.
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(gone(v1, 'objects', x), 'void-run guard: the model write has not run yet').toBe(false)
    expect(intentOf('object', x)?.op, 'void-run guard: journaled in memory').toBe('delete')
    // Hard kill: no pagehide, the memory is lost; the next page load adopts what is on disk.
    const { durabilityKvStore } = await import('./durabilityNamespace')
    const { hydrateEntityIntents } = await import('./entityIntents')
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    await hydrateEntityIntents(durabilityKvStore(), KEY)
    expect(intentOf('object', x)?.op, 'on disk before the write').toBe('delete')
  }, 30_000)

  it('reopened in the same version, the server STILL holds her connection (the write never reached it): the connection delete is never settled (kills "connections judged against the objects answer")', async () => {
    let held: string[] = []
    const { v1, x, mine, asked } = await deleteThenMove(false, { provable: true, v1Answers: true, stillHoldsConnections: () => held }, { closeAtOnce: true, noBinding: true })
    held = [mine]
    expect(gone(v1, 'connections', mine), 'void-run guard: the write landed in this tab’s V1').toBe(true)
    await boot(v1, 'V1')
    await vi.waitFor(() => expect(asked.filter((call) => call.versionId === 'V1').length, 'void-run guard: asked').toBeGreaterThan(0), { timeout: 8_000 })
    await vi.waitFor(() => expect(intentOf('object', x)?.sent?.workspace, 'void-run guard: the pass settled X, which the server lacks').toBe('default/V1'), { timeout: 8_000 })
    await settleWrites()
    expect(intentOf('connection', mine)?.op, 'still journaled').toBe('delete')
    expect(intentOf('connection', mine)?.sent, 'the server holds it: pending, counted by the badge').toBeUndefined()
  }, 40_000)

  it('more than one chunk of CONNECTION deletes, the server still holding all of them: none settled (kills "chunk count ignores connections")', async () => {
    const many: string[] = []
    const { v1, asked } = await deleteThenMove(false, { provable: true, v1Answers: true, stillHoldsConnections: () => many }, {
      closeAtOnce: true,
      noBinding: true,
      before: () => {
        const objects = useModelStore.getState().objects
        const yId = objects.find((o) => o.name === 'Y')!.id
        const zId = objects.find((o) => o.name === 'Z')!.id
        for (let i = 0; i < 520; i += 1) {
          many.push(useModelStore.getState().addConnection({ fromId: yId, toId: zId, label: `bulk-${i}` } as any))
        }
        for (const id of many) useModelStore.getState().deleteConnection(id)
      },
    })
    expect(intentOf('connection', many[519])?.op, 'void-run guard: journaled').toBe('delete')
    await boot(v1, 'V1')
    await vi.waitFor(() => expect(asked.filter((call) => call.versionId === 'V1').length, 'void-run guard: asked').toBeGreaterThan(0), { timeout: 8_000 })
    await settleWrites()
    await settleWrites()
    expect(gone(v1, 'connections', many[519]), 'void-run guard: the write landed').toBe(true)
    const settled = many.filter((id) => intentOf('connection', id)?.sent !== undefined)
    expect(settled, 'the server holds every one: none settled').toEqual([])
  }, 90_000)

  it('a pass torn down while V2’s server answers records no review row from that answer into the next session (kills the epoch recheck after the witness)', async () => {
    let open: () => void = () => undefined
    const opened = new Promise<void>((resolve) => { open = resolve })
    // V2's server lists Paul's Z→X, which this tab's copy lacks: a held delete
    // IF a plan were made on that answer.
    const ids = await deleteThenMove(false, {
      provable: true,
      serverOnly: ({ x: target, z }) => [{ id: 'paul-z-x', fromId: z, toId: target, label: 'Paul’s', type: 'solid' }],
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
    expect(await heldRowFor(ids.x), 'no row made of V2’s answer and V3’s documents').toBeUndefined()
    expect(gone(v3, 'objects', ids.x)).toBe(false)
  }, 45_000)

  it('the server proves its list only after the FIRST retry: still applied, the retry re-arms (kills "one retry ever")', async () => {
    // Unproved for the boot passes and the first retry (10 s), proved from
    // 15 s on: only a second retry (10 s + 20 s) can apply the delete.
    let armedAt = Number.POSITIVE_INFINITY
    const incidentCallsAt: number[] = []
    const { v2, x, mine, asked, answer } = await deleteThenMove(false, {
      provable: true,
      provableFor: (body) => {
        if ((body.incidentOf ?? []).length === 0) return true
        const elapsed = Date.now() - armedAt
        incidentCallsAt.push(elapsed)
        return elapsed > 15_000
      },
    })
    armedAt = Date.now()
    answer('V2')
    await vi.waitFor(() => expect(asked.some((call) => call.versionId === 'V2' && call.incidentOf.includes(x)), 'asked').toBe(true), { timeout: 12_000 })
    await vi.waitFor(() => expect(incidentCallsAt.some((at) => at >= 9_000 && at <= 15_000), 'void-run guard: the first retry ran, unproved').toBe(true), { timeout: 20_000 })
    expect(gone(v2, 'objects', x), 'void-run guard: not applied yet').toBe(false)
    await vi.waitFor(() => expect(gone(v2, 'objects', x), 'applied by the second retry').toBe(true), { timeout: 30_000 })
    expect(gone(v2, 'connections', mine)).toBe(true)
  }, 75_000)

  it('two object shards in V2, a copy of X left in one after the replayed delete: not SENT (kills "some shard lacks it")', async () => {
    const { v2, x, answer } = await deleteThenMove(false, { provable: true }, { v2TwoObjectShards: true })
    const meta = read(v2.meta)
    expect(meta.objectShardUrls.length, 'void-run guard: two object shards in V2').toBe(2)
    const before = read(v2.objects)
    expect(before.objects[x], 'void-run guard: X in V2’s first shard').toBeTruthy()
    // The first shard keeps serving X after the replay, as a copy left behind would.
    const stale = vi.spyOn(v2.objects, 'doc').mockReturnValue(before)
    answer('V2')
    await vi.waitFor(() => expect(stale, 'void-run guard: the replay read V2').toHaveBeenCalled(), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    expect(intentOf('object', x)?.op, 'still journaled').toBe('delete')
    expect(intentOf('object', x)?.sent, 'not SENT while one shard still holds X').toBeUndefined()
    stale.mockRestore()
  }, 45_000)
})
