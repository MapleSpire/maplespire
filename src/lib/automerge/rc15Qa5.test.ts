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
 * The carry baseline a seed moves, attacked through a
 * REAL carry (noteWorkspaceBinding then askCurrentVersion). Fixture:
 * rc15Carry.test.ts (isolated namespaces) plus rc15Triage.test.ts's read
 * model, so a replay can take the server's copy as its edit base (substrate).
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { __resetDurabilityNamespacesForTest, durabilityKvStore } from './durabilityNamespace'
import { entityIntentTabId, pendingEntityIntents } from './entityIntents'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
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
import { __setServerFetchForTest } from '../modelQuery/server'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { loadRepointOverrides } from './repointOverrides'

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

async function boot(graph: Graph, versionId: string) {
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId }, { from: 'root-fetch', rootUrl: graph.root.url })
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

/** The read model: `serverAnswers[path]`, 404 otherwise (the witness too). */
const serverAnswers = new Map<string, unknown>()
const asked: string[] = []
function readModel(): void {
  __setServerFetchForTest(async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname
    asked.push(path)
    const body = serverAnswers.get(path)
    if (body === undefined) return new Response('{}', { status: 404 })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
}

const obj = (id: string, over: Record<string, unknown> = {}) => ({
  id, type: 'system', name: 'drawn', description: 'd', position: { x: 0, y: 0 }, size: { width: 200, height: 100 }, ...over,
})
const conn = (id: string, over: Record<string, unknown> = {}) => ({ id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'd', ...over })

async function journal(records: unknown[]): Promise<void> {
  // Only what the dead tab left: this page is another one.
  for (const store of [durabilityKvStore(), workspaceKvStore('default/V1')]) await store.del(`pending-entity-intents:v5:tab:${entityIntentTabId}`)
  await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', records)
  await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
}

describe('the carry baseline under a real carry', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    localStorage.setItem('maplespire:serverReadModel', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    __resetDurabilityNamespacesForTest()
    for (const key of [KEY, 'default/V1', 'default/V2']) pendingEntityIntents.__forgetInMemoryForTest(key)
    setActiveWorkspaceRef(REF)
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    reads.fetchDiagramMeta.mockResolvedValue(undefined)
    serverAnswers.clear()
    asked.length = 0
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
    repoModule.activeDocumentShare.beginSession('qa5: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __resetDurabilityNamespacesForTest()
    __setWorkspaceKvBaseForTest(null)
    localStorage.clear()
    vi.restoreAllMocks()
  })

  function followTo(v2: Graph): () => void {
    let answer: (versionId: string) => void = () => undefined
    vi.spyOn(repoModule, 'askCurrentVersion').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
      rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V2' }, { from: 'root-fetch', rootUrl: v2.root.url })
      return v2.root as any
    })
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(v2.meta as any)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([v2.shard] as any)
    noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
    return () => answer('V2')
  }

  const rowsFor = async (id: string) => (await loadRepointOverrides(workspaceKvStore()))
    .filter((row) => row.entityId === id).map((row) => ({ field: row.path[2], mine: row.lateValue, theirs: row.currentValueAtForward }))

  // Attack (a): the replay's edit base is the server's copy of the WRITTEN
  // name (substrate), a later seed brings a colleague's name, the user types
  // another field, the default moves. The colleague's name is not this tab's:
  // never written into V2 as this tab's edit, never offered as "mine".
  it.each([
    ['V2 holds the written value, a keystroke', 'A replayed', true],
    ['V2 holds a third value, a keystroke', 'C third', true],
    ['V2 holds the written value, no keystroke', 'A replayed', false],
    ['V2 holds a third value, no keystroke', 'C third', false],
  ] as const)('(a, object) %s: no false "mine" for the colleague\'s name', async (_label, v2Name, keystroke) => {
    const v1 = versionGraph()
    const v2 = versionGraph()
    const id = `o-qa5-a-${v2Name.length}-${keystroke}`
    serverAnswers.set(`/api/model/object/${id}`, { object: obj(id, { name: 'A replayed' }) })
    await journal([{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'object', op: 'upsert', id,
      snapshot: obj(id, { name: 'A replayed', shortDescription: 'G unsent' }),
      baseline: obj(id),
      carryBaseline: obj(id, { name: 'A replayed' }),
      typed: ['name', 'shortDescription'],
    }])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyObj, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    expect(asked, 'void-run guard: the substrate was read').toContain(`/api/model/object/${id}`)
    const onServer = obj(id, { name: 'B by a colleague' })
    bridge.seedObjectForEdit(clone(onServer) as any)
    await vi.waitFor(() => expect(useModelStore.getState().objects.find((o) => o.id === id)?.name, 'void-run guard: the seed moved the edit to the colleague\'s name').toBe('B by a colleague'))
    const description = keystroke ? 'typed after the seed' : 'd'
    if (keystroke) {
      useModelStore.setState({ selectedItems: [{ type: 'object', id }] } as any)
      useModelStore.getState().updateObject(id, { description } as any)
    }
    v2.objectHead.change((doc: any) => { doc.objects[id] = obj(id, { name: v2Name }) })
    const release = followTo(v2)
    bridge.__pauseWritesAsByHopForTest(false)
    release()
    await vi.waitFor(() => expect(read(v2.objectHead).objects[id]?.shortDescription, 'void-run guard: carried and written in V2').toBe('G unsent'), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    const doc = read(v2.objectHead).objects[id]
    expect({ name: doc?.name, shortDescription: doc?.shortDescription, description: doc?.description }, 'V2\'s document')
      .toEqual({ name: v2Name, shortDescription: 'G unsent', description })
    // Her own name, never confirmed, is offered where V2 holds another; the colleague's never is.
    expect((await rowsFor(id)).filter((row) => row.field === 'name').map(({ mine }) => mine), 'never the colleague\'s name as mine').toEqual(v2Name === 'A replayed' ? [] : ['A replayed'])
  }, 40_000)

  // Attack (b): the same through a CONNECTION.
  it.each([
    ['V2 holds the written value', 'A replayed'],
    ['V2 holds a third value', 'C third'],
  ] as const)('(b, connection) %s: no false "mine" for the colleague\'s label', async (_label, v2Label) => {
    const v1 = versionGraph()
    const v2 = versionGraph()
    const id = `c-qa5-b-${v2Label.length}`
    serverAnswers.set(`/api/model/connection/${id}`, { connection: conn(id, { label: 'A replayed' }) })
    await journal([{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'connection', op: 'upsert', id,
      snapshot: conn(id, { label: 'A replayed', technology: 'G unsent' }),
      baseline: conn(id),
      carryBaseline: conn(id, { label: 'A replayed' }),
      typed: ['label', 'technology'],
    }])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    expect(asked, 'void-run guard: the substrate was read').toContain(`/api/model/connection/${id}`)
    bridge.seedConnectionForEdit(clone(conn(id, { label: 'B by a colleague' })) as any)
    await vi.waitFor(() => expect(useModelStore.getState().connections.find((c) => c.id === id)?.label, 'void-run guard: the seed moved the edit to the colleague\'s label').toBe('B by a colleague'))
    useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
    useModelStore.getState().updateConnection(id, { description: 'typed after the seed' } as any)
    v2.connectionHead.change((doc: any) => { doc.connections[id] = conn(id, { label: v2Label }) })
    const release = followTo(v2)
    bridge.__pauseWritesAsByHopForTest(false)
    release()
    await vi.waitFor(() => expect(read(v2.connectionHead).connections[id]?.description, 'void-run guard: carried and written in V2').toBe('typed after the seed'), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    const doc = read(v2.connectionHead).connections[id]
    expect({ label: doc?.label, technology: doc?.technology, description: doc?.description }, 'V2\'s document')
      .toEqual({ label: v2Label, technology: 'G unsent', description: 'typed after the seed' })
    expect((await rowsFor(id)).filter((row) => row.field === 'label').map(({ mine }) => mine), 'never the colleague\'s label as mine').toEqual(v2Label === 'A replayed' ? [] : ['A replayed'])
  }, 40_000)

  // Attack (c): an OLDER-BUILD record (no carryBaseline), no substrate (the
  // read model knows nothing at replay time), then a seed from a read model
  // holding a colleague's compacted description this tab never typed, a
  // keystroke on another field, and a carry into a V2 that holds the
  // pre-colleague description. The colleague's description is not this
  // tab's: V2 keeps its own, no row.
  it('(c) a record with no carryBaseline, a colleague\'s compacted field not typed here: not carried as mine', async () => {
    const v1 = versionGraph()
    const v2 = versionGraph()
    const id = 'o-qa5-c'
    await journal([{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'object', op: 'upsert', id,
      snapshot: obj(id, { name: 'A replayed' }),
      baseline: obj(id),
      typed: ['name'],
    }])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyObj, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    bridge.seedObjectForEdit(clone(obj(id, { description: 'D by a colleague' })) as any)
    await vi.waitFor(() => expect(useModelStore.getState().objects.find((o) => o.id === id)?.description, 'void-run guard: the seed took the colleague\'s description').toBe('D by a colleague'))
    useModelStore.setState({ selectedItems: [{ type: 'object', id }] } as any)
    useModelStore.getState().updateObject(id, { shortDescription: 'typed after the seed' } as any)
    v2.objectHead.change((doc: any) => { doc.objects[id] = obj(id) })
    const release = followTo(v2)
    bridge.__pauseWritesAsByHopForTest(false)
    release()
    await vi.waitFor(() => expect(read(v2.objectHead).objects[id]?.shortDescription, 'void-run guard: carried and written in V2').toBe('typed after the seed'), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    const doc = read(v2.objectHead).objects[id]
    expect({ name: doc?.name, description: doc?.description, shortDescription: doc?.shortDescription }, 'V2\'s document')
      .toEqual({ name: 'A replayed', description: 'd', shortDescription: 'typed after the seed' })
    expect(await rowsFor(id), 'no review rows').toEqual([])
  }, 40_000)

  // Attack (d), on the fix that follows: a seed rebases the journal's SNAPSHOT onto a
  // colleague's description, but not its merge baseline. A keystroke on
  // ANOTHER object persists the whole workspace journal; the tab dies before
  // the write. At reload a second colleague has changed the description
  // again: the replay must not write the first colleague's description back
  // as this tab's.
  it('(d) a crash after a seed with no keystroke on the entity: the replay keeps a second colleague\'s later value', async () => {
    const v1 = versionGraph()
    const id = 'o-qa5-d'
    await journal([{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'object', op: 'upsert', id,
      snapshot: obj(id, { name: 'A replayed' }),
      baseline: obj(id),
      carryBaseline: obj(id),
      typed: ['name'],
    }])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    let record: any
    try {
      await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyObj, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
      await settleWrites()
      bridge.seedObjectForEdit(clone(obj(id, { description: 'D by a colleague' })) as any)
      await vi.waitFor(() => expect(useModelStore.getState().objects.find((o) => o.id === id)?.description, 'void-run guard: the seed took the colleague\'s description').toBe('D by a colleague'))
      const other = 'o-qa5-d-other'
      bridge.seedObjectForEdit(clone(obj(other)) as any)
      useModelStore.setState({ selectedItems: [{ type: 'object', id: other }] } as any)
      useModelStore.getState().updateObject(other, { name: 'other typed' } as any)
      await settleWrites()
      record = clone(pendingEntityIntents.serialize(KEY).find((r) => r.kind === 'object' && r.id === id))
    } finally {
      bridge.stopBridge()
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
    }
    expect(record?.snapshot?.name, 'void-run guard: the record is still pending').toBe('A replayed')
    resetStores()
    __resetDurabilityNamespacesForTest()
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    const v1b = versionGraph()
    v1b.objectHead.change((doc: any) => { doc.objects[id] = obj(id, { description: 'E by a second colleague' }) })
    await journal([record])
    await boot(v1b, 'V1')
    await vi.waitFor(() => expect(read(v1b.objectHead).objects[id]?.name, 'void-run guard: the replay written').toBe('A replayed'), { timeout: 8_000 })
    await settleWrites()
    const doc = read(v1b.objectHead).objects[id]
    expect({ name: doc?.name, description: doc?.description }, 'the replay\'s document')
      .toEqual({ name: 'A replayed', description: 'E by a second colleague' })
  }, 40_000)

  // Attack (e): the shape of (d) (edit base = the server's copy of the written
  // name, from the substrate), a seed with a colleague's later name, the
  // journal persisted by a keystroke elsewhere, then a crash. At reload the
  // overlay holds a SECOND colleague's name: it stays, and the field typed
  // but never written is replayed. A connection, to cover the other kind.
  it('(e, connection) a crash after such a seed: the replay keeps a second colleague\'s later label and writes the unsent field', async () => {
    const v1 = versionGraph()
    const id = 'c-qa5-e'
    serverAnswers.set(`/api/model/connection/${id}`, { connection: conn(id, { label: 'A replayed' }) })
    await journal([{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'connection', op: 'upsert', id,
      snapshot: conn(id, { label: 'A replayed', technology: 'G unsent' }),
      baseline: conn(id),
      carryBaseline: conn(id, { label: 'A replayed' }),
      typed: ['label', 'technology'],
    }])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    let record: any
    try {
      await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
      await settleWrites()
      expect(asked, 'void-run guard: the substrate was read').toContain(`/api/model/connection/${id}`)
      bridge.seedConnectionForEdit(clone(conn(id, { label: 'B by a colleague' })) as any)
      await vi.waitFor(() => expect(useModelStore.getState().connections.find((c) => c.id === id)?.label, 'void-run guard: the seed moved the label').toBe('B by a colleague'))
      const other = 'o-qa5-e-other'
      bridge.seedObjectForEdit(clone(obj(other)) as any)
      useModelStore.setState({ selectedItems: [{ type: 'object', id: other }] } as any)
      useModelStore.getState().updateObject(other, { name: 'other typed' } as any)
      await settleWrites()
      record = clone(pendingEntityIntents.serialize(KEY).find((r) => r.kind === 'connection' && r.id === id))
    } finally {
      bridge.stopBridge()
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
    }
    expect(record?.snapshot?.technology, 'void-run guard: the record is still pending').toBe('G unsent')
    resetStores()
    __resetDurabilityNamespacesForTest()
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    serverAnswers.clear()
    const v1b = versionGraph()
    v1b.connectionHead.change((doc: any) => { doc.connections[id] = conn(id, { label: 'C by a second colleague' }) })
    await journal([record])
    await boot(v1b, 'V1')
    await vi.waitFor(() => expect(read(v1b.connectionHead).connections[id]?.technology, 'void-run guard: the replay written').toBe('G unsent'), { timeout: 8_000 })
    await settleWrites()
    const doc = read(v1b.connectionHead).connections[id]
    expect({ label: doc?.label, technology: doc?.technology }, 'the replay\'s document')
      .toEqual({ label: 'C by a second colleague', technology: 'G unsent' })
  }, 40_000)

  // Attack (f), a surviving mutant (the no-op return ignoring the merge baseline):
  // the seed's read model holds the SAME copy as the replay's substrate (no
  // colleague in between, the common case). Only the merge baseline moves
  // (the written name becomes settled). A crash, then a colleague changes
  // the name: the replay keeps the colleague's name.
  it('(f) a crash after a seed equal to the substrate: the replay keeps a colleague\'s later change of the written field', async () => {
    const v1 = versionGraph()
    const id = 'o-qa5-f'
    serverAnswers.set(`/api/model/object/${id}`, { object: obj(id, { name: 'A replayed' }) })
    await journal([{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'object', op: 'upsert', id,
      snapshot: obj(id, { name: 'A replayed', shortDescription: 'G unsent' }),
      baseline: obj(id),
      carryBaseline: obj(id, { name: 'A replayed' }),
      typed: ['name', 'shortDescription'],
    }])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    let record: any
    try {
      await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyObj, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
      await settleWrites()
      expect(asked, 'void-run guard: the substrate was read').toContain(`/api/model/object/${id}`)
      bridge.seedObjectForEdit(clone(obj(id, { name: 'A replayed' })) as any)
      await vi.waitFor(() => expect(useModelStore.getState().objects.find((o) => o.id === id)?.shortDescription, 'void-run guard: seeded').toBe('G unsent'))
      const other = 'o-qa5-f-other'
      bridge.seedObjectForEdit(clone(obj(other)) as any)
      useModelStore.setState({ selectedItems: [{ type: 'object', id: other }] } as any)
      useModelStore.getState().updateObject(other, { name: 'other typed' } as any)
      await settleWrites()
      record = clone(pendingEntityIntents.serialize(KEY).find((r) => r.kind === 'object' && r.id === id))
    } finally {
      bridge.stopBridge()
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
    }
    expect(record?.snapshot?.shortDescription, 'void-run guard: the record is still pending').toBe('G unsent')
    resetStores()
    __resetDurabilityNamespacesForTest()
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    serverAnswers.clear()
    const v1b = versionGraph()
    v1b.objectHead.change((doc: any) => { doc.objects[id] = obj(id, { name: 'C by a colleague' }) })
    await journal([record])
    await boot(v1b, 'V1')
    await vi.waitFor(() => expect(read(v1b.objectHead).objects[id]?.shortDescription, 'void-run guard: the replay written').toBe('G unsent'), { timeout: 8_000 })
    await settleWrites()
    const doc = read(v1b.objectHead).objects[id]
    expect({ name: doc?.name, shortDescription: doc?.shortDescription }, 'the replay\'s document')
      .toEqual({ name: 'C by a colleague', shortDescription: 'G unsent' })
  }, 40_000)

  // Attack (g), a surviving mutant: this tab ADDED a field the carry baseline lacks,
  // and a colleague added the same field with another value meanwhile. The
  // seed keeps this tab's value (typed); the carry into a V2 that lacks the
  // field writes it, with no review row.
  it('(g) a field this tab added, a colleague added it too, then carried: this tab\'s value is written in V2, no row', async () => {
    const v1 = versionGraph()
    const v2 = versionGraph()
    const id = 'o-qa5-g'
    await journal([{
      workspaceKey: KEY, revision: 1, recordedAt: 1_000, kind: 'object', op: 'upsert', id,
      snapshot: obj(id, { shortDescription: 'G mine' }),
      baseline: obj(id),
      carryBaseline: obj(id),
      typed: ['shortDescription'],
    }])
    const bridge = await import('./bridge')
    await boot(v1, 'V1')
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyObj, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    bridge.seedObjectForEdit(clone(obj(id, { shortDescription: 'H by a colleague', description: 'D by a colleague' })) as any)
    await vi.waitFor(() => expect(useModelStore.getState().objects.find((o) => o.id === id)?.description, 'void-run guard: seeded').toBe('D by a colleague'))
    expect(useModelStore.getState().objects.find((o) => o.id === id)?.shortDescription, 'the seed kept this tab\'s value').toBe('G mine')
    v2.objectHead.change((doc: any) => { doc.objects[id] = obj(id) })
    const release = followTo(v2)
    bridge.__pauseWritesAsByHopForTest(false)
    release()
    await vi.waitFor(() => expect(read(v2.objectHead).objects[id]?.shortDescription, 'carried and written in V2').toBe('G mine'), { timeout: 12_000 })
    await settleWrites()
    await settleWrites()
    expect(read(v2.objectHead).objects[id]?.description, 'the colleague\'s description is not carried as mine').toBe('d')
    expect(await rowsFor(id), 'no review rows').toEqual([])
  }, 40_000)
})
