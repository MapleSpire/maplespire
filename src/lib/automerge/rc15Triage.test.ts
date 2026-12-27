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
 * Triage of the second QA's mutation survivors (on 0283c565a): the states that
 * tell a surviving mutant apart from the final code, driven through the REAL
 * bridge under boot-from-server (the bridgeSeedStaleServer.test.ts fixture,
 * copied). Each case names the mutant it was written against.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { entityIntentTabId, pendingEntityIntents } from './entityIntents'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import type { ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  rememberResolvedWorkspace,
} from './workspaceBinding'
import { createMemoryKvStore, workspaceKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { __setServerFetchForTest } from '../modelQuery/server'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { loadRepointOverrides } from './repointOverrides'
import * as handleRetry from './handleRetry'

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
const WITNESS = '/api/model/durability-witness'

function versionGraph() {
  const objectBase = repo.create<Record<string, unknown>>({ objects: {} })
  const connectionBase = repo.create<Record<string, unknown>>({ connections: {} })
  const objectHead = repo.create<Record<string, unknown>>({ objects: {}, writeHeadVersion: 1 })
  const connectionHead = repo.create<Record<string, unknown>>({ connections: {}, writeHeadVersion: 1 })
  const meta = repo.create<ModelMeta>({
    objectShardUrls: [objectBase.url],
    connectionShardUrls: [connectionBase.url],
    editsOverlayWriteHeadVersion: OVERLAY_WRITE_HEAD_VERSION,
    editsObjectShardUrl: objectHead.url,
    editsConnectionShardUrl: connectionHead.url,
    editsObjectShardUrls: [objectHead.url],
    editsConnectionShardUrls: [connectionHead.url],
    groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
    deletedObjectIds: [], deletedConnectionIds: [],
  } as unknown as ModelMeta)
  const shard = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const root = repo.create<RootDoc>({
    modelUrl: '',
    modelMetaUrl: meta.url,
    shardUrls: [shard.url],
  } as unknown as RootDoc)
  return { root, meta, shard, objectHead, connectionHead }
}
type Graph = ReturnType<typeof versionGraph>

const read = (handle: { doc(): unknown }) => handle.doc() as any
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))

async function boot(graph: Graph) {
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V1' }, { from: 'root-fetch', rootUrl: graph.root.url })
    return graph.root as any
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(graph.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([graph.shard] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
  const { startBridge, isBootFromServerActive } = await import('./bridge')
  await startBridge(REF)
  expect(isBootFromServerActive()).toBe(true)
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

/** The read model: `serverAnswers[path]`, 404 otherwise; every path asked
 * goes to `seen`; `status` forces a status; `onAsked` runs before answering. */
const serverAnswers = new Map<string, unknown>()
function readModel(o: {
  seen?: string[]
  status?: (path: string) => number | undefined
  onAsked?: (path: string) => void
} = {}): void {
  __setServerFetchForTest(async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname
    o.seen?.push(path)
    o.onAsked?.(path)
    const forced = o.status?.(path)
    if (forced !== undefined) return new Response('{}', { status: forced })
    const body = serverAnswers.get(path)
    if (body === undefined) return new Response('{}', { status: 404 })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
}

const conn = (id: string, over: Record<string, unknown> = {}) => ({ id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'd', ...over })
const obj = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'system', name: 'drawn', description: 'd', position: { x: 0, y: 0 }, size: { width: 200, height: 100 }, ...over,
})

/** An edit journaled by a dead tab: `label`/`name` typed over `baseline`. */
function edit(kind: 'object' | 'connection', id: string, revision: number, extra: Record<string, unknown> = {}) {
  const isC = kind === 'connection'
  const base = isC ? conn(id) : obj(id)
  const field = isC ? 'label' : 'name'
  return {
    workspaceKey: KEY, revision, recordedAt: 1_000, kind, op: 'upsert', id,
    snapshot: { ...base, [field]: 'A replayed' }, baseline: base, typed: [field], ...extra,
  }
}

async function journal(records: unknown[]): Promise<void> {
  pendingEntityIntents.__forgetInMemoryForTest(KEY)
  const { durabilityKvStore } = await import('./durabilityNamespace')
  // Only what the dead tab left: this page is another one.
  await durabilityKvStore().del(`pending-entity-intents:v5:tab:${entityIntentTabId}`)
  await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', records)
  await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
}

const connDocs = (g: Graph) => read(g.connectionHead).connections as Record<string, any>
const substrateReadsOf = (asked: string[], kind: 'object' | 'connection') => asked.filter((p) => p.startsWith(`/api/model/${kind}/`))

describe('triage of the mutation survivors of the seed and replay rebase', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    localStorage.setItem('maplespire:serverReadModel', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    setActiveWorkspaceRef(REF)
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    reads.fetchDiagramMeta.mockResolvedValue(undefined)
    serverAnswers.clear()
    readModel()
    resetStores()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    __setServerFetchForTest(null)
    repoModule.activeDocumentShare.beginSession('rc15 triage: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    localStorage.clear()
    vi.restoreAllMocks()
  })

  // Creations (no baseline) asked for a substrate take cap slots; the
  // edit after them is then written without the colleague's compacted field.
  it('50 creations journaled before an edit do not take the substrate cap: the edit keeps the colleague\'s compacted field', async () => {
    const v1 = versionGraph()
    const created = Array.from({ length: 50 }, (_, i) => `k-tri-m18-new-${i}`)
    const target = 'k-tri-m18-edit'
    await journal([
      ...created.map((id, i) => ({ workspaceKey: KEY, revision: i + 1, recordedAt: 1_000, kind: 'connection', op: 'upsert', id, snapshot: conn(id, { label: 'A created' }) })),
      edit('connection', target, 51),
    ])
    serverAnswers.set(`/api/model/connection/${target}`, { connection: conn(target, { description: 'compacted by a colleague' }) })
    const asked: string[] = []
    readModel({ seen: asked })
    await boot(v1)
    await vi.waitFor(() => expect(connDocs(v1)[target]?.label, 'void-run guard: the edit written').toBe('A replayed'), { timeout: 10_000 })
    await settleWrites()
    expect(connDocs(v1)[target]?.description, 'the colleague\'s compacted field in the document').toBe('compacted by a colleague')
    expect(substrateReadsOf(asked, 'connection'), 'substrate reads: the edit only').toEqual([`/api/model/connection/${target}`])
  }, 30_000)

  // Edits of entities the overlay holds (no witness question, so never
  // "unanswered") asked for a substrate take cap slots.
  it('50 edits of entities the overlay holds do not take the substrate cap: the unanswered edit keeps the colleague\'s compacted field', async () => {
    const v1 = versionGraph()
    const held = Array.from({ length: 50 }, (_, i) => `k-tri-m19-held-${i}`)
    v1.connectionHead.change((doc: any) => { for (const id of held) doc.connections[id] = conn(id) })
    const target = 'k-tri-m19-edit'
    await journal([...held.map((id, i) => edit('connection', id, i + 1)), edit('connection', target, 51)])
    serverAnswers.set(`/api/model/connection/${target}`, { connection: conn(target, { description: 'compacted by a colleague' }) })
    const asked: string[] = []
    readModel({ seen: asked })
    await boot(v1)
    await vi.waitFor(() => expect(connDocs(v1)[target]?.label, 'void-run guard: the edit written').toBe('A replayed'), { timeout: 10_000 })
    await settleWrites()
    expect(connDocs(v1)[target]?.description, 'the colleague\'s compacted field in the document').toBe('compacted by a colleague')
    expect(substrateReadsOf(asked, 'connection'), 'substrate reads: the unanswered edit only').toEqual([`/api/model/connection/${target}`])
  }, 30_000)

  // A CARRIED record (planned apart, its substrate unused) asked
  // for a substrate takes a cap slot.
  it('50 carried records journaled before an edit do not take the substrate cap: the edit keeps the colleague\'s compacted field', async () => {
    const v1 = versionGraph()
    const carried = Array.from({ length: 50 }, (_, i) => `k-tri-m40-carried-${i}`)
    const target = 'k-tri-m40-edit'
    await journal([
      ...carried.map((id, i) => edit('connection', id, i + 1, { carried: true, carriedTyped: ['label'] })),
      edit('connection', target, 51),
    ])
    serverAnswers.set(`/api/model/connection/${target}`, { connection: conn(target, { description: 'compacted by a colleague' }) })
    const asked: string[] = []
    readModel({ seen: asked })
    await boot(v1)
    await vi.waitFor(() => expect(connDocs(v1)[target]?.label, 'void-run guard: the edit written').toBe('A replayed'), { timeout: 10_000 })
    await settleWrites()
    expect(connDocs(v1)[target]?.description, 'the colleague\'s compacted field in the document').toBe('compacted by a colleague')
    expect(substrateReadsOf(asked, 'connection'), 'substrate reads: the ordinary edit only').toEqual([`/api/model/connection/${target}`])
  }, 30_000)

  // 51 unanswered object edits fill the cap; connections get none (a
  // negative slice would still read some).
  it('51 unanswered object edits and 2 connection edits: 50 substrate reads in all, none for a connection', async () => {
    const v1 = versionGraph()
    const objects = Array.from({ length: 51 }, (_, i) => `o-tri-n25-${i}`)
    const connections = ['k-tri-n25-0', 'k-tri-n25-1']
    await journal([
      ...objects.map((id, i) => edit('object', id, i + 1)),
      ...connections.map((id, i) => edit('connection', id, 100 + i)),
    ])
    for (const id of connections) serverAnswers.set(`/api/model/connection/${id}`, { connection: conn(id, { description: 'compacted by a colleague' }) })
    const asked: string[] = []
    readModel({ seen: asked })
    await boot(v1)
    await vi.waitFor(() => expect(connections.map((id) => connDocs(v1)[id]?.label), 'void-run guard: the connections written').toEqual(['A replayed', 'A replayed']), { timeout: 10_000 })
    await settleWrites()
    expect(connections.map((id) => connDocs(v1)[id]?.description), 'beyond the cap: written as journaled, no substrate merged').toEqual(['d', 'd'])
    expect(substrateReadsOf(asked, 'object').length, 'object substrate reads').toBe(50)
    expect(substrateReadsOf(asked, 'connection'), 'connection substrate reads (cap reached by the objects)').toEqual([])
  }, 30_000)

  // A STAMPED record (its write never reached the server: the batch is
  // not landed) that the witness answers is replayed; it gets its edit base
  // like an unstamped one, so a colleague's write into the overlay before the
  // replay is written is rebased over, not overwritten.
  it.each(['connection', 'object'] as const)('a %s: a stamped edit whose batch never landed, the witness answers, a colleague writes the entity into the overlay before the replay is written: both fields in the document', async (kind) => {
    const isC = kind === 'connection'
    const field = isC ? 'label' : 'name'
    const docs = (g: Graph): Record<string, any> => (isC ? read(g.connectionHead).connections : read(g.objectHead).objects)
    const v1 = versionGraph()
    const id = `${isC ? 'k' : 'o'}-tri-n27`
    const onServer = isC ? conn(id, { description: 'from the read model' }) : obj(id, { description: 'from the read model' })
    await journal([{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind, op: 'upsert', id,
      snapshot: { ...onServer, [field]: 'A replayed' }, baseline: onServer, typed: [field],
      writtenInBatchId: 'b-tri-n27-lost',
    }])
    serverAnswers.set(WITNESS, {
      landscapeId: 'default', versionId: 'V1', absenceProvable: true,
      objects: isC ? {} : { [id]: clone(onServer) }, connections: isC ? { [id]: clone(onServer) } : {}, batches: {},
    })
    const bridge = await import('./bridge')
    await boot(v1)
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.()[isC ? 'dirtyConn' : 'dirtyObj'], 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    expect(docs(v1)[id], 'void-run guard: the overlay never held it').toBeUndefined()
    const record = pendingEntityIntents.folded(KEY).find((r) => r.kind === kind && r.id === id) as any
    expect(record?.writtenInBatchId, 'void-run guard: still stamped').toBe('b-tri-n27-lost')
    if (isC) v1.connectionHead.change((doc: any) => { doc.connections[id] = { ...clone(onServer), description: 'by a colleague' } })
    else v1.objectHead.change((doc: any) => { doc.objects[id] = { ...clone(onServer), description: 'by a colleague' } })
    await settleWrites()
    bridge.__pauseWritesAsByHopForTest(false)
    // A write pass: an edit of another entity of the same kind.
    const other = `${id}-other`
    const { getModelQuery } = await import('../modelQuery')
    if (isC) {
      serverAnswers.set(`/api/model/connection/${other}`, { connection: conn(other) })
      bridge.seedConnectionForEdit((await getModelQuery().connection(other))!)
      useModelStore.setState({ selectedItems: [{ type: 'connection', id: other }] } as any)
      useModelStore.getState().updateConnection(other, { label: 'other edited' } as any)
    } else {
      serverAnswers.set(`/api/model/object/${other}`, { object: obj(other) })
      bridge.seedObjectForEdit((await getModelQuery().object(other))!)
      useModelStore.setState({ selectedItems: [{ type: 'object', id: other }] } as any)
      useModelStore.getState().updateObject(other, { name: 'other edited' } as any)
    }
    await vi.waitFor(() => expect(docs(v1)[other]?.[field], 'void-run guard: the other edit written').toBe('other edited'), { timeout: 8_000 })
    await vi.waitFor(() => expect(docs(v1)[id]?.[field], 'void-run guard: the replay written').toBe('A replayed'), { timeout: 5_000 })
    await settleWrites()
    expect({ typed: docs(v1)[id]?.[field], description: docs(v1)[id]?.description }, 'the document')
      .toEqual({ typed: 'A replayed', description: 'by a colleague' })
  }, 30_000)

  // The witness fails, and by the time the substrate would be read the
  // documents' workspace can no longer be named (the basis was recorded
  // beside another root url): no substrate read, so no other version's copy
  // is merged into this version's document.
  it('the documents\' workspace cannot be named any more when the witness has failed: no substrate read, the other copy is not merged', async () => {
    const v1 = versionGraph()
    const id = 'k-tri-m16'
    await journal([edit('connection', id, 1)])
    serverAnswers.set(`/api/model/connection/${id}`, { connection: conn(id, { description: 'another version\'s value' }) })
    const asked: string[] = []
    let moved = false
    readModel({
      seen: asked,
      status: (p) => (p === WITNESS ? 500 : undefined),
      onAsked: (p) => {
        if (p !== WITNESS || moved) return
        moved = true
        rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: 'automerge:tri-m16-elsewhere' })
      },
    })
    await boot(v1)
    await vi.waitFor(() => expect(connDocs(v1)[id]?.label, 'void-run guard: the replay written').toBe('A replayed'), { timeout: 10_000 })
    await settleWrites()
    expect(moved, 'void-run guard: the witness was asked').toBe(true)
    expect(connDocs(v1)[id]?.description, 'the other copy is not in the document').toBe('d')
    expect(substrateReadsOf(asked, 'connection'), 'no substrate read').toEqual([])
  }, 30_000)

  // An id the witness ANSWERED (absent, a lagging projection) is not
  // "unanswered": it takes no substrate slot from an id a later chunk never
  // asked about (the absence was not provable, so the loop stopped).
  it('500 ids answered absent by the first witness chunk do not take the substrate cap from the id of the chunk never asked', async () => {
    const v1 = versionGraph()
    const answered = Array.from({ length: 500 }, (_, i) => `k-tri-n24-${i}`)
    const target = 'k-tri-n24-late'
    await journal([...answered.map((id, i) => edit('connection', id, i + 1)), edit('connection', target, 501)])
    serverAnswers.set(WITNESS, {
      landscapeId: 'default', versionId: 'V1', absenceProvable: false, objects: {}, connections: {}, batches: {},
    })
    serverAnswers.set(`/api/model/connection/${target}`, { connection: conn(target, { description: 'compacted by a colleague' }) })
    const asked: string[] = []
    readModel({ seen: asked })
    await boot(v1)
    await vi.waitFor(() => expect(connDocs(v1)[target]?.label, 'void-run guard: the late edit written').toBe('A replayed'), { timeout: 30_000 })
    await settleWrites()
    expect(asked.filter((p) => p === WITNESS).length, 'void-run guard: one witness chunk asked').toBe(1)
    expect(connDocs(v1)[target]?.description, 'the colleague\'s compacted field in the document').toBe('compacted by a colleague')
    expect(substrateReadsOf(asked, 'connection'), 'substrate reads: the id never asked only').toEqual([`/api/model/connection/${target}`])
  }, 90_000)

  // A re-seed of a pending edit the overlay holds measures "changed here"
  // from the edit cycle's base, as the overlay arrival does: the
  // outcome of a later colleague write is the same with or without the seed.
  it('a re-seed between two colleague writes does not change what the write puts in the document', async () => {
    const v1 = versionGraph()
    const bridge = await import('./bridge')
    const { getModelQuery } = await import('../modelQuery')
    await boot(v1)
    const seeded = 'k-tri-n14-seeded'
    const control = 'k-tri-n14-control'
    const both = [seeded, control]
    v1.connectionHead.change((doc: any) => { for (const id of both) doc.connections[id] = conn(id) })
    await settleWrites()
    for (const id of both) {
      serverAnswers.set(`/api/model/connection/${id}`, { connection: conn(id) })
      bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
    }
    bridge.__pauseWritesAsByHopForTest(true)
    try {
      for (const id of both) {
        useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
        useModelStore.getState().updateConnection(id, { label: 'X typed here' } as any)
      }
      await settleWrites()
      expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: both pending').toBe(2)
      // A first colleague types the same value.
      v1.connectionHead.change((doc: any) => { for (const id of both) doc.connections[id] = conn(id, { label: 'X typed here' }) })
      await settleWrites()
      // The page drops the entity and seeds it again (the read model is behind).
      useModelStore.setState({ selectedItems: [], connections: useModelStore.getState().connections.filter((c) => c.id !== seeded) } as any)
      await settleWrites()
      bridge.seedConnectionForEdit((await getModelQuery().connection(seeded))!)
      expect(useModelStore.getState().connections.find((c) => c.id === seeded)?.label, 'void-run guard: re-seeded').toBe('X typed here')
      // A second colleague changes it.
      v1.connectionHead.change((doc: any) => { for (const id of both) doc.connections[id] = conn(id, { label: 'D by a second colleague' }) })
      await settleWrites()
    } finally {
      bridge.__pauseWritesAsByHopForTest(false)
    }
    const other = 'k-tri-n14-other'
    serverAnswers.set(`/api/model/connection/${other}`, { connection: conn(other) })
    bridge.seedConnectionForEdit((await getModelQuery().connection(other))!)
    useModelStore.setState({ selectedItems: [{ type: 'connection', id: other }] } as any)
    useModelStore.getState().updateConnection(other, { label: 'other edited' } as any)
    await vi.waitFor(() => expect(connDocs(v1)[other]?.label, 'void-run guard: a write pass ran').toBe('other edited'), { timeout: 8_000 })
    await settleWrites()
    expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: nothing pending').toBe(0)
    expect(connDocs(v1)[seeded]?.label, 'with the re-seed, as without it').toBe(connDocs(v1)[control]?.label)
  }, 30_000)

  // The state of the case above (a pending edit re-seeded while the overlay holds the
  // value a first colleague typed, equal to this tab's), then a keystroke on
  // another field, a second colleague's change, and a crash before the write.
  // The journal's baseline is the value the tab saw (the overlay's), so the
  // replay writes only the field typed after the seed and the second
  // colleague's later value stays. Measured the same on develop 38c8f3c33
  // (scratchpad probe, 21/12/2026). The live write of the same state puts
  // this tab's value back (the cycle base): that disagreement is
  // not settled here.
  it('a crash after a re-seed onto a colleague\'s equal value: the replay keeps the second colleague\'s later value and writes the field typed after the seed', async () => {
    const v1 = versionGraph()
    const bridge = await import('./bridge')
    const { getModelQuery } = await import('../modelQuery')
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    await boot(v1)
    const id = 'k-tri-n16'
    v1.connectionHead.change((doc: any) => { doc.connections[id] = conn(id) })
    await settleWrites()
    serverAnswers.set(`/api/model/connection/${id}`, { connection: conn(id) })
    bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
    bridge.__pauseWritesAsByHopForTest(true)
    let record: any
    try {
      useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
      useModelStore.getState().updateConnection(id, { label: 'X typed here' } as any)
      await settleWrites()
      // A first colleague types the same value.
      v1.connectionHead.change((doc: any) => { doc.connections[id] = conn(id, { label: 'X typed here' }) })
      await settleWrites()
      useModelStore.setState({ selectedItems: [], connections: useModelStore.getState().connections.filter((c) => c.id !== id) } as any)
      await settleWrites()
      bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
      useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
      useModelStore.getState().updateConnection(id, { technology: 'T typed after' } as any)
      await settleWrites()
      record = clone(pendingEntityIntents.serialize(KEY).find((r) => r.kind === 'connection' && r.id === id))
    } finally {
      // stopBridge would flush the pending write: the crash is simulated as
      // everywhere else in these suites, the record replayed by a fresh bridge.
      bridge.stopBridge()
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
    }
    expect(record?.baseline?.label, 'void-run guard: the journal\'s baseline is the overlay value the tab saw').toBe('X typed here')
    expect(record?.snapshot?.technology, 'void-run guard: the keystroke after the seed is journaled').toBe('T typed after')
    resetStores()
    const v2 = versionGraph()
    v2.connectionHead.change((doc: any) => { doc.connections[id] = conn(id, { label: 'D by a second colleague' }) })
    await journal([record])
    await boot(v2)
    await vi.waitFor(() => expect(connDocs(v2)[id]?.technology, 'void-run guard: the replay written').toBe('T typed after'), { timeout: 8_000 })
    await settleWrites()
    expect({ label: connDocs(v2)[id]?.label, technology: connDocs(v2)[id]?.technology }, 'the replay\'s document')
      .toEqual({ label: 'D by a second colleague', technology: 'T typed after' })
  }, 40_000)

  // A CARRIED record of an entity the overlay never held,
  // seeded from a read model that holds a colleague's field compacted into the
  // base model since: the seed gives it no edit base (`replayBaselineOf`
  // leaves carried records out, their baseline coming from the old version),
  // so the write puts the record's every field and the colleague's is lost.
  // Measured the same on develop 38c8f3c33 (scratchpad probe, 21/12/2026).
  // Fixed since: the copy the carried edit was planned against is its base.
  it.each(['connection', 'object'] as const)('a carried edit (a %s) seeded from a read model holding a colleague\'s compacted field keeps that field in the document', async (kind) => {
    expect(await carriedThenSeeded(kind, 'm48', { seeds: ['compacted by a colleague'] })).toEqual({ typed: 'A carried', description: 'compacted by a colleague' })
  }, 30_000)

  // The old version's value of a field the new version already held otherwise
  // when the edit was planned: a copy showing it is behind the plan. Taken, it
  // was written whole over the colleague's: green before the fix,
  // red with the base alone.
  it.each([
    ['connection', false], ['object', false], ['connection', true], ['object', true],
  ] as const)('a carried edit (a %s) planned over a colleague\'s field, then seeded from a copy still at the old version\'s value (connection lost meanwhile: %s): the colleague\'s field stays', async (kind, lost) => {
    expect(await carriedThenSeeded(kind, `b5-${lost}`, { planned: 'in the new version', seeds: ['v1 description'], lost })).toEqual({ typed: 'A carried', description: 'in the new version' })
  }, 30_000)

  // Accepted limit: nothing tells a server answer read
  // before the plan and arriving after it from a newer copy, unless it shows
  // the old version's value. WORSE than develop e279bdd9c in this case, which
  // writes C2: it gives a carried edit no base (measured 22/12/2026).
  it.each(['connection', 'object'] as const)('LIMIT: a carried edit (a %s), then a late server answer at a colleague\'s intermediate value never seen here: it is taken for a newer one', async (kind) => {
    expect(await carriedThenSeeded(kind, 'limit', { planned: 'C2 in the new version', seeds: ['C1 in the new version'] })).toEqual({ typed: 'A carried', description: 'C1 in the new version' })
  })

  it.each(['connection', 'object'] as const)('a carried edit (a %s) planned over the overlay\'s entry, compacted out before the seed: the colleague\'s field compacted since stays', async (kind) => {
    expect(await carriedThenSeeded(kind, 'held', { held: true, seeds: ['compacted by a colleague'] })).toEqual({ typed: 'A carried', description: 'compacted by a colleague' })
  }, 30_000)

  it.each(['connection', 'object'] as const)('a carried edit (a %s) seeded, then another field typed before the write: the three fields reach the document', async (kind) => {
    expect(await carriedThenSeeded(kind, 'typed', { seeds: ['compacted by a colleague'], thenType: true }))
      .toEqual({ typed: 'A carried', description: 'compacted by a colleague', next: 'G typed' })
  }, 40_000)

  // A colleague changes the SAME field between the plan of the carried
  // edit and its write. The colleague's value is kept, and this tab's becomes a « Edits to
  // review » row. Before: written over theirs, with no row. The witness stays
  // at the older value: it must not start the edit again. By the seed nothing
  // is left to write, so no overlay entry is: the server's own copy counts.
  it.each([
    ['connection', 'seed'], ['object', 'seed'], ['connection', 'overlay'], ['object', 'overlay'],
  ] as const)('a carried edit (a %s), a colleague changes the same field before its write (it arrives by the %s): the colleague\'s value stays', async (kind, by) => {
    expect(await carriedThenSeeded(kind, `rc25-${by}`, { seeds: ['v1 description'], theirs: by }))
      .toEqual({ typed: 'B by a colleague', description: 'v1 description' })
    await expectOneRow(kind, `rc25-${by}`)
  }, 30_000)

  it.each([
    ['connection', 'seed'], ['object', 'seed'], ['connection', 'overlay'], ['object', 'overlay'],
  ] as const)('the same (a %s, by the %s), and another field typed before the write: that one is written, over the colleague\'s value', async (kind, by) => {
    expect(await carriedThenSeeded(kind, `rc25-more-${by}`, { seeds: ['v1 description'], theirs: by, thenType: true }))
      .toEqual({ typed: 'B by a colleague', description: 'v1 description', next: 'G typed' })
    await expectOneRow(kind, `rc25-more-${by}`)
  }, 40_000)

  // Typed here, looking at it: as in any session, the last one wins.
  it.each(['connection', 'object'] as const)('the replayed field (a %s) typed AGAIN before the colleague\'s value arrives: it is written, with no row', async (kind) => {
    expect(await carriedThenSeeded(kind, 'rc25-again', { seeds: ['v1 description'], theirs: 'overlay', typeAgain: true }))
      .toEqual({ typed: 'A typed again', description: 'v1 description' })
    expect(await rowsOf(kind, 'rc25-again')).toEqual([])
  }, 40_000)

  // With no write head, the lookup can answer from this
  // browser's own index, at a name older than the one she typed over.
  it.each(['connection', 'object'] as const)('a replayed edit (a %s), no write head, then a copy at a text never seen: hers is written once there is one, with no row', async (kind) => {
    const isC = kind === 'connection'
    const field = isC ? 'label' : 'name'
    const v1 = versionGraph()
    const resolve = handleRetry.resolveReadyHandleWithRetry
    let headless = true
    vi.spyOn(handleRetry, 'resolveReadyHandleWithRetry').mockImplementation((async (r: any, url: any, options: any) => {
      if (headless && (url === v1.objectHead.url || url === v1.connectionHead.url)) throw new Error('no head here')
      return resolve(r, url, options)
    }) as any)
    const id = `${isC ? 'k' : 'o'}-tri-rc18-headless`
    await journal([edit(kind, id, 1)])
    const bridge = await import('./bridge')
    const { getModelQuery } = await import('../modelQuery')
    await boot(v1)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.()[isC ? 'dirtyConn' : 'dirtyObj'], 'void-run guard: replayed, pending').toBe(1), { timeout: 8_000 })
    const older = { ...(isC ? conn(id) : obj(id)), [field]: 'older' }
    serverAnswers.set(`/api/model/${kind}/${id}`, isC ? { connection: older } : { object: older })
    const found: any = isC ? await getModelQuery().connection(id) : await getModelQuery().object(id)
    expect(found?.[field], 'void-run guard: the older copy').toBe('older')
    if (isC) bridge.seedConnectionForEdit(found)
    else bridge.seedObjectForEdit(found)
    await settleWrites()
    const s = useModelStore.getState()
    expect(((isC ? s.connections : s.objects) as any[]).find((e) => e.id === id)?.[field], 'on screen').toBe('A replayed')
    const docs = (): Record<string, any> => (isC ? read(v1.connectionHead).connections : read(v1.objectHead).objects)
    expect(docs()[id], 'void-run guard: no head, nothing written').toBeUndefined()
    headless = false
    useModelStore.setState({ selectedItems: [{ type: kind, id }] } as any)
    if (isC) useModelStore.getState().updateConnection(id, { technology: 'G typed' } as any)
    else useModelStore.getState().updateObject(id, { shortDescription: 'G typed' } as any)
    await vi.waitFor(() => expect(docs()[id]?.[isC ? 'technology' : 'shortDescription'], 'void-run guard: written').toBe('G typed'), { timeout: 8_000 })
    await settleWrites()
    expect(docs()[id][field]).toBe('A replayed')
    expect(await rowsOf(kind, 'headless')).toEqual([])
  }, 30_000)

  const rowsOf = async (kind: 'connection' | 'object', tag: string) => (await loadRepointOverrides(workspaceKvStore()))
    .filter((row) => row.entityId === `${kind === 'connection' ? 'k' : 'o'}-tri-rc18-${tag}`)
    .map((row) => [row.path[2], row.lateValue, row.currentValueAtForward])

  /** Hers is offered once, his is on screen, and the journal owes nothing. */
  async function expectOneRow(kind: 'connection' | 'object', tag: string): Promise<void> {
    const isC = kind === 'connection'
    const id = `${isC ? 'k' : 'o'}-tri-rc18-${tag}`
    const field = isC ? 'label' : 'name'
    await vi.waitFor(async () => expect(await rowsOf(kind, tag), 'the row').toEqual([[field, 'A carried', 'B by a colleague']]), { timeout: 5_000 })
    await settleWrites()
    expect(await rowsOf(kind, tag), 'still one row').toHaveLength(1)
    const s = useModelStore.getState()
    expect(((isC ? s.connections : s.objects) as any[]).find((e) => e.id === id)?.[field], 'on screen').toBe('B by a colleague')
    expect((window as any).__bridgeDebug?.()[isC ? 'dirtyConn' : 'dirtyObj'], 'nothing pending').toBe(0)
    expect(pendingEntityIntents.serialize(KEY).filter((r: any) => r.id === id && r.op === 'upsert' && field in ((r as any).texts ?? {})
      && !((r as any).offered?.[field])), 'nothing owed').toEqual([])
    const { getModelQuery } = await import('../modelQuery')
    serverAnswers.delete(`/api/model/${kind}/${id}`)
    const listed = isC ? await getModelQuery().connection(id) : await getModelQuery().object(id)
    expect((listed as any)?.[field], 'the local index').toBe('B by a colleague')
  }

  /** Boots with a carried edit of `name`/`label` made in a version where the
   * description was 'v1 description'; the new version answers `planned` for it
   * (the witness, or with `held` the overlay, whose entry is then removed),
   * writes paused; seeds each of `seeds` as the read model's description; lets
   * the write go. Returns the document's fields. */
  async function carriedThenSeeded(kind: 'connection' | 'object', tag: string, o: {
    planned?: string, seeds: string[], lost?: boolean, held?: boolean, thenType?: boolean,
    /** A colleague's value of the carried field, and how it arrives. */
    theirs?: 'seed' | 'overlay',
    /** The carried field is typed again before `theirs` arrives. */
    typeAgain?: boolean,
  }): Promise<Record<string, unknown>> {
    const isC = kind === 'connection'
    const field = isC ? 'label' : 'name'
    const docs = (g: Graph): Record<string, any> => (isC ? read(g.connectionHead).connections : read(g.objectHead).objects)
    const v1 = versionGraph()
    const id = `${isC ? 'k' : 'o'}-tri-rc18-${tag}`
    const seen = isC ? conn(id, { description: 'v1 description' }) : obj(id, { description: 'v1 description' })
    await journal([{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind, op: 'upsert', id,
      snapshot: { ...seen, [field]: 'A carried' }, baseline: seen, typed: [field],
      carried: true, carriedTyped: [field],
    }])
    const planned = { ...clone(seen), description: o.planned ?? seen.description }
    if (o.held) {
      if (isC) v1.connectionHead.change((doc: any) => { doc.connections[id] = clone(planned) })
      else v1.objectHead.change((doc: any) => { doc.objects[id] = clone(planned) })
    }
    serverAnswers.set(WITNESS, {
      landscapeId: 'default', versionId: 'V1', absenceProvable: true,
      objects: isC ? { 'o-x': obj('o-x'), 'o-y': obj('o-y') } : { [id]: planned },
      connections: isC ? { [id]: planned } : {}, batches: {},
    })
    const bridge = await import('./bridge')
    const { getModelQuery } = await import('../modelQuery')
    await boot(v1)
    bridge.__pauseWritesAsByHopForTest(true)
    let found: any
    try {
      await vi.waitFor(() => expect((window as any).__bridgeDebug?.()[isC ? 'dirtyConn' : 'dirtyObj'], 'void-run guard: the carried edit is pending').toBe(1), { timeout: 5_000 })
      await settleWrites()
      if (o.held) {
        if (isC) v1.connectionHead.change((doc: any) => { delete doc.connections[id] })
        else v1.objectHead.change((doc: any) => { delete doc.objects[id] })
        await settleWrites()
      }
      if (o.lost) window.dispatchEvent(new Event('offline'))
      for (const description of o.seeds) {
        const copy = { ...clone(seen), description, ...(o.theirs === 'seed' ? { [field]: 'B by a colleague' } : {}) }
        serverAnswers.set(`/api/model/${kind}/${id}`, isC ? { connection: copy } : { object: copy })
        found = isC ? await getModelQuery().connection(id) : await getModelQuery().object(id)
        if (isC) bridge.seedConnectionForEdit(found)
        else bridge.seedObjectForEdit(found)
      }
      if (o.typeAgain) {
        useModelStore.setState({ selectedItems: [{ type: kind, id }] } as any)
        if (isC) useModelStore.getState().updateConnection(id, { label: 'A typed again' } as any)
        else useModelStore.getState().updateObject(id, { name: 'A typed again' } as any)
      }
      if (o.theirs === 'overlay') {
        const entry = { ...clone(planned), [field]: 'B by a colleague' }
        if (isC) v1.connectionHead.change((doc: any) => { doc.connections[id] = entry })
        else v1.objectHead.change((doc: any) => { doc.objects[id] = entry })
        await settleWrites()
      }
      if (o.thenType) {
        useModelStore.setState({ selectedItems: [{ type: kind, id }] } as any)
        if (isC) useModelStore.getState().updateConnection(id, { technology: 'G typed' } as any)
        else useModelStore.getState().updateObject(id, { shortDescription: 'G typed' } as any)
      }
    } finally {
      bridge.__pauseWritesAsByHopForTest(false)
    }
    expect(found?.description, 'void-run guard: the seed read the read model\'s copy').toBe(o.seeds.at(-1))
    // A write pass: an edit of another entity of the same kind.
    const other = `${id}-other`
    if (isC) {
      serverAnswers.set(`/api/model/connection/${other}`, { connection: conn(other) })
      bridge.seedConnectionForEdit((await getModelQuery().connection(other))!)
      useModelStore.setState({ selectedItems: [{ type: 'connection', id: other }] } as any)
      useModelStore.getState().updateConnection(other, { label: 'other edited' } as any)
    } else {
      serverAnswers.set(`/api/model/object/${other}`, { object: obj(other) })
      bridge.seedObjectForEdit((await getModelQuery().object(other))!)
      useModelStore.setState({ selectedItems: [{ type: 'object', id: other }] } as any)
      useModelStore.getState().updateObject(other, { name: 'other edited' } as any)
    }
    await vi.waitFor(() => expect(docs(v1)[other]?.[field], 'void-run guard: a write pass ran').toBe('other edited'), { timeout: 8_000 })
    if (!o.theirs) await vi.waitFor(() => expect(docs(v1)[id]?.[field], 'void-run guard: the carried edit written').toBe('A carried'), { timeout: 5_000 })
    await settleWrites()
    // The server's: the overlay's entry, or else its base model's.
    const doc = docs(v1)[id] ?? (o.theirs === 'seed' ? { ...clone(seen), description: o.seeds.at(-1), [field]: 'B by a colleague' } : undefined)
    return {
      typed: doc?.[field], description: doc?.description,
      ...(o.thenType ? { next: doc?.[isC ? 'technology' : 'shortDescription'] } : {}),
    }
  }
})
