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
 * Found on 2026-12-19: an
 * off-window entity this tab edited, whose edit the server read model has not
 * projected yet, is read back from the SERVER after a reload. The Model
 * Connections / Model Objects / Dependencies pages hand that copy to
 * `seedConnectionForEdit` / `seedObjectForEdit`, the next keystroke writes the
 * WHOLE entity from the store, and the earlier edit is gone without a word.
 *
 * Before this fix a connection was read from the local index, which holds this
 * tab's off-window edits (`applyOffWindowEditsToIndex`): the hole is new for
 * connections and pre-existing for objects (object() was already server-first).
 *
 * Driven through the REAL bridge under boot-from-server (the
 * bridgeRepointCarryQa.test.ts fixture) and the REAL `pagedModelQuery`, whose
 * server fetch is the only thing replaced: it answers what a read model that
 * has not caught up would answer. The page step is what RightSidebar does: read
 * the selection through `getModelQuery()`, then seed it.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { itInParts } from '../../testing/splitSuite.testkit'
import * as repoModule from './repo'
import { repo } from './repo'
import { pendingEntityIntents } from './entityIntents'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import type { ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  rememberResolvedWorkspace,
} from './workspaceBinding'
import { createMemoryKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { __setServerFetchForTest } from '../modelQuery/server'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'

// Too slow for one file: its tests run in 4, this one and its `.part` siblings
// (src/testing/splitSuite.testkit.ts).
const it = itInParts(4, import.meta.url)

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

/** A page reload: a fresh bridge, nothing in memory, the documents kept. */
async function reload(graph: Graph): Promise<void> {
  const { stopBridge } = await import('./bridge')
  stopBridge()
  await settleWrites()
  resetStores()
  pendingEntityIntents.__forgetInMemoryForTest(KEY)
  await boot(graph)
  await settleWrites()
}

/** The read model, behind: it answers `copies[path]`, 404 otherwise. */
const serverAnswers = new Map<string, unknown>()
/** Every path the page asked the server, in order (cleared per test). */
const serverRequests: string[] = []
function readModelBehind(): void {
  __setServerFetchForTest(async (url: string) => {
    const path = new URL(url, 'http://test.invalid').pathname
    serverRequests.push(path)
    const body = serverAnswers.get(path)
    if (body === undefined) return new Response('{}', { status: 404 })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  })
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))

describe('an off-window edit the read model has not projected survives a server-read seed', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    localStorage.setItem('maplespire:serverReadModel', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    setActiveWorkspaceRef(REF)
    // A page starts with an empty journal: what is on the disk is a dead tab's.
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    reads.fetchDiagramMeta.mockResolvedValue(undefined)
    serverAnswers.clear()
    serverRequests.length = 0
    readModelBehind()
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
    repoModule.activeDocumentShare.beginSession('b1: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('a CONNECTION: the label typed here before the reload is kept by the next edit', async () => {
    const v1 = versionGraph()
    await boot(v1)
    // Drawn elsewhere (a colleague, the AI), on no diagram this tab opens.
    const drawn = { id: 'k-b1', fromId: 'o-x', toId: 'o-y', label: 'drawn', description: '', technology: '' }
    v1.connectionHead.change((doc: any) => { doc.connections[drawn.id] = clone(drawn) })
    await settleWrites()
    serverAnswers.set(`/api/model/connection/${drawn.id}`, { connection: clone(drawn) })
    const { getModelQuery } = await import('../modelQuery')
    const { seedConnectionForEdit } = await import('./bridge')
    // Selected on Model Connections, edited.
    seedConnectionForEdit((await getModelQuery().connection(drawn.id))!)
    useModelStore.setState({ selectedItems: [{ type: 'connection', id: drawn.id }] } as any)
    useModelStore.getState().updateConnection(drawn.id, { label: 'typed before the reload' } as any)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[drawn.id].label).toBe('typed before the reload'), { timeout: 5_000 })
    // The read model has not projected it yet; the tab is reloaded.
    await reload(v1)
    expect(useModelStore.getState().connections.some((c) => c.id === drawn.id), 'void-run guard: off-window after the reload').toBe(false)
    const fromServer = await getModelQuery().connection(drawn.id)
    expect(fromServer?.label, 'void-run guard: the copy came from the read model, behind').toBe('drawn')
    seedConnectionForEdit(fromServer!)
    const shown = () => useModelStore.getState().connections.find((c) => c.id === drawn.id)
    expect(shown()?.label, 'the panel shows the value typed here, not the read model\'s').toBe('typed before the reload')
    useModelStore.setState({ selectedItems: [{ type: 'connection', id: drawn.id }] } as any)
    useModelStore.getState().updateConnection(drawn.id, { description: 'typed after the reload' } as any)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[drawn.id].description).toBe('typed after the reload'), { timeout: 5_000 })
    await settleWrites()
    expect(read(v1.connectionHead).connections[drawn.id].label, 'the edit typed before the reload was written over').toBe('typed before the reload')
    expect(shown()?.label, 'still shown after the next edit').toBe('typed before the reload')
  }, 30_000)

  /** A typed here and written; a reload; the read model is AHEAD of this
   * tab's replica of the overlay for B (a colleague's) and BEHIND it for A.
   * Returns once the connection is seeded from the server's copy. */
  async function seededWhileTheOverlayLags() {
    const v1 = versionGraph()
    await boot(v1)
    const drawn = { id: 'k-ab', fromId: 'o-x', toId: 'o-y', label: 'drawn', description: '', technology: '' }
    v1.connectionHead.change((doc: any) => { doc.connections[drawn.id] = clone(drawn) })
    await settleWrites()
    serverAnswers.set(`/api/model/connection/${drawn.id}`, { connection: clone(drawn) })
    const { getModelQuery } = await import('../modelQuery')
    const { seedConnectionForEdit } = await import('./bridge')
    seedConnectionForEdit((await getModelQuery().connection(drawn.id))!)
    useModelStore.setState({ selectedItems: [{ type: 'connection', id: drawn.id }] } as any)
    useModelStore.getState().updateConnection(drawn.id, { label: 'A typed here' } as any)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[drawn.id].label).toBe('A typed here'), { timeout: 5_000 })
    await reload(v1)
    serverAnswers.set(`/api/model/connection/${drawn.id}`, { connection: { ...clone(drawn), description: 'B by a colleague' } })
    const fromServer = await getModelQuery().connection(drawn.id)
    expect(fromServer?.description, 'void-run guard: the read model has B').toBe('B by a colleague')
    expect(fromServer?.label, 'void-run guard: and not A').toBe('drawn')
    expect(read(v1.connectionHead).connections[drawn.id].description, 'void-run guard: the overlay has not B yet').toBe('')
    seedConnectionForEdit(fromServer!)
    useModelStore.setState({ selectedItems: [{ type: 'connection', id: drawn.id }] } as any)
    const shown = () => useModelStore.getState().connections.find((c) => c.id === drawn.id)
    expect(shown()?.label, 'A shown at once').toBe('A typed here')
    /** The colleague's B reaches this tab's replica of the overlay. */
    const colleagueArrives = () => v1.connectionHead.change((doc: any) => { doc.connections[drawn.id].description = 'B by a colleague' })
    return { v1, id: drawn.id, shown, colleagueArrives }
  }

  async function bothSurvive(v1: Graph, id: string, shown: () => any): Promise<void> {
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[id].technology).toBe('typed after the reload'), { timeout: 5_000 })
    await settleWrites()
    const written = read(v1.connectionHead).connections[id]
    expect(written.label, 'A, typed here before the reload, in the document').toBe('A typed here')
    expect(written.description, 'B, the colleague\'s, in the document').toBe('B by a colleague')
    expect(shown()?.label, 'A on screen').toBe('A typed here')
    expect(shown()?.description, 'B on screen').toBe('B by a colleague')
  }

  it('a CONNECTION: A typed here and B by a colleague both survive — B reaches the overlay before the next edit', async () => {
    const { v1, id, shown, colleagueArrives } = await seededWhileTheOverlayLags()
    colleagueArrives()
    await settleWrites()
    useModelStore.getState().updateConnection(id, { technology: 'typed after the reload' } as any)
    await bothSurvive(v1, id, shown)
  }, 30_000)

  it('a CONNECTION: A typed here and B by a colleague both survive — B reaches the overlay while the next edit is unwritten', async () => {
    // The field-scoped write is what protects B here, not the seed: locked
    // in on this path all the same (20/12/2026).
    const { v1, id, shown, colleagueArrives } = await seededWhileTheOverlayLags()
    useModelStore.getState().updateConnection(id, { technology: 'typed after the reload' } as any)
    colleagueArrives()
    await bothSurvive(v1, id, shown)
  }, 30_000)

  it('a CONNECTION with an edit replayed after a crash and not written yet (no edit-cycle base): the replayed field is kept, the rest from the overlay, else the server', async () => {
    // No guessing (20/12/2026). "Changed by this tab"
    // is measured from this tab's replica of the overlay entry, the value the
    // replayed edit has not reached yet.
    const v1 = versionGraph()
    const id = 'k-replay'
    const inOverlay = { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'from the overlay' }
    v1.connectionHead.change((doc: any) => { doc.connections[id] = clone(inOverlay) })
    // A previous page load died with this edit journaled and not written.
    const { durabilityKvStore } = await import('./durabilityNamespace')
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: KEY, revision: 1, recordedAt: Date.now(),
      kind: 'connection', op: 'upsert', id,
      snapshot: { ...clone(inOverlay), label: 'A replayed' }, baseline: clone(inOverlay), typed: ['label'],
    }])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    const { __pauseWritesAsByHopForTest, seedConnectionForEdit } = await import('./bridge')
    await boot(v1)
    __pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    expect(read(v1.connectionHead).connections[id].label, 'void-run guard: not written (writes paused)').toBe('drawn')
    // The read model: behind the overlay on description, and still holding a
    // field the overlay entry no longer has (a colleague removed it).
    serverAnswers.set(`/api/model/connection/${id}`, { connection: { ...clone(inOverlay), description: 'older, in the read model', technology: 'removed from the overlay' } })
    const { getModelQuery } = await import('../modelQuery')
    seedConnectionForEdit((await getModelQuery().connection(id))!)
    const shown = () => useModelStore.getState().connections.find((c) => c.id === id) as any
    expect(shown()?.label, 'the replayed field: this tab\'s').toBe('A replayed')
    expect(shown()?.description, 'a field it did not change: the overlay\'s').toBe('from the overlay')
    expect(shown()?.technology, 'a field the overlay entry lacks stays absent: the entry is whole').toBeUndefined()
    useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
    useModelStore.getState().updateConnection(id, { description: 'typed after the reload' } as any)
    // A second crash now must still replay the label: the journal's merge
    // baseline is a DURABLE value, not one holding the unsent label.
    const journaled = pendingEntityIntents.folded(KEY).find((r) => r.kind === 'connection' && r.id === id) as any
    expect(journaled?.snapshot?.label, 'void-run guard: the edit is journaled').toBe('A replayed')
    expect(journaled?.baseline?.label, 'the replay baseline must not hold the unsent label').toBe('drawn')
    expect(journaled?.baseline?.description, 'QA3-H1: the merge baseline is the overlay entry, not the read model copy').toBe('from the overlay')
    expect(journaled?.baseline?.technology, 'QA3-H1: a field the overlay entry lacks is absent from the baseline').toBeUndefined()
    __pauseWritesAsByHopForTest(false)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[id].description).toBe('typed after the reload'), { timeout: 5_000 })
    await settleWrites()
    expect(read(v1.connectionHead).connections[id].label, 'the replayed edit reached the document').toBe('A replayed')
    expect(read(v1.connectionHead).connections[id].technology, 'the removed field is not written back').toBeUndefined()
  }, 30_000)

  // The lookup can answer from this browser's local index (a 404 from a read
  // model that never saw the connection, an error, the deadline, offline), and
  // the replay put the UNSENT value there: that is not a durable value either.
  async function replayNeverHeld(serverKnows: boolean): Promise<void> {
    const v1 = versionGraph()
    const id = 'k-replay-absent'
    const onServer = { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'from the read model' }
    const { durabilityKvStore } = await import('./durabilityNamespace')
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: KEY, revision: 1, recordedAt: Date.now(),
      kind: 'connection', op: 'upsert', id,
      snapshot: { ...clone(onServer), label: 'A replayed' }, baseline: clone(onServer), typed: ['label'],
    }])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    const { __pauseWritesAsByHopForTest, seedConnectionForEdit } = await import('./bridge')
    await boot(v1)
    __pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    expect(read(v1.connectionHead).connections[id], 'void-run guard: the overlay never held it').toBeUndefined()
    if (serverKnows) serverAnswers.set(`/api/model/connection/${id}`, { connection: clone(onServer) })
    const { getModelQuery } = await import('../modelQuery')
    const found = await getModelQuery().connection(id)
    expect(found?.label, 'void-run guard: who answered').toBe(serverKnows ? 'drawn' : 'A replayed')
    seedConnectionForEdit(found!)
    expect(useModelStore.getState().connections.find((c) => c.id === id)?.label, 'the replayed field shown').toBe('A replayed')
    // A colleague writes the connection into the overlay before this tab's write lands.
    v1.connectionHead.change((doc: any) => { doc.connections[id] = { ...clone(onServer), description: 'by a colleague' } })
    await settleWrites()
    __pauseWritesAsByHopForTest(false)
    // The user goes on typing: the next write pass runs.
    useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
    useModelStore.getState().updateConnection(id, { technology: 'typed after' } as any)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[id].technology).toBe('typed after'), { timeout: 5_000 })
    expect(read(v1.connectionHead).connections[id].label, 'the replayed field reached the document').toBe('A replayed')
    await settleWrites()
    expect(read(v1.connectionHead).connections[id].description, 'the colleague\'s field kept').toBe('by a colleague')
  }
  // KNOWN FAILURE when written (20/12/2026): for an
  // entity the overlay never held, the seed is develop's, which loses the
  // replayed field here too.
  it('a CONNECTION with a replayed edit the overlay never held, the read model answers: a colleague writing it meanwhile does not drop the replayed field',
    () => replayNeverHeld(true), 30_000)
  // KNOWN FAILURE when written (pre-existing: develop's bridge loses it too).
  it('a CONNECTION with a replayed edit the overlay never held, the read model does not know it (404) so the local index answers: a colleague writing it meanwhile does not drop the replayed field',
    () => replayNeverHeld(false), 30_000)

  // 20/12/2026: a colleague changes a field in
  // the overlay AFTER the crash and before the reload. The replayed edit must
  // not put the field's pre-crash value back, in the DOCUMENT.
  it.each([
    ['before the reload', 'before'],
    ['after the replay, before the seed', 'after'],
  ])('a CONNECTION with a replayed edit, a colleague changing another field in the overlay %s: the document keeps the colleague\'s value and the replayed field', async (_when, when) => {
    const v1 = versionGraph()
    const id = 'k-replay-colleague'
    const drawn = { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'before the crash' }
    v1.connectionHead.change((doc: any) => { doc.connections[id] = clone(drawn) })
    const { durabilityKvStore } = await import('./durabilityNamespace')
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: KEY, revision: 1, recordedAt: Date.now(),
      kind: 'connection', op: 'upsert', id,
      snapshot: { ...clone(drawn), label: 'A replayed' }, baseline: clone(drawn), typed: ['label'],
    }])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    const colleague = () => v1.connectionHead.change((doc: any) => { doc.connections[id].description = 'by a colleague' })
    if (when === 'before') colleague()
    const { __pauseWritesAsByHopForTest, seedConnectionForEdit } = await import('./bridge')
    await boot(v1)
    __pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    if (when === 'after') { colleague(); await settleWrites() }
    expect(read(v1.connectionHead).connections[id].description, 'void-run guard: the colleague\'s value is in the document').toBe('by a colleague')
    // The read model is behind both: it still has the pre-crash value.
    serverAnswers.set(`/api/model/connection/${id}`, { connection: clone(drawn) })
    const { getModelQuery } = await import('../modelQuery')
    seedConnectionForEdit((await getModelQuery().connection(id))!)
    __pauseWritesAsByHopForTest(false)
    useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
    useModelStore.getState().updateConnection(id, { technology: 'typed after' } as any)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[id].technology).toBe('typed after'), { timeout: 5_000 })
    await settleWrites()
    const doc = read(v1.connectionHead).connections[id]
    expect(doc.label, 'the replayed field in the document').toBe('A replayed')
    expect(doc.description, 'the colleague\'s field in the document').toBe('by a colleague')
    expect((useModelStore.getState().connections.find((c) => c.id === id) as any)?.description, 'and on screen').toBe('by a colleague')
  }, 30_000)

  it('a CONNECTION the overlay of this tab never held is seeded with the server\'s copy (base behaviour)', async () => {
    const v1 = versionGraph()
    await boot(v1)
    const id = 'k-server-only'
    serverAnswers.set(`/api/model/connection/${id}`, { connection: { id, fromId: 'o-x', toId: 'o-y', label: 'from the read model', description: 'kept' } })
    expect(read(v1.connectionHead).connections[id], 'void-run guard: not in the overlay').toBeUndefined()
    const { getModelQuery } = await import('../modelQuery')
    const { seedConnectionForEdit } = await import('./bridge')
    seedConnectionForEdit((await getModelQuery().connection(id))!)
    expect(useModelStore.getState().connections.find((c) => c.id === id)?.label).toBe('from the read model')
    useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
    useModelStore.getState().updateConnection(id, { label: 'edited from the page' } as any)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[id]?.label).toBe('edited from the page'), { timeout: 5_000 })
    expect(read(v1.connectionHead).connections[id].description, 'written whole: the rest from the server\'s copy').toBe('kept')
  }, 30_000)

  it('the review panel reads an off-window CONNECTION through the bridge\'s own port, from the server', async () => {
    // EpochOverridesPanelRepoint.test.tsx injects its own fetchEntities; this
    // is the bridge's, wired to the real pagedModelQuery.
    const v1 = versionGraph()
    await boot(v1)
    await settleWrites()
    const id = 'k-m13'
    serverAnswers.set(`/api/model/connection/${id}`, { connection: { id, fromId: 'o-x', toId: 'o-y', label: 'their label' } })
    const asked: string[] = []
    __setServerFetchForTest(async (url: string) => {
      const path = new URL(url, 'http://test.invalid').pathname
      asked.push(path)
      const body = serverAnswers.get(path)
      if (body === undefined) return new Response('{}', { status: 404 })
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const { rowsFromFindings, recordRepointOverrides } = await import('./repointOverrides')
    const { publishRepointRows } = await import('./epochOverridesController')
    const { workspaceKvStore } = await import('../modelQuery/kvStore')
    const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
    const [row] = rowsFromFindings([{ kind: 'connection', id, revision: 1, fields: [{ field: 'label', mine: 'my label', theirs: 'their label' }] }], 'default/V2')
    expect(useModelStore.getState().connections.some((c) => c.id === id), 'void-run guard: off-window').toBe(false)
    publishRepointRows(await recordRepointOverrides(workspaceKvStore(), [row!]))
    await vi.waitFor(() => expect(asked, 'the bridge asked the read model for the connection').toContain(`/api/model/connection/${id}`), { timeout: 5_000 })
    await vi.waitFor(() => expect(useEpochOverridesStore.getState().statuses.get(row!.id)?.kind, 'judged once read').toBe('ready'), { timeout: 5_000 })
  }, 30_000)

  it('an OBJECT (pre-existing on develop): the name typed here before the reload is kept by the next edit', async () => {
    const v1 = versionGraph()
    await boot(v1)
    const made = { id: 'o-b1', type: 'system', name: 'made elsewhere', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } }
    v1.objectHead.change((doc: any) => { doc.objects[made.id] = clone(made) })
    await settleWrites()
    serverAnswers.set(`/api/model/object/${made.id}`, { object: clone(made) })
    const { getModelQuery } = await import('../modelQuery')
    const { seedObjectForEdit } = await import('./bridge')
    seedObjectForEdit((await getModelQuery().object(made.id))!)
    useModelStore.setState({ selectedItems: [{ type: 'object', id: made.id }] } as any)
    useModelStore.getState().updateObject(made.id, { name: 'typed before the reload' } as any)
    await vi.waitFor(() => expect(read(v1.objectHead).objects[made.id].name).toBe('typed before the reload'), { timeout: 5_000 })
    await reload(v1)
    expect(useModelStore.getState().objects.some((o) => o.id === made.id), 'void-run guard: off-window after the reload').toBe(false)
    const fromServer = await getModelQuery().object(made.id)
    expect(fromServer?.name, 'void-run guard: the copy came from the read model, behind').toBe('made elsewhere')
    seedObjectForEdit(fromServer!)
    const shown = () => useModelStore.getState().objects.find((o) => o.id === made.id)
    expect(shown()?.name, 'the panel shows the value typed here, not the read model\'s').toBe('typed before the reload')
    useModelStore.setState({ selectedItems: [{ type: 'object', id: made.id }] } as any)
    useModelStore.getState().updateObject(made.id, { description: 'typed after the reload' } as any)
    await vi.waitFor(() => expect(read(v1.objectHead).objects[made.id].description).toBe('typed after the reload'), { timeout: 5_000 })
    await settleWrites()
    expect(read(v1.objectHead).objects[made.id].name, 'the edit typed before the reload was written over').toBe('typed before the reload')
    expect(shown()?.name, 'still shown after the next edit').toBe('typed before the reload')
  }, 30_000)

  it('a CONNECTION deleted from the list, held by no document here: the journal keeps it as the list showed it', async () => {
    const v1 = versionGraph()
    await boot(v1)
    const { tombstoneConnectionOffWindow, __pauseWritesAsByHopForTest } = await import('./bridge')
    const shown = { id: 'k-listed', fromId: 'o-x', toId: 'o-y', label: 'as the list showed it', description: '', technology: '' }
    __pauseWritesAsByHopForTest(true)
    try {
      tombstoneConnectionOffWindow(shown.id, clone(shown) as any)
      const record = pendingEntityIntents.ledgers(KEY).ledger('connection', shown.id)?.deletion()
      // What a replay compares with the document before it deletes.
      expect(record?.seen).toEqual(shown)
    } finally {
      __pauseWritesAsByHopForTest(false)
    }
  })

  // ---- Attack 1: the edit base / carry baseline a seed leaves behind ----
  it('a seed from a read model BEHIND this tab\'s overlay does not move the known server value back (carry baseline of the next edit)', async () => {
    const v1 = versionGraph()
    await boot(v1)
    const drawn = { id: 'k-qa3-k1', fromId: 'o-x', toId: 'o-y', label: 'drawn', description: '', technology: '' }
    // The overlay (this tab's replica) holds A, written by another writer; no
    // journal record of this tab precedes the edit below.
    v1.connectionHead.change((doc: any) => { doc.connections[drawn.id] = { ...clone(drawn), label: 'A typed here' } })
    await settleWrites()
    serverAnswers.set(`/api/model/connection/${drawn.id}`, { connection: clone(drawn) })
    const { getModelQuery } = await import('../modelQuery')
    const { seedConnectionForEdit, __pauseWritesAsByHopForTest } = await import('./bridge')
    expect(useModelStore.getState().connections.some((c) => c.id === drawn.id), 'void-run guard: off-window').toBe(false)
    expect(pendingEntityIntents.folded(KEY).some((r) => r.id === drawn.id), 'void-run guard: no prior record').toBe(false)
    // The read model has not projected A.
    const fromServer = await getModelQuery().connection(drawn.id)
    expect(fromServer?.label, 'void-run guard: the read model is behind').toBe('drawn')
    seedConnectionForEdit(fromServer!)
    expect(useModelStore.getState().connections.find((c) => c.id === drawn.id)?.label, 'void-run guard: A shown').toBe('A typed here')
    __pauseWritesAsByHopForTest(true)
    try {
      useModelStore.setState({ selectedItems: [{ type: 'connection', id: drawn.id }] } as any)
      useModelStore.getState().updateConnection(drawn.id, { technology: 'typed after the reload' } as any)
      await settleWrites()
      const journaled = pendingEntityIntents.folded(KEY).find((r) => r.kind === 'connection' && r.id === drawn.id) as any
      expect(journaled?.snapshot?.technology, 'void-run guard: the edit is journaled').toBe('typed after the reload')
      // The value this tab knew the server held is A (its own write, read back
      // through the overlay), never the read model's older copy: with 'drawn'
      // there, a carry to another version reads A as typed by this edit.
      expect(journaled?.carryBaseline?.label ?? journaled?.baseline?.label, 'the carry baseline went back to the read model\'s stale copy').toBe('A typed here')
    } finally {
      __pauseWritesAsByHopForTest(false)
    }
  }, 30_000)

  it('same carry-baseline case, an OBJECT', async () => {
    const v1 = versionGraph()
    await boot(v1)
    const made = { id: 'o-qa3-k2', type: 'system', name: 'made elsewhere', description: '', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } }
    v1.objectHead.change((doc: any) => { doc.objects[made.id] = { ...clone(made), name: 'A typed here' } })
    await settleWrites()
    serverAnswers.set(`/api/model/object/${made.id}`, { object: clone(made) })
    const { getModelQuery } = await import('../modelQuery')
    const { seedObjectForEdit, __pauseWritesAsByHopForTest } = await import('./bridge')
    expect(useModelStore.getState().objects.some((o) => o.id === made.id), 'void-run guard: off-window').toBe(false)
    const fromServer = await getModelQuery().object(made.id)
    expect(fromServer?.name, 'void-run guard: the read model is behind').toBe('made elsewhere')
    seedObjectForEdit(fromServer!)
    expect(useModelStore.getState().objects.find((o) => o.id === made.id)?.name, 'void-run guard: A shown').toBe('A typed here')
    __pauseWritesAsByHopForTest(true)
    try {
      useModelStore.setState({ selectedItems: [{ type: 'object', id: made.id }] } as any)
      useModelStore.getState().updateObject(made.id, { description: 'typed after the reload' } as any)
      await settleWrites()
      const journaled = pendingEntityIntents.folded(KEY).find((r) => r.kind === 'object' && r.id === made.id) as any
      expect(journaled?.snapshot?.description, 'void-run guard: the edit is journaled').toBe('typed after the reload')
      expect(journaled?.carryBaseline?.name ?? journaled?.baseline?.name, 'the carry baseline went back to the read model\'s stale copy').toBe('A typed here')
    } finally {
      __pauseWritesAsByHopForTest(false)
    }
  }, 30_000)

  // ---- Attack 2: a replayed edit of an entity the overlay never held ----
  async function replayAbsent(seed: boolean) {
    const v1 = versionGraph()
    const id = seed ? 'k-qa3-a2-seed' : 'k-qa3-a2-noseed'
    // What the dead tab saw (its baseline) and typed (label).
    const seen = { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'old description' }
    const { durabilityKvStore } = await import('./durabilityNamespace')
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: KEY, revision: 1, recordedAt: Date.now(),
      kind: 'connection', op: 'upsert', id,
      snapshot: { ...clone(seen), label: 'A replayed' }, baseline: clone(seen), typed: ['label'],
    }])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    const { __pauseWritesAsByHopForTest, seedConnectionForEdit } = await import('./bridge')
    // The entity lives in the BASE (compacted) model; a colleague changed its
    // description there after the dead tab's baseline.
    serverAnswers.set(`/api/model/connection/${id}`, { connection: { ...clone(seen), description: 'by a colleague, compacted' } })
    await boot(v1)
    if (seed) __pauseWritesAsByHopForTest(true)
    let shown: any
    if (seed) {
      await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
      await settleWrites()
      expect(read(v1.connectionHead).connections[id], 'void-run guard: the overlay never held it').toBeUndefined()
      const { getModelQuery } = await import('../modelQuery')
      seedConnectionForEdit((await getModelQuery().connection(id))!)
      shown = clone(useModelStore.getState().connections.find((c) => c.id === id))
      useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
      __pauseWritesAsByHopForTest(false)
      useModelStore.getState().updateConnection(id, { technology: 'typed after' } as any)
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[id]?.technology).toBe('typed after'), { timeout: 5_000 })
    } else {
      await vi.waitFor(() => expect(read(v1.connectionHead).connections[id]?.label).toBe('A replayed'), { timeout: 8_000 })
    }
    await settleWrites()
    const written = clone(read(v1.connectionHead).connections[id])
    return { written, shown }
  }

  // 20/12/2026: in this case the server-read seed must lose nothing
  // develop kept. Develop kept the colleague's compacted field in the document
  // (and lost the replayed label). Green on develop's bridge.ts and on
  // this one.
  it('a replayed edit of an entity the overlay never held, seeded from the server: the colleague\'s field compacted into the base model is kept in the document, as on develop', async () => {
    const { written } = await replayAbsent(true)
    expect(written.technology, 'void-run guard: the next edit was written').toBe('typed after')
    expect(written.description, 'the colleague\'s compacted field').toBe('by a colleague, compacted')
  }, 30_000)
  // KNOWN FAILURE when written: with no seed, the replay of an
  // entity the overlay never held writes its snapshot WHOLE (pre-existing: the
  // replay planner writes a snapshot whole when the document lacks it), so a
  // colleague's field, compacted into the base model, is written over. Develop
  // does the same (the seeded path keeps that
  // field and loses the replayed one instead).
  it('a replayed edit of an entity the overlay never held keeps a colleague\'s field compacted into the base model', async () => {
    const { written } = await replayAbsent(false)
    expect(written.label, 'void-run guard: the replayed label').toBe('A replayed')
    expect(written.description, 'the colleague\'s compacted field').toBe('by a colleague, compacted')
  }, 30_000)

  it('same without any seed: the replay writes on its own, the replayed label kept', async () => {
    const { written } = await replayAbsent(false)
    expect(written.label, 'the replayed label').toBe('A replayed')
  }, 30_000)

  // ---- A stale knownServer left by an earlier hydration ----
  async function rehydratedNotHeld(kind: 'connection' | 'object', firstOpen: 'seed' | 'bridge' = 'seed') {
    const v1 = versionGraph()
    await boot(v1)
    const id = `${kind === 'connection' ? 'k' : 'o'}-qa3-d1-${firstOpen}`
    const v0: any = kind === 'connection'
      ? { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'v0' }
      : { id, type: 'system', name: 'made elsewhere', description: 'v0', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } }
    const path = `/api/model/${kind}/${id}`
    const wrap = (value: unknown) => (kind === 'connection' ? { connection: value } : { object: value })
    serverAnswers.set(path, wrap(clone(v0)))
    const { getModelQuery } = await import('../modelQuery')
    const bridge = await import('./bridge')
    const lookup = async () => (kind === 'connection' ? getModelQuery().connection(id) : getModelQuery().object(id)) as Promise<any>
    const seed = (value: any) => (kind === 'connection' ? bridge.seedConnectionForEdit(value) : bridge.seedObjectForEdit(value))
    const list = () => (kind === 'connection' ? useModelStore.getState().connections : useModelStore.getState().objects) as any[]
    // 1. Hydrated once (opened on Model Connections / Model Objects), not edited:
    //    through a seed, or through the bridge's own hydration of a selection.
    if (firstOpen === 'seed') seed(await lookup())
    else {
      useModelStore.setState({ selectedItems: [{ type: kind, id }] } as any)
      await vi.waitFor(() => expect(list().some((e) => e.id === id), 'void-run guard: hydrated by the bridge').toBe(true), { timeout: 5_000 })
    }
    expect(list().some((e) => e.id === id), 'void-run guard: seeded').toBe(true)
    // 2. The selection moves on and a re-projection drops the entity from the
    //    store (simulated: the bridge's own re-projection is not driven here).
    useModelStore.setState({ selectedItems: [] } as any)
    await settleWrites()
    bridge.__pauseWritesAsByHopForTest(true)
    try {
      useModelStore.setState((kind === 'connection'
        ? { connections: useModelStore.getState().connections.filter((c) => c.id !== id) }
        : { objects: useModelStore.getState().objects.filter((o) => o.id !== id) }) as any)
      await settleWrites()
      expect(list().some((e) => e.id === id), 'void-run guard: dropped from the store').toBe(false)
      expect(pendingEntityIntents.folded(KEY).some((r) => r.id === id), 'void-run guard: the drop journaled nothing').toBe(false)
      // 3. A colleague's change is projected; the tab never held the entity.
      serverAnswers.set(path, wrap({ ...clone(v0), description: 'by a colleague' }))
      expect(read(kind === 'connection' ? v1.connectionHead : v1.objectHead)[kind === 'connection' ? 'connections' : 'objects'][id], 'void-run guard: not in the overlay').toBeUndefined()
      // 4. Opened again, then edited on another field.
      seed(await lookup())
      expect(list().find((e) => e.id === id)?.description, 'void-run guard: the new copy shown').toBe('by a colleague')
      useModelStore.setState({ selectedItems: [{ type: kind, id }] } as any)
      if (kind === 'connection') useModelStore.getState().updateConnection(id, { label: 'mine' } as any)
      else useModelStore.getState().updateObject(id, { name: 'mine' } as any)
      await settleWrites()
      const journaled = pendingEntityIntents.folded(KEY).find((r) => r.kind === kind && r.id === id) as any
      expect(journaled?.snapshot?.description, 'void-run guard: journaled').toBe('by a colleague')
      // The value this tab knew the server held is the copy it just read, not
      // the one an older hydration left: with 'v0' there, a carry to another
      // version reads the colleague's description as typed by this edit.
      expect(journaled?.carryBaseline?.description ?? journaled?.baseline?.description, 'stale knownServer from the earlier hydration').toBe('by a colleague')
    } finally {
      bridge.__pauseWritesAsByHopForTest(false)
    }
  }

  it('a CONNECTION hydrated earlier and not held: the next seed refreshes the known server value', () => rehydratedNotHeld('connection'), 30_000)
  it('an OBJECT hydrated earlier and not held: the next seed refreshes the known server value', () => rehydratedNotHeld('object'), 30_000)
  it('a CONNECTION hydrated earlier by the bridge itself and not held: the next seed refreshes the known server value', () => rehydratedNotHeld('connection', 'bridge'), 30_000)
  it('an OBJECT hydrated earlier by the bridge itself and not held: the next seed refreshes the known server value', () => rehydratedNotHeld('object', 'bridge'), 30_000)

  // ---- The no-base branch (pending replay, no cycle base, no overlay entry) ----
  async function replayPendingSeeded(id: string) {
    const v1 = versionGraph()
    const seen = { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'old description' }
    const { durabilityKvStore } = await import('./durabilityNamespace')
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: KEY, revision: 1, recordedAt: Date.now(),
      kind: 'connection', op: 'upsert', id,
      snapshot: { ...clone(seen), label: 'A replayed' }, baseline: clone(seen), typed: ['label'],
    }])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    const bridge = await import('./bridge')
    serverAnswers.set(`/api/model/connection/${id}`, { connection: { ...clone(seen), description: 'v0 on the server' } })
    await boot(v1)
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    expect(read(v1.connectionHead).connections[id], 'void-run guard: the overlay never held it').toBeUndefined()
    return { v1, bridge, seen }
  }

  async function editAnother(bridge: any, otherId: string) {
    serverAnswers.set(`/api/model/connection/${otherId}`, { connection: { id: otherId, fromId: 'o-x', toId: 'o-y', label: 'other', description: '' } })
    const { getModelQuery } = await import('../modelQuery')
    bridge.seedConnectionForEdit((await getModelQuery().connection(otherId))!)
    useModelStore.setState({ selectedItems: [{ type: 'connection', id: otherId }] } as any)
    useModelStore.getState().updateConnection(otherId, { label: 'other edited' } as any)
  }

  it('(red on develop and here) a replayed edit the overlay never held, seeded from the server, then a colleague writes the entity into the overlay: the colleague\'s field this tab never typed survives the write', async () => {
    const id = 'k-qa4-n25'
    const { v1, bridge, seen } = await replayPendingSeeded(id)
    const { getModelQuery } = await import('../modelQuery')
    bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
    v1.connectionHead.change((doc: any) => { doc.connections[id] = { ...clone(seen), description: 'C by a colleague' } })
    await settleWrites()
    bridge.__pauseWritesAsByHopForTest(false)
    await editAnother(bridge, `${id}-other`)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[`${id}-other`]?.label, 'void-run guard: the other edit written').toBe('other edited'), { timeout: 8_000 })
    await settleWrites()
    const written = clone(read(v1.connectionHead).connections[id])
    expect({ label: written.label, description: written.description }, 'after the colleague\'s overlay write').toEqual({ label: 'A replayed', description: 'C by a colleague' })
  }, 30_000)

  it('a replayed edit the overlay never held, seeded from the server, then a colleague writes the entity into the overlay: the replayed field survives the rebase and the write (this tab does not touch it)', async () => {
    const id = 'k-qa4-n5'
    const { v1, bridge, seen } = await replayPendingSeeded(id)
    const { getModelQuery } = await import('../modelQuery')
    bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
    v1.connectionHead.change((doc: any) => { doc.connections[id] = { ...clone(seen), description: 'C by a colleague' } })
    await settleWrites()
    bridge.__pauseWritesAsByHopForTest(false)
    await editAnother(bridge, `${id}-other`)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[`${id}-other`]?.label, 'void-run guard: the other edit written').toBe('other edited'), { timeout: 8_000 })
    await settleWrites()
    expect(read(v1.connectionHead).connections[id]?.label, 'the replayed label, dropped by the rebase over the colleague\'s write').toBe('A replayed')
  }, 30_000)

  it('a replayed edit the overlay never held, seeded from the server and NOT edited here: the pending replay is what gets written, as on develop', async () => {
    const id = 'k-qa4-n34'
    const { v1, bridge } = await replayPendingSeeded(id)
    const { getModelQuery } = await import('../modelQuery')
    bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
    // The seed shows the pending replay (develop showed the server copy, 'drawn').
    expect(useModelStore.getState().connections.find((c) => c.id === id)?.label, 'the seed shows the pending replay').toBe('A replayed')
    bridge.__pauseWritesAsByHopForTest(false)
    // An edit of ANOTHER entity runs a capture pass over every held entity and schedules a write.
    await editAnother(bridge, `${id}-other`)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[`${id}-other`], 'void-run guard: the other edit written').toBeDefined(), { timeout: 8_000 })
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[id], 'void-run guard: written').toBeDefined(), { timeout: 8_000 })
    await settleWrites()
    const written = clone(read(v1.connectionHead).connections[id])
    // The seed itself is not a local edit: the replay stays pending and is
    // written as replayed (the seed now shows it, and the capture
    // baseline is the durable value, not the pending one).
    expect(written.label, 'the seed turned the server copy into a local edit over the pending replay').toBe('A replayed')
  }, 30_000)

  it('an edit typed here and not written yet (cycle base, no overlay entry), dropped from the store and seeded again from a read model behind it: the edit is shown', async () => {
    const v1 = versionGraph()
    await boot(v1)
    const id = 'k-qa4-e2'
    const v0 = { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'v0' }
    serverAnswers.set(`/api/model/connection/${id}`, { connection: clone(v0) })
    const { getModelQuery } = await import('../modelQuery')
    const bridge = await import('./bridge')
    bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
    bridge.__pauseWritesAsByHopForTest(true)
    try {
      useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
      useModelStore.getState().updateConnection(id, { label: 'A typed here' } as any)
      await settleWrites()
      expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: pending').toBe(1)
      expect(read(v1.connectionHead).connections[id], 'void-run guard: not written').toBeUndefined()
      useModelStore.setState({ selectedItems: [], connections: useModelStore.getState().connections.filter((c) => c.id !== id) } as any)
      await settleWrites()
      bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
      expect(useModelStore.getState().connections.find((c) => c.id === id)?.label, 'the unwritten edit vanished from the store on the second seed').toBe('A typed here')
    } finally {
      bridge.__pauseWritesAsByHopForTest(false)
    }
  }, 30_000)

  it('same typed-edit case, an OBJECT', async () => {
    const v1 = versionGraph()
    await boot(v1)
    const id = 'o-qa4-e2o'
    const v0 = { id, type: 'system', name: 'made elsewhere', description: 'v0', position: { x: 0, y: 0 }, size: { width: 200, height: 100 } }
    serverAnswers.set(`/api/model/object/${id}`, { object: clone(v0) })
    const { getModelQuery } = await import('../modelQuery')
    const bridge = await import('./bridge')
    bridge.seedObjectForEdit((await getModelQuery().object(id))!)
    bridge.__pauseWritesAsByHopForTest(true)
    try {
      useModelStore.setState({ selectedItems: [{ type: 'object', id }] } as any)
      useModelStore.getState().updateObject(id, { name: 'A typed here' } as any)
      await settleWrites()
      expect((window as any).__bridgeDebug?.().dirtyObj, 'void-run guard: pending').toBe(1)
      expect(read(v1.objectHead).objects[id], 'void-run guard: not written').toBeUndefined()
      useModelStore.setState({ selectedItems: [], objects: useModelStore.getState().objects.filter((o) => o.id !== id) } as any)
      await settleWrites()
      // A colleague's description, compacted into the base model, is what the read model answers now.
      serverAnswers.set(`/api/model/object/${id}`, { object: { ...clone(v0), description: 'S compacted' } })
      bridge.seedObjectForEdit((await getModelQuery().object(id))!)
      const shown = useModelStore.getState().objects.find((o) => o.id === id)
      expect(shown?.name, 'the unwritten edit vanished from the store on the second seed').toBe('A typed here')
      expect(shown?.description, 'the colleague\'s compacted field was not taken (pending edit not rebased)').toBe('S compacted')
    } finally {
      bridge.__pauseWritesAsByHopForTest(false)
    }
  }, 30_000)

  it('(red on develop and here) a pending edit (held, no overlay entry) re-seeded from a read model AHEAD of the first seed: the carry baseline of the next edit is the newer server copy', async () => {
    const v1 = versionGraph()
    await boot(v1)
    const id = 'k-qa4-k2h'
    const v0 = { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'v0' }
    serverAnswers.set(`/api/model/connection/${id}`, { connection: clone(v0) })
    const { getModelQuery } = await import('../modelQuery')
    const bridge = await import('./bridge')
    bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
    bridge.__pauseWritesAsByHopForTest(true)
    try {
      useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
      useModelStore.getState().updateConnection(id, { label: 'A typed here' } as any)
      await settleWrites()
      useModelStore.setState({ selectedItems: [], connections: useModelStore.getState().connections.filter((c) => c.id !== id) } as any)
      await settleWrites()
      serverAnswers.set(`/api/model/connection/${id}`, { connection: { ...clone(v0), description: 'S compacted' } })
      bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
      expect(useModelStore.getState().connections.find((c) => c.id === id)?.description, 'void-run guard: the compacted field shown').toBe('S compacted')
      useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
      useModelStore.getState().updateConnection(id, { technology: 'typed after' } as any)
      await settleWrites()
      const journaled = pendingEntityIntents.folded(KEY).find((r) => r.kind === 'connection' && r.id === id) as any
      expect(journaled?.snapshot?.technology, 'void-run guard: journaled').toBe('typed after')
      expect(journaled?.carryBaseline?.description ?? journaled?.baseline?.description, 'carry baseline: the colleague\'s compacted description read as typed here').toBe('S compacted')
    } finally {
      bridge.__pauseWritesAsByHopForTest(false)
    }
  }, 30_000)

  it('a pending edit seeded over a server copy with a colleague\'s compacted field, then a second colleague writes that field into the overlay: the second colleague\'s value is written, not the compacted one', async () => {
    const v1 = versionGraph()
    await boot(v1)
    const id = 'k-qa4-e67'
    const v0 = { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'v0' }
    serverAnswers.set(`/api/model/connection/${id}`, { connection: clone(v0) })
    const { getModelQuery } = await import('../modelQuery')
    const bridge = await import('./bridge')
    bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
    bridge.__pauseWritesAsByHopForTest(true)
    try {
      useModelStore.setState({ selectedItems: [{ type: 'connection', id }] } as any)
      useModelStore.getState().updateConnection(id, { label: 'A typed here' } as any)
      await settleWrites()
      expect((window as any).__bridgeDebug?.().dirtyConn, 'void-run guard: pending').toBe(1)
      useModelStore.setState({ selectedItems: [], connections: useModelStore.getState().connections.filter((c) => c.id !== id) } as any)
      await settleWrites()
      // A colleague's description, compacted into the base model, is what the read model answers now.
      serverAnswers.set(`/api/model/connection/${id}`, { connection: { ...clone(v0), description: 'S compacted' } })
      bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
      const shown = useModelStore.getState().connections.find((c) => c.id === id)
      expect(shown?.label, 'void-run guard: the pending edit shown').toBe('A typed here')
      expect(shown?.description, 'void-run guard: the compacted field shown').toBe('S compacted')
      // A second colleague writes the description into the overlay.
      v1.connectionHead.change((doc: any) => { doc.connections[id] = { ...clone(v0), description: 'C by a second colleague' } })
      await settleWrites()
      const after = useModelStore.getState().connections.find((c) => c.id === id)
      expect({ label: after?.label, description: after?.description }, 'the store after the second colleague\'s overlay write').toEqual({ label: 'A typed here', description: 'C by a second colleague' })
    } finally {
      bridge.__pauseWritesAsByHopForTest(false)
    }
    await editAnother(bridge, `${id}-other`)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[id]?.label, 'void-run guard: written').toBe('A typed here'), { timeout: 8_000 })
    await settleWrites()
    const written = clone(read(v1.connectionHead).connections[id])
    expect(written.description, 'a field this tab never typed was written over the second colleague').toBe('C by a second colleague')
  }, 30_000)

  it('a replayed edit the overlay never held, seeded twice while the read model catches up, then a colleague writes the entity into the overlay: the rebase base is the LATEST server copy, as on develop', async () => {
    const id = 'k-qa4-n2'
    const { v1, bridge, seen } = await replayPendingSeeded(id)
    const { getModelQuery } = await import('../modelQuery')
    bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
    expect(useModelStore.getState().connections.find((c) => c.id === id)?.description, 'void-run guard: the first, lagging server copy').toBe('v0 on the server')
    useModelStore.setState({ connections: useModelStore.getState().connections.filter((c) => c.id !== id) } as any)
    await settleWrites()
    // The read model caught up with what the dead tab saw.
    serverAnswers.set(`/api/model/connection/${id}`, { connection: clone(seen) })
    bridge.seedConnectionForEdit((await getModelQuery().connection(id))!)
    expect(useModelStore.getState().connections.find((c) => c.id === id)?.description, 'void-run guard: the second server copy').toBe('old description')
    v1.connectionHead.change((doc: any) => { doc.connections[id] = { ...clone(seen), description: 'C by a colleague' } })
    await settleWrites()
    bridge.__pauseWritesAsByHopForTest(false)
    await editAnother(bridge, `${id}-other`)
    await vi.waitFor(() => expect(read(v1.connectionHead).connections[`${id}-other`]?.label, 'void-run guard: the other edit written').toBe('other edited'), { timeout: 8_000 })
    await settleWrites()
    const written = clone(read(v1.connectionHead).connections[id])
    // The description equals the latest server copy, so it is not this tab's
    // change: the colleague's value is kept. Measured from the first, stale
    // copy it reads as typed here and the dead tab's value is written over it.
    expect({ label: written.label, description: written.description }, 'the document after the write').toEqual({ label: 'A replayed', description: 'C by a colleague' })
  }, 30_000)

  // ---- The five cases above for both kinds, each requiring IN THE
  // DOCUMENT the replayed (or typed) field and the colleague's, plus an
  // intent with no baseline (a creation never written). ----
  type Kind = 'connection' | 'object'
  function adapter(kind: Kind) {
    const isC = kind === 'connection'
    const typedField = isC ? 'label' : 'name'
    return {
      typedField,
      /** A field the next edit types, held by neither the server nor the colleague. */
      nextField: isC ? 'technology' : 'shortDescription',
      doc: (g: Graph, id: string) => (isC ? read(g.connectionHead).connections : read(g.objectHead).objects)[id],
      entity: (id: string, over: Record<string, unknown> = {}): any => (isC
        ? { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'old description', ...over }
        : { id, type: 'system', name: 'drawn', description: 'old description', position: { x: 0, y: 0 }, size: { width: 200, height: 100 }, ...over }),
      path: (id: string) => `/api/model/${kind}/${id}`,
      wrap: (value: unknown) => (isC ? { connection: value } : { object: value }),
      putInOverlay: (g: Graph, id: string, value: unknown) => (isC
        ? g.connectionHead.change((doc: any) => { doc.connections[id] = clone(value) })
        : g.objectHead.change((doc: any) => { doc.objects[id] = clone(value) })),
      lookup: async (id: string): Promise<any> => {
        const { getModelQuery } = await import('../modelQuery')
        return isC ? getModelQuery().connection(id) : getModelQuery().object(id)
      },
      seed: async (value: any) => {
        const bridge = await import('./bridge')
        if (isC) bridge.seedConnectionForEdit(value)
        else bridge.seedObjectForEdit(value)
      },
      shown: (id: string): any => (isC ? useModelStore.getState().connections : useModelStore.getState().objects).find((e: any) => e.id === id),
      select: (id: string) => useModelStore.setState({ selectedItems: [{ type: kind, id }] } as any),
      update: (id: string, patch: Record<string, unknown>) => (isC
        ? useModelStore.getState().updateConnection(id, patch as any)
        : useModelStore.getState().updateObject(id, patch as any)),
      drop: (id: string) => useModelStore.setState((isC
        ? { selectedItems: [], connections: useModelStore.getState().connections.filter((c) => c.id !== id) }
        : { selectedItems: [], objects: useModelStore.getState().objects.filter((o) => o.id !== id) }) as any),
      dirty: () => (window as any).__bridgeDebug?.()[isC ? 'dirtyConn' : 'dirtyObj'],
      journaled: (id: string): any => pendingEntityIntents.folded(KEY).find((r) => r.kind === kind && r.id === id),
    }
  }

  /** A previous page load died with this upsert journaled and not written. */
  /** The rows « Modifications à revoir » holds for an entity: [field, mine]. */
  async function offered(id: string): Promise<unknown[]> {
    const { loadRepointOverrides } = await import('./repointOverrides')
    const { workspaceKvStore } = await import('../modelQuery/kvStore')
    return (await loadRepointOverrides(workspaceKvStore())).filter((row) => row.entityId === id).map((row) => [row.path[2], row.lateValue])
  }

  async function journalDeadTab(kind: Kind, id: string, snapshot: unknown, baseline?: unknown): Promise<void> {
    const { durabilityKvStore } = await import('./durabilityNamespace')
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: KEY, revision: 1, recordedAt: Date.now(), kind, op: 'upsert', id,
      snapshot: clone(snapshot),
      ...(baseline !== undefined ? { baseline: clone(baseline), typed: [adapter(kind).typedField] } : {}),
    }])
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
  }

  /** Booted on `v1`, writes paused, the replay pending and not written. */
  async function bootReplayPaused(kind: Kind, v1: Graph, id: string) {
    const a = adapter(kind)
    const bridge = await import('./bridge')
    await boot(v1)
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect(a.dirty(), 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
    expect(a.doc(v1, id), 'void-run guard: the overlay never held it').toBeUndefined()
    return bridge
  }

  /** As `bootReplayPaused`, where the overlay may hold the entity by then. */
  async function bootReplayPausedAllowingOverlay(kind: Kind, v1: Graph): Promise<void> {
    const a = adapter(kind)
    const bridge = await import('./bridge')
    await boot(v1)
    bridge.__pauseWritesAsByHopForTest(true)
    await vi.waitFor(() => expect(a.dirty(), 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
    await settleWrites()
  }

  /** An edit of ANOTHER entity of the same kind: runs a write pass. */
  async function editAnotherOf(kind: Kind, v1: Graph, otherId: string): Promise<void> {
    const a = adapter(kind)
    serverAnswers.set(a.path(otherId), a.wrap(a.entity(otherId, { [a.typedField]: 'other' })))
    await a.seed(await a.lookup(otherId))
    a.select(otherId)
    a.update(otherId, { [a.typedField]: 'other edited' })
    await vi.waitFor(() => expect(a.doc(v1, otherId)?.[a.typedField], 'void-run guard: the other edit written').toBe('other edited'), { timeout: 8_000 })
    await settleWrites()
  }

  describe.each(['connection', 'object'] as const)('the replayed field, a %s', (kind) => {
    const a = adapter(kind)
    const tag = kind === 'connection' ? 'k' : 'o'

    it.each([
      ['the read model answers', true],
      ['the read model does not know it (404) so the local index answers', false],
    ])('a replayed edit the overlay never held, %s, then a colleague writes it into the overlay: both fields in the document', async (_case, serverKnows) => {
      const v1 = versionGraph()
      const id = `${tag}-rc15-never-held-${serverKnows}`
      const onServer = a.entity(id, { description: 'from the read model' })
      await journalDeadTab(kind, id, { ...onServer, [a.typedField]: 'A replayed' }, onServer)
      const bridge = await bootReplayPaused(kind, v1, id)
      if (serverKnows) serverAnswers.set(a.path(id), a.wrap(clone(onServer)))
      const found = await a.lookup(id)
      expect(found?.[a.typedField], 'void-run guard: who answered').toBe(serverKnows ? 'drawn' : 'A replayed')
      await a.seed(found)
      expect(a.shown(id)?.[a.typedField], 'the replayed field shown').toBe('A replayed')
      a.putInOverlay(v1, id, { ...onServer, description: 'by a colleague' })
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      a.select(id)
      a.update(id, { [a.nextField]: 'typed after' })
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('typed after'), { timeout: 5_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect(doc[a.typedField], 'the replayed field in the document').toBe('A replayed')
      expect(doc.description, 'the colleague\'s field in the document').toBe('by a colleague')
    }, 30_000)

    // The degraded offline replay — no
    // witness, no substrate (every read fails), the overlay does not hold the
    // entity — then a colleague's field reaches the overlay after the crash.
    // The replay's cycle base is the journal's merge baseline, so the
    // colleague's field is not read as typed here.
    it('an offline replay with no overlay entry, then a colleague\'s field through the overlay: both fields in the document', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15-b7b`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      const bridge = await bootReplayPaused(kind, v1, id)
      a.putInOverlay(v1, id, { ...seen, description: 'by a colleague after the crash' })
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 5_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], description: doc?.description }, 'the document').toEqual({ typed: 'A replayed', description: 'by a colleague after the crash' })
    }, 30_000)

    // Seeded from the local
    // index (which the replay fed with the UNSENT value), the capture baseline
    // must stay the durable value. As the raw copy it would record the next
    // keystroke with the replayed field as its own baseline: not typed, and a
    // later crash replay would drop it.
    it('local-index seed, then a keystroke: the next record\'s merge baseline does not hold the unsent replayed value', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15-new1-baseline`
      const onServer = a.entity(id, { description: 'from the read model' })
      await journalDeadTab(kind, id, { ...onServer, [a.typedField]: 'A replayed' }, onServer)
      const bridge = await bootReplayPaused(kind, v1, id)
      try {
        const found = await a.lookup(id)
        expect(found?.[a.typedField], 'void-run guard: the local index answered the unsent value').toBe('A replayed')
        await a.seed(found)
        a.select(id)
        a.update(id, { [a.nextField]: 'typed after' })
        await settleWrites()
        const journaled = a.journaled(id)
        expect(journaled?.snapshot?.[a.nextField], 'void-run guard: journaled').toBe('typed after')
        expect(journaled?.baseline?.[a.typedField], 'the replayed field stays typed').toBe('drawn')
      } finally {
        bridge.__pauseWritesAsByHopForTest(false)
      }
    }, 30_000)

    // The overlay held the
    // entity when the replay injected it (no cycle base from the replay), and
    // a compaction removed the entry since. The seed falls back to the
    // journal's merge baseline; without it the pending value would stand
    // whole and the colleague's compacted field would be written over.
    it('the overlay held it at the replay, a compaction removed it, then a seed: both fields in the document', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15-held-then-compacted`
      const seen = a.entity(id)
      a.putInOverlay(v1, id, seen)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      const bridge = await import('./bridge')
      await boot(v1)
      bridge.__pauseWritesAsByHopForTest(true)
      await vi.waitFor(() => expect(a.dirty(), 'void-run guard: replayed, pending').toBe(1), { timeout: 5_000 })
      await settleWrites()
      // The compaction: the entry leaves the overlay, the colleague's field
      // sits in the base model the read model answers from.
      if (kind === 'connection') v1.connectionHead.change((doc: any) => { delete doc.connections[id] })
      else v1.objectHead.change((doc: any) => { delete doc.objects[id] })
      serverAnswers.set(a.path(id), a.wrap({ ...seen, description: 'by a colleague, compacted' }))
      await settleWrites()
      a.drop(id)
      await settleWrites()
      await a.seed(await a.lookup(id))
      expect(a.shown(id)?.description, 'the colleague\'s compacted field shown').toBe('by a colleague, compacted')
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 5_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], description: doc?.description }, 'the document').toEqual({ typed: 'A replayed', description: 'by a colleague, compacted' })
    }, 30_000)

    // The branch where the WITNESS
    // answered the entity (`current`). Its edit base is advanced over the
    // witness's value; measured from the journal baseline instead, the
    // colleague's first value would read as typed here and a second colleague
    // change arriving through the overlay would be dropped.
    it('the witness answers the entity: a second colleague change through the overlay reaches the document', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15-witnessed`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      const first = { ...seen, description: 'C1 by a colleague' }
      serverAnswers.set('/api/model/durability-witness', {
        // `batches`: journals of earlier tests in this file, stamped, are
        // still on the shared store and ask about theirs; without it the
        // whole answer is discarded (`fetchDurabilityWitness`).
        landscapeId: 'default', versionId: 'V1', absenceProvable: false, batches: {},
        objects: kind === 'object' ? { [id]: first } : {},
        connections: kind === 'connection' ? { [id]: first } : {},
      })
      const bridge = await bootReplayPaused(kind, v1, id)
      expect(serverRequests, 'void-run guard: the witness was asked').toContain('/api/model/durability-witness')
      expect(serverRequests, 'void-run guard: the witness answered, this id was not read as a substrate').not.toContain(a.path(id))
      // The replay merged over the witness's value (the local index holds
      // what was injected; the read model's point route answers 404).
      expect((await a.lookup(id))?.description, 'void-run guard: merged over the witness').toBe('C1 by a colleague')
      a.putInOverlay(v1, id, { ...seen, description: 'C2 by a colleague' })
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 5_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], description: doc?.description }, 'the document').toEqual({ typed: 'A replayed', description: 'C2 by a colleague' })
    }, 30_000)

    // The rule the fix keeps: an entity the
    // overlay held when the witnesses were read keeps `knownServer*` as its
    // base. Where the dead tab's typed value already reached the overlay (its
    // write landed, a colleague changed another field since), that field is
    // not this tab's pending change any more: a colleague's later change of
    // it wins.
    it('the overlay held it at the replay with the typed value already written: a colleague\'s later change of that field reaches the document', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15-held-convergent`
      const seen = a.entity(id)
      a.putInOverlay(v1, id, { ...seen, [a.typedField]: 'A replayed', description: 'C1 by a colleague' })
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      const bridge = await import('./bridge')
      await boot(v1)
      bridge.__pauseWritesAsByHopForTest(true)
      // The document holds the text already, nothing is written again.
      await vi.waitFor(() => expect(a.journaled(id)?.typed, 'void-run guard: adopted, still owed').toEqual([a.typedField]), { timeout: 5_000 })
      await settleWrites()
      expect(a.dirty(), 'not written again').toBe(0)
      a.putInOverlay(v1, id, { ...seen, [a.typedField]: 'B by a colleague', description: 'C1 by a colleague' })
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], description: doc?.description }, 'the document').toEqual({ typed: 'B by a colleague', description: 'C1 by a colleague' })
    }, 30_000)

    // The overlay entry re-materialised
    // under a NEW reference with equal content during the awaits (a segment
    // reloaded) is still the held entity: no base advanced over it, so the
    // field the dead tab already wrote does not read as typed.
    it('the held entry comes back equal under a new reference during the witness call: a colleague\'s later change of the written field reaches the document', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15-held-rematerialised`
      const other = `${id}-not-held`
      const seen = a.entity(id)
      const held = { ...seen, [a.typedField]: 'A replayed', description: 'C1 by a colleague' }
      a.putInOverlay(v1, id, held)
      const { durabilityKvStore } = await import('./durabilityNamespace')
      const record = (rid: string, revision: number) => ({
        workspaceKey: KEY, revision, recordedAt: Date.now(), kind, op: 'upsert', id: rid,
        snapshot: { ...clone(a.entity(rid)), [a.typedField]: 'A replayed' },
        baseline: clone(a.entity(rid)),
        typed: [a.typedField],
      })
      await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [record(id, 1), record(other, 2)])
      await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
      let rematerialised = false
      readModelInstrumented({
        delay: (p) => (p === '/api/model/durability-witness' ? 400 : undefined),
        onAsked: (p) => {
          if (p !== '/api/model/durability-witness' || rematerialised) return
          rematerialised = true
          a.putInOverlay(v1, id, { ...held })
        },
      })
      const bridge = await import('./bridge')
      await boot(v1)
      bridge.__pauseWritesAsByHopForTest(true)
      // The held one already has the text: nothing of it is written again.
      await vi.waitFor(() => expect(a.dirty(), 'void-run guard: the one not held replayed, pending').toBe(1), { timeout: 5_000 })
      await settleWrites()
      expect(rematerialised, 'void-run guard: the entry came back during the witness call').toBe(true)
      a.putInOverlay(v1, id, { ...held, [a.typedField]: 'B by a colleague' })
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-third`)
      await vi.waitFor(() => expect(a.doc(v1, other)?.[a.typedField], 'void-run guard: the write pass ran').toBe('A replayed'), { timeout: 5_000 })
      await settleWrites()
      expect(a.doc(v1, id)?.[a.typedField], 'the colleague\'s change').toBe('B by a colleague')
    }, 30_000)

    // The witness answers an older copy
    // while a colleague writes the entity into the overlay during that call:
    // the overlay entry, the newest value, is what the replay merges over.
    it('a colleague writes it into the overlay DURING an answering witness call: the replay merges over the overlay entry', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15-witness-then-overlay`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      serverAnswers.set('/api/model/durability-witness', {
        landscapeId: 'default', versionId: 'V1', absenceProvable: false, batches: {},
        objects: kind === 'object' ? { [id]: { ...seen, description: 'C1 older' } } : {},
        connections: kind === 'connection' ? { [id]: { ...seen, description: 'C1 older' } } : {},
      })
      let colleagueWrote = false
      readModelInstrumented({
        delay: (p) => (p === '/api/model/durability-witness' ? 400 : undefined),
        onAsked: (p) => {
          if (p !== '/api/model/durability-witness' || colleagueWrote) return
          colleagueWrote = true
          a.putInOverlay(v1, id, { ...seen, description: 'C2 newest' })
        },
      })
      await bootReplayPausedAllowingOverlay(kind, v1)
      expect(colleagueWrote, 'void-run guard: the colleague wrote during the witness call').toBe(true)
      expect((await a.lookup(id))?.description, 'the replayed value merged over the overlay entry').toBe('C2 newest')
      const bridge = await import('./bridge')
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 5_000 })
      await settleWrites()
      expect(a.doc(v1, id)?.description, 'the colleague\'s newest field').toBe('C2 newest')
    }, 30_000)

    it('a replayed edit the overlay never held, no seed: the colleague\'s field compacted into the base model and the replayed field, both in the document (case 3)', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15-compacted`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      serverAnswers.set(a.path(id), a.wrap({ ...seen, description: 'by a colleague, compacted' }))
      await boot(v1)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 8_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect(doc[a.typedField], 'the replayed field in the document').toBe('A replayed')
      expect(doc.description, 'the colleague\'s compacted field in the document').toBe('by a colleague, compacted')
    }, 30_000)

    it('a replayed edit the overlay never held, seeded, then a colleague writes it into the overlay and another entity is edited: both fields in the document', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15-n25`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      serverAnswers.set(a.path(id), a.wrap({ ...seen, description: 'v0 on the server' }))
      const bridge = await bootReplayPaused(kind, v1, id)
      await a.seed(await a.lookup(id))
      a.putInOverlay(v1, id, { ...seen, description: 'C by a colleague' })
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], description: doc?.description }, 'the document').toEqual({ typed: 'A replayed', description: 'C by a colleague' })
    }, 30_000)

    it('a pending edit (no overlay entry) re-seeded from a read model ahead: the carry baseline is the newer copy, and both fields reach the document', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-rc15-k2h`
      const v0 = a.entity(id, { description: 'v0' })
      serverAnswers.set(a.path(id), a.wrap(clone(v0)))
      const bridge = await import('./bridge')
      await a.seed(await a.lookup(id))
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        a.select(id)
        a.update(id, { [a.typedField]: 'A typed here' })
        await settleWrites()
        a.drop(id)
        await settleWrites()
        serverAnswers.set(a.path(id), a.wrap({ ...v0, description: 'S compacted' }))
        await a.seed(await a.lookup(id))
        expect(a.shown(id)?.description, 'void-run guard: the compacted field shown').toBe('S compacted')
        a.select(id)
        a.update(id, { [a.nextField]: 'typed after' })
        await settleWrites()
        const journaled = a.journaled(id)
        expect(journaled?.snapshot?.[a.nextField], 'void-run guard: journaled').toBe('typed after')
        expect(journaled?.carryBaseline?.description ?? journaled?.baseline?.description, 'carry baseline').toBe('S compacted')
        expect(journaled?.carryBaseline?.[a.typedField] ?? journaled?.baseline?.[a.typedField], 'the typed field stays typed').toBe('drawn')
      } finally {
        bridge.__pauseWritesAsByHopForTest(false)
      }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('typed after'), { timeout: 5_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], description: doc?.description }, 'the document').toEqual({ typed: 'A typed here', description: 'S compacted' })
    }, 30_000)

    it('an intent with no baseline (an entity this tab created and never wrote), seeded over a copy the read model still holds: the creation is shown and written, nothing seeds the bases', async () => {
      // The read model holds an older entity with the same id (a re-add after
      // a tombstone the projection has not caught up with). Before this fix that
      // copy took the store, the edit base and the capture baseline, and the
      // next edit wrote it over the creation.
      const v1 = versionGraph()
      const id = `${tag}-rc15-created`
      const created = a.entity(id, { [a.typedField]: 'A created', description: 'mine' })
      await journalDeadTab(kind, id, created)
      serverAnswers.set(a.path(id), a.wrap(a.entity(id, { [a.typedField]: 'older copy', description: 'older' })))
      const bridge = await bootReplayPaused(kind, v1, id)
      const found = await a.lookup(id)
      expect(found?.[a.typedField], 'void-run guard: the read model answered its older copy').toBe('older copy')
      await a.seed(found)
      expect(a.shown(id)?.[a.typedField], 'the creation shown').toBe('A created')
      a.select(id)
      a.update(id, { [a.nextField]: 'typed after' })
      await settleWrites()
      const journaled = a.journaled(id)
      expect(journaled?.snapshot?.[a.nextField], 'void-run guard: journaled').toBe('typed after')
      expect(journaled?.baseline, 'the capture baseline stays empty (a creation)').toBeUndefined()
      expect(journaled?.carryBaseline, 'the known server value stays empty').toBeUndefined()
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('typed after'), { timeout: 5_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], description: doc?.description }, 'the document').toEqual({ typed: 'A created', description: 'mine' })
    }, 30_000)

    // The creation is not put in the
    // capture baseline, but it must stay resident: a re-projection between
    // the seed and the next keystroke would drop it from the store, and the
    // keystroke would go to an id the store no longer holds.
    it('an intent with no baseline stays in the store across a re-projection, and the next edit reaches the document', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15-created-resident`
      const created = a.entity(id, { [a.typedField]: 'A created', description: 'mine' })
      await journalDeadTab(kind, id, created)
      serverAnswers.set(a.path(id), a.wrap(a.entity(id, { [a.typedField]: 'older copy', description: 'older' })))
      const bridge = await bootReplayPaused(kind, v1, id)
      await a.seed(await a.lookup(id))
      expect(a.shown(id)?.[a.typedField], 'void-run guard: the creation shown').toBe('A created')
      // The store is re-projected from the server render (opening a diagram
      // the registry does not hold: `projectActive`), with the writes still
      // held so the creation stays unwritten.
      // (The timeline keeps 500 entries: emptied first, a count cannot be
      // capped at the same number before and after.)
      const { readClientTimeline, resetClientTimeline } = await import('../observability/clientTimeline')
      resetClientTimeline()
      const projections = () => readClientTimeline().entries.filter((e) => e.name === 'diagram.store.project').length
      const before = projections()
      useModelStore.setState({ currentDiagramId: `${id}-elsewhere` } as any)
      await vi.waitFor(() => expect(projections(), 'void-run guard: the store was re-projected').toBeGreaterThan(before), { timeout: 5_000 })
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      expect(a.doc(v1, id), 'void-run guard: the creation is still unwritten').toBeUndefined()
      expect(a.shown(id)?.[a.typedField], 'still resident after the re-projection').toBe('A created')
      a.select(id)
      a.update(id, { [a.nextField]: 'typed after' })
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('typed after'), { timeout: 5_000 })
    }, 30_000)
  })

  // ---- Branches the cases above do not reach.
  // Every case above reaches the substrate because the witness POST 404s; these
  // drive the witness answering, a slow, failing or hanging substrate read, the
  // cap, and the no-substrate base without a seed. ----

  /** The read model as `readModelBehind`, plus: every path asked (`seen`), a
   * per-path delay that honours the request's AbortSignal (`'hang'`: until
   * aborted), and a forced status. */
  function readModelInstrumented(o: {
    seen?: string[]
    delay?: (path: string) => number | 'hang' | undefined
    status?: (path: string) => number | undefined
    onAsked?: (path: string) => void
  } = {}): void {
    __setServerFetchForTest(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'http://test.invalid').pathname
      o.seen?.push(path)
      o.onAsked?.(path)
      const wait = o.delay?.(path)
      if (wait !== undefined) {
        await new Promise<void>((resolve, reject) => {
          const signal = init?.signal
          const abort = () => reject(new DOMException('aborted', 'AbortError'))
          if (signal?.aborted) { abort(); return }
          signal?.addEventListener('abort', abort, { once: true })
          if (wait !== 'hang') setTimeout(resolve, wait)
        })
      }
      const forced = o.status?.(path)
      if (forced !== undefined) return new Response('{}', { status: forced })
      const body = serverAnswers.get(path)
      if (body === undefined) return new Response('{}', { status: 404 })
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    })
  }

  function witnessAnswers(kind: Kind, id: string, value: unknown): void {
    serverAnswers.set('/api/model/durability-witness', {
      landscapeId: 'default', versionId: 'V1', absenceProvable: true,
      objects: kind === 'object' ? { [id]: clone(value) } : {},
      connections: kind === 'connection' ? { [id]: clone(value) } : {},
      batches: {},
    })
  }

  describe.each(['connection', 'object'] as const)('the replayed field, other branches, a %s', (kind) => {
    const a = adapter(kind)
    const tag = kind === 'connection' ? 'k' : 'o'

    // No edit base when nothing remote is known: the seed's journal
    // fallback masks it, so this case has NO seed.
    it('the witness fails and the read model does not know it (404), no seed, a colleague writes it into the overlay before the replay is written: both fields in the document', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15qa-404-noseed`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      const bridge = await bootReplayPaused(kind, v1, id)
      a.putInOverlay(v1, id, { ...seen, description: 'by a colleague' })
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 5_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], description: doc?.description }, 'the document').toEqual({ typed: 'A replayed', description: 'by a colleague' })
    }, 30_000)

    // The local index is fed the merged value, not the journaled one.
    it('the substrate answered at replay, the read model no longer answers at the seed (the local index does): the index holds the merged value and both fields reach the document', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15qa-index-merged`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      serverAnswers.set(a.path(id), a.wrap({ ...seen, description: 'by a colleague, compacted' }))
      const bridge = await bootReplayPaused(kind, v1, id)
      serverAnswers.delete(a.path(id))
      const found = await a.lookup(id)
      expect(found?.[a.typedField], 'void-run guard: the local index answered').toBe('A replayed')
      expect(found?.description, 'the index holds the merged value').toBe('by a colleague, compacted')
      await a.seed(found)
      bridge.__pauseWritesAsByHopForTest(false)
      a.select(id)
      a.update(id, { [a.nextField]: 'typed after' })
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('typed after'), { timeout: 5_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], description: doc?.description }, 'the document').toEqual({ typed: 'A replayed', description: 'by a colleague, compacted' })
    }, 30_000)

    // The substrate stays out of current*: there it would acknowledge the intent.
    it('a substrate already equal to the journaled value acknowledges nothing: the replay still writes it', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15qa-substrate-no-ack`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      serverAnswers.set(a.path(id), a.wrap({ ...seen, [a.typedField]: 'A replayed' }))
      await boot(v1)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField], 'written into the overlay, not acknowledged on a substrate').toBe('A replayed'), { timeout: 8_000 })
    }, 30_000)

    // No substrate read for ids the witness answered.
    it('the witness answers: no substrate read, and its value is merged', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15qa-witness`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      witnessAnswers(kind, id, { ...seen, description: 'by a colleague, compacted' })
      const asked: string[] = []
      readModelInstrumented({ seen: asked })
      await boot(v1)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 8_000 })
      await settleWrites()
      expect(asked, 'void-run guard: the witness was asked').toContain('/api/model/durability-witness')
      expect(asked.filter((p) => p === a.path(id)), 'no substrate read for an id the witness answered').toEqual([])
      expect(a.doc(v1, id)?.description, 'the witness value merged').toBe('by a colleague, compacted')
    }, 30_000)

    // A substrate that answers within the deadline is used.
    it('a substrate answering after 300 ms (within the deadline) is merged', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15qa-slow`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      serverAnswers.set(a.path(id), a.wrap({ ...seen, description: 'by a colleague, compacted' }))
      readModelInstrumented({ delay: (p) => (p === a.path(id) ? 300 : undefined) })
      await boot(v1)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 8_000 })
      await settleWrites()
      expect(a.doc(v1, id)?.description).toBe('by a colleague, compacted')
    }, 30_000)

    // A hanging read must not wedge the replay.
    it('a substrate read that never answers: the replay still writes the journaled value, within the deadline', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15qa-hang`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      const asked: string[] = []
      readModelInstrumented({ seen: asked, delay: (p) => (p === a.path(id) ? 'hang' : undefined) })
      await boot(v1)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 8_000 })
      expect(asked, 'void-run guard: the substrate was asked').toContain(a.path(id))
    }, 30_000)

    // A substrate read error must not escape and abort the whole replay.
    it('a substrate read failing (500): the replay still writes the journaled value', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15qa-500`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      const asked: string[] = []
      readModelInstrumented({ seen: asked, status: (p) => (p === a.path(id) ? 500 : undefined) })
      await boot(v1)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 8_000 })
      expect(asked, 'void-run guard: the substrate was asked').toContain(a.path(id))
    }, 30_000)

    // The carry baseline is not the raw server copy: a colleague's
    // change of the very field typed here must stay a conflict for the carry.
    it('variant: re-seeded from a copy where a colleague also changed the typed field: the carry baseline keeps the value this tab saw for it', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-rc15qa-k2h-conflict`
      const v0 = a.entity(id, { description: 'v0' })
      serverAnswers.set(a.path(id), a.wrap(clone(v0)))
      const bridge = await import('./bridge')
      await a.seed(await a.lookup(id))
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        a.select(id)
        a.update(id, { [a.typedField]: 'A typed here' })
        await settleWrites()
        a.drop(id)
        await settleWrites()
        serverAnswers.set(a.path(id), a.wrap({ ...v0, [a.typedField]: 'B by a colleague', description: 'S compacted' }))
        await a.seed(await a.lookup(id))
        expect(a.shown(id)?.[a.typedField], 'void-run guard: the pending edit shown').toBe('A typed here')
        const journaled = a.journaled(id)
        expect(journaled?.carryBaseline?.description, 'void-run guard: carry advanced').toBe('S compacted')
        expect(journaled?.carryBaseline?.[a.typedField], 'the typed field keeps the value seen').toBe('drawn')
      } finally {
        bridge.__pauseWritesAsByHopForTest(false)
      }
    }, 30_000)

    // The replay is measured from the merge baseline, not the carry baseline.
    it('a journal record whose carry baseline differs from its merge baseline: the substrate merge measures typed fields from the merge baseline', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc15qa-carry-vs-merge`
      const seen = a.entity(id, { description: 'X' })
      const { durabilityKvStore } = await import('./durabilityNamespace')
      await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
        workspaceKey: KEY, revision: 1, recordedAt: Date.now(), kind, op: 'upsert', id,
        snapshot: { ...clone(seen), [a.typedField]: 'A replayed' },
        baseline: clone(seen),
        carryBaseline: { ...clone(seen), description: 'Y, an older server value' },
        typed: [a.typedField],
      }])
      await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
      serverAnswers.set(a.path(id), a.wrap({ ...seen, description: 'Z by a colleague' }))
      await boot(v1)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 8_000 })
      await settleWrites()
      expect(a.doc(v1, id)?.description, 'the colleague\'s field').toBe('Z by a colleague')
    }, 30_000)
  })

  // Without a cap: 51 replayed edits the witness could not answer, at most 50 substrate reads.
  it('the substrate reads are capped at 50 per pass', async () => {
    const v1 = versionGraph()
    // Earlier cases leave pending records of this workspace in memory; they would share the cap.
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    const { durabilityKvStore } = await import('./durabilityNamespace')
    const ids = Array.from({ length: 51 }, (_, i) => `k-rc15qa-cap-${i}`)
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', ids.map((id, i) => ({
      workspaceKey: KEY, revision: i + 1, recordedAt: Date.now(), kind: 'connection', op: 'upsert', id,
      snapshot: { id, fromId: 'o-x', toId: 'o-y', label: 'A replayed', description: 'd' },
      baseline: { id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'd' },
      typed: ['label'],
    })))
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    const asked: string[] = []
    readModelInstrumented({ seen: asked })
    await boot(v1)
    await vi.waitFor(() => expect(ids.filter((id) => read(v1.connectionHead).connections[id]?.label === 'A replayed').length).toBe(51), { timeout: 10_000 })
    const reads = asked.filter((p) => p.startsWith('/api/model/connection/k-rc15qa-cap-'))
    expect(reads.length, 'substrate reads').toBe(50)
  }, 30_000)

  it.together((it) => {
  describe.each(['connection', 'object'] as const)('adversarial cases, a %s', (kind) => {
    const a = adapter(kind)
    const tag = kind === 'connection' ? 'k' : 'o'

    it.each([
      ['the substrate read', 'substrate'],
      ['the (failing) witness call', 'witness'],
    ])('ATTACK A1: a colleague writes the entity into the overlay DURING %s: both fields in the document', async (_during, during) => {
      const v1 = versionGraph()
      const id = `${tag}-rc15qa-a1-${during}`
      const trigger = during === 'witness' ? '/api/model/durability-witness' : a.path(id)
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      serverAnswers.set(a.path(id), a.wrap({ ...seen, description: 'by a colleague, compacted' }))
      let colleagueWrote = false
      readModelInstrumented({
        delay: (p) => (p === trigger ? 400 : undefined),
        onAsked: (p) => {
          if (p !== trigger || colleagueWrote) return
          colleagueWrote = true
          a.putInOverlay(v1, id, { ...seen, description: 'C newest by a colleague' })
        },
      })
      await boot(v1)
      await vi.waitFor(() => expect(colleagueWrote, 'void-run guard: the trigger was asked').toBe(true), { timeout: 8_000 })
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField]).toBe('A replayed'), { timeout: 8_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], description: doc?.description }, 'the document').toEqual({ typed: 'A replayed', description: 'C newest by a colleague' })
    }, 30_000)
  })
  })

  // ---- More attacks, which the cases above do
  // not reach. ----
  describe.each(['connection', 'object'] as const)('the replayed field, further attacks, a %s', (kind) => {
    const a = adapter(kind)
    const tag = kind === 'connection' ? 'k' : 'o'

    /** The dead tab wrote `typedField` (it reached the server and a compaction
     * folded it into the base model, so the overlay no longer holds the
     * entity), then typed `nextField`, re-recorded against the value it had
     * hydrated (baseline: `seen`), and died before that second write. */
    async function journalWrittenThenTyped(id: string, seen: Record<string, unknown>, over: Record<string, unknown> = {}): Promise<void> {
      const { durabilityKvStore } = await import('./durabilityNamespace')
      await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', [{
        workspaceKey: KEY, revision: 1, recordedAt: Date.now(), kind, op: 'upsert', id,
        snapshot: { ...clone(seen), [a.typedField]: 'A replayed', [a.nextField]: 'G unsent' },
        baseline: clone(seen),
        carryBaseline: { ...clone(seen), [a.typedField]: 'A replayed' },
        typed: [a.typedField, a.nextField], ...over,
      }])
      await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    }

    // X1: the server's copy
    // already holds the typed value. When the OVERLAY holds that copy, a
    // colleague's later change of the field wins (« the overlay held it at the
    // replay with the typed value already written » above). Folded into the
    // base model by a compaction, the same copy answered by the witness or the
    // substrate must give the same outcome.
    it.each([
      ['the witness', 'witness'],
      ['the substrate (the witness fails)', 'substrate'],
    ])('X1: %s answers a copy already holding the typed value, then a colleague changes that field before the replay is written: the colleague\'s change reaches the document, as when the overlay held it', async (_who, who) => {
      const v1 = versionGraph()
      const id = `${tag}-qa2-x1-${who}`
      const seen = a.entity(id)
      await journalWrittenThenTyped(id, seen)
      const written = { ...seen, [a.typedField]: 'A replayed' }
      if (who === 'witness') witnessAnswers(kind, id, written)
      else serverAnswers.set(a.path(id), a.wrap(clone(written)))
      const bridge = await bootReplayPaused(kind, v1, id)
      a.putInOverlay(v1, id, { ...seen, [a.typedField]: 'B by a colleague' })
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField], 'void-run guard: the replay was written').toBe('G unsent'), { timeout: 5_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], next: doc?.[a.nextField] }, 'the document').toEqual({ typed: 'B by a colleague', next: 'G unsent' })
    }, 30_000)

    // X2: two dead tabs journaled the same entity, each a different field;
    // the overlay never held it, the read model holds a colleague's compacted
    // field. Adoption keeps the NEWER record (`newerThan`); the claim is
    // that the replayed field and the colleague's both reach the document.
    it('X2: two dead tabs journaled the same entity: the newer tab\'s field and the colleague\'s compacted field both reach the document', async () => {
      const v1 = versionGraph()
      const id = `${tag}-qa2-x2-two-tabs`
      const seen = a.entity(id)
      const { durabilityKvStore } = await import('./durabilityNamespace')
      const now = Date.now()
      const record = (field: string, value: string, at: number) => ({
        workspaceKey: KEY, revision: 1, recordedAt: at, kind, op: 'upsert', id,
        snapshot: { ...clone(seen), [field]: value }, baseline: clone(seen), typed: [field],
      })
      await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-a', [record(a.typedField, 'A by tab a', now - 1_000)])
      await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-b', [record(a.nextField, 'N by tab b', now)])
      await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-a', 'dead-b'])
      serverAnswers.set(a.path(id), a.wrap({ ...seen, description: 'by a colleague, compacted' }))
      await boot(v1)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('N by tab b'), { timeout: 8_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ next: doc?.[a.nextField], description: doc?.description }, 'the document').toEqual({ next: 'N by tab b', description: 'by a colleague, compacted' })
    }, 30_000)

    // X3: a colleague's deletion (a ModelMeta tombstone) lands while the
    // replay awaits the substrate read: the durable deletion wins, the replay
    // does not write the entity back.
    it('X3: a colleague deletes the entity during the substrate read: the replay does not write it back', async () => {
      const v1 = versionGraph()
      const id = `${tag}-qa2-x3-deleted`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      serverAnswers.set(a.path(id), a.wrap({ ...seen, description: 'by a colleague, compacted' }))
      let deleted = false
      readModelInstrumented({
        delay: (p) => (p === a.path(id) ? 300 : undefined),
        onAsked: (p) => {
          if (p !== a.path(id) || deleted) return
          deleted = true
          v1.meta.change((doc: any) => {
            if (kind === 'connection') doc.deletedConnectionIds.push(id)
            else doc.deletedObjectIds.push(id)
          })
        },
      })
      await boot(v1)
      await vi.waitFor(() => expect(deleted, 'void-run guard: the substrate was asked').toBe(true), { timeout: 8_000 })
      await settleWrites()
      await editAnotherOf(kind, v1, `${id}-other`)
      await settleWrites()
      expect(a.doc(v1, id), 'not written back into the overlay').toBeUndefined()
      const meta = read(v1.meta)
      expect(kind === 'connection' ? meta.deletedConnectionIds : meta.deletedObjectIds, 'the tombstone stands').toContain(id)
    }, 30_000)

    // X7 (a dirty seed of an id
    // this tab WROTE and the overlay no longer holds): this tab wrote a field,
    // a compaction removed the overlay entry, the user types another field,
    // the entity leaves the store and is seeded again from a read model that
    // has not projected the write yet. The written field must not go back.
    // Red before the fix: the seed rule, not the
    // replay (`rebaseDirtyOverRemote` takes the stale remote for the field
    // already written). Fixed by `SupersededValues`.
    it('written here, compacted out of the overlay, a second field typed, re-seeded from a read model behind the write: the written field is not reverted', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-qa2-x7-written-compacted`
      const v0 = a.entity(id)
      serverAnswers.set(a.path(id), a.wrap(clone(v0)))
      const bridge = await import('./bridge')
      await a.seed(await a.lookup(id))
      a.select(id)
      a.update(id, { [a.typedField]: 'A written' })
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField], 'void-run guard: the first write landed').toBe('A written'), { timeout: 5_000 })
      await settleWrites()
      // The compaction folds the entry into the base model; the read model
      // still answers the copy it projected before the write.
      if (kind === 'connection') v1.connectionHead.change((doc: any) => { delete doc.connections[id] })
      else v1.objectHead.change((doc: any) => { delete doc.objects[id] })
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        a.select(id)
        a.update(id, { [a.nextField]: 'G typed' })
        await settleWrites()
        a.drop(id)
        await settleWrites()
        await a.seed(await a.lookup(id))
        expect(a.shown(id)?.[a.typedField], 'the written field shown').toBe('A written')
      } finally {
        bridge.__pauseWritesAsByHopForTest(false)
      }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('G typed'), { timeout: 5_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], next: doc?.[a.nextField] }, 'the document').toEqual({ typed: 'A written', next: 'G typed' })
    }, 30_000)

    /** `typedField` written by this tab ('A written' over 'drawn'), then the
     * overlay entry removed the way a compaction does. */
    async function writtenThenCompacted(v1: Graph, id: string): Promise<Record<string, unknown>> {
      const v0 = a.entity(id)
      serverAnswers.set(a.path(id), a.wrap(clone(v0)))
      await a.seed(await a.lookup(id))
      a.select(id)
      a.update(id, { [a.typedField]: 'A written' })
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField], 'void-run guard: the first write landed').toBe('A written'), { timeout: 5_000 })
      await settleWrites()
      removeFromOverlay(v1, id)
      await settleWrites()
      expect(a.dirty(), 'void-run guard: nothing pending').toBe(0)
      return v0
    }
    const removeFromOverlay = (v1: Graph, id: string) => (kind === 'connection'
      ? v1.connectionHead.change((doc: any) => { delete doc.connections[id] })
      : v1.objectHead.change((doc: any) => { delete doc.objects[id] }))
    const reseedFrom = async (id: string, copy: Record<string, unknown>) => {
      a.drop(id)
      await settleWrites()
      serverAnswers.set(a.path(id), a.wrap(clone(copy)))
      await a.seed(await a.lookup(id))
    }
    const typeNextAndRead = async (v1: Graph, id: string) => {
      a.select(id)
      a.update(id, { [a.nextField]: 'G typed' })
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('G typed'), { timeout: 5_000 })
      await settleWrites()
      return a.doc(v1, id)
    }

    it('(nothing pending) written here, compacted out of the overlay, seeded from a read model behind the write, then another field typed: the written field is not reverted', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-rc17-clean`
      const v0 = await writtenThenCompacted(v1, id)
      await reseedFrom(id, v0)
      expect(a.shown(id)?.[a.typedField], 'the written field shown').toBe('A written')
      expect((await typeNextAndRead(v1, id))?.[a.typedField], 'the document').toBe('A written')
    }, 30_000)

    it('(hydrated by the selection) the bridge\'s own read of a selected entity, behind the write, does not revert the written field', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-rc17-hydrated`
      await writtenThenCompacted(v1, id)
      a.drop(id)
      await settleWrites()
      a.select(id)
      await vi.waitFor(() => expect(a.shown(id), 'void-run guard: hydrated').toBeDefined(), { timeout: 5_000 })
      expect(a.shown(id)?.[a.typedField], 'the written field shown').toBe('A written')
      expect((await typeNextAndRead(v1, id))?.[a.typedField], 'the document').toBe('A written')
    }, 30_000)

    it('written here, compacted, then a colleague\'s newer value in the read model: the colleague\'s value is taken, pending edit or not', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-rc17-newer`
      const v0 = await writtenThenCompacted(v1, id)
      await reseedFrom(id, { ...v0, [a.typedField]: 'B by a colleague' })
      expect(a.shown(id)?.[a.typedField]).toBe('B by a colleague')
      const bridge = await import('./bridge')
      bridge.__pauseWritesAsByHopForTest(true)
      try {
        a.select(id)
        a.update(id, { [a.nextField]: 'G typed' })
        // Behind the write again: B stays, the edit's base is the reference.
        await reseedFrom(id, v0)
        expect(a.shown(id)?.[a.typedField], 'an older copy after B').toBe('B by a colleague')
        await reseedFrom(id, { ...v0, [a.typedField]: 'C by a colleague' })
        expect(a.shown(id)?.[a.typedField], 'a newer copy after B').toBe('C by a colleague')
      } finally {
        bridge.__pauseWritesAsByHopForTest(false)
      }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('G typed'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.[a.typedField], 'the document').toBe('C by a colleague')
    }, 30_000)

    it('a colleague\'s value received through the overlay, compacted, then a read model behind it: the colleague\'s value stays', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-rc17-received`
      const v0 = a.entity(id)
      a.putInOverlay(v1, id, v0)
      await settleWrites()
      a.putInOverlay(v1, id, { ...v0, [a.typedField]: 'B by a colleague' })
      await settleWrites()
      removeFromOverlay(v1, id)
      await settleWrites()
      await reseedFrom(id, v0)
      expect(a.shown(id)?.[a.typedField], 'shown').toBe('B by a colleague')
      expect((await typeNextAndRead(v1, id))?.[a.typedField], 'the document').toBe('B by a colleague')
    }, 30_000)

    it('a read never makes a value « replaced »: B, then an older copy, then B again: B is shown', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-rc17-reads`
      const v0 = a.entity(id)
      for (const value of ['B by a colleague', v0[a.typedField], 'B by a colleague']) {
        await reseedFrom(id, { ...v0, [a.typedField]: value })
        expect(a.shown(id)?.[a.typedField]).toBe(value)
      }
    }, 30_000)

    it.each(['peer-disconnected', 'offline', 'peer'] as const)('after a « %s » event the tab may have missed a colleague setting the old value back: the server\'s copy is taken, as before', async (event) => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-rc17-${event}`
      const v0 = await writtenThenCompacted(v1, id)
      if (event === 'offline') window.dispatchEvent(new Event('offline'))
      else repo.networkSubsystem.emit(event, { peerId: 'server-rc17', peerMetadata: {} } as any)
      await reseedFrom(id, v0)
      expect(a.shown(id)?.[a.typedField]).toBe('drawn')
    }, 30_000)

    // Each compaction publishes a new write head. A colleague's change made in
    // it before this tab attaches arrives by the load of that head, not by a
    // change event.
    it.each([false, true])('written here, compacted, then a colleague sets the old value back in the NEXT write head, compacted too: the old value is taken (another field pending: %s)', async (pending) => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-rc17-head-${pending}`
      const v0 = await writtenThenCompacted(v1, id)
      const bridge = await import('./bridge')
      bridge.__pauseWritesAsByHopForTest(pending)
      try {
        if (pending) {
          a.select(id)
          a.update(id, { [a.nextField]: 'G typed' })
          await settleWrites()
          expect(a.dirty(), 'void-run guard: the next field is pending').toBe(1)
        }
        const isC = kind === 'connection'
        const next = repo.create<Record<string, unknown>>({ [isC ? 'connections' : 'objects']: { [id]: clone(v0) }, writeHeadVersion: 1 })
        const before = next.listenerCount('change')
        v1.meta.change((doc: any) => {
          doc[isC ? 'editsConnectionShardUrl' : 'editsObjectShardUrl'] = next.url
          doc[isC ? 'editsConnectionShardUrls' : 'editsObjectShardUrls'].push(next.url)
        })
        if (isC) v1.connectionHead = next
        else v1.objectHead = next
        await vi.waitFor(() => expect(next.listenerCount('change'), 'void-run guard: the tab attached to the new head').toBeGreaterThan(before), { timeout: 5_000 })
        await settleWrites()
        removeFromOverlay(v1, id)
        await settleWrites()
        await reseedFrom(id, v0)
        expect(a.shown(id)?.[a.typedField], 'shown').toBe('drawn')
      } finally {
        bridge.__pauseWritesAsByHopForTest(false)
      }
      if (pending) await editAnotherOf(kind, v1, `${id}-other`)
      expect((await typeNextAndRead(v1, id))?.[a.typedField], 'the document').toBe('drawn')
    }, 30_000)

    it('once the read model has shown the written value, the old value set back by a colleague is taken', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-rc17-caught-up`
      const v0 = await writtenThenCompacted(v1, id)
      await reseedFrom(id, { ...v0, [a.typedField]: 'A written' })
      await reseedFrom(id, v0)
      expect(a.shown(id)?.[a.typedField]).toBe('drawn')
    }, 30_000)

    it('a replayed edit seeded from a copy still at the value from before the write: the field stays this tab\'s, as before', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc17-replay-behind`
      const seen = a.entity(id)
      await journalWrittenThenTyped(id, seen)
      const bridge = await bootReplayPaused(kind, v1, id)
      try {
        await reseedFrom(id, seen)
        expect(a.shown(id)?.[a.typedField], 'shown').toBe('A replayed')
      } finally {
        bridge.__pauseWritesAsByHopForTest(false)
      }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('G unsent'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.[a.typedField], 'the document').toBe('A replayed')
    }, 30_000)

    // Closed: rule A compares, and hers goes to a row. The same change
    // arriving by a SEED: rc15Carry.test.ts.
    it.each([
      ['the witness', 'witness'],
      ['the substrate (the witness fails)', 'substrate'],
      ['the overlay, before the write', 'overlay'],
    ])('%s brings a colleague\'s later value of the field the dead tab had written: it reaches the document, with the field typed since', async (_who, who) => {
      const v1 = versionGraph()
      const id = `${tag}-rc17-v1-${who}`
      const seen = a.entity(id)
      await journalWrittenThenTyped(id, seen)
      const theirs = { ...seen, [a.typedField]: 'B by a colleague' }
      if (who === 'witness') witnessAnswers(kind, id, theirs)
      if (who === 'substrate') serverAnswers.set(a.path(id), a.wrap(clone(theirs)))
      const bridge = await bootReplayPaused(kind, v1, id)
      if (who === 'overlay') a.putInOverlay(v1, id, theirs)
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('G unsent'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.[a.typedField], 'the document').toBe('B by a colleague')
      if (who !== 'overlay') expect(await offered(id)).toEqual([[a.typedField, 'A replayed']])
    }, 30_000)

    it('a replayed field typed AGAIN in this session is this tab\'s, over a colleague\'s value', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc17-retyped`
      const seen = a.entity(id)
      await journalWrittenThenTyped(id, seen)
      const bridge = await bootReplayPaused(kind, v1, id)
      try {
        await a.seed(clone(seen))
        a.select(id)
        a.update(id, { [a.typedField]: 'A typed again' })
        a.putInOverlay(v1, id, { ...seen, [a.typedField]: 'B by a colleague' })
        await settleWrites()
      } finally {
        bridge.__pauseWritesAsByHopForTest(false)
      }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('G unsent'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.[a.typedField], 'the document').toBe('A typed again')
    }, 30_000)

    it('a field saved on this device only (offline, never confirmed by the server) and a colleague\'s value: theirs stays, hers is offered back, no edit is lost', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc17-unconfirmed`
      const seen = a.entity(id)
      await journalWrittenThenTyped(id, seen, { fieldMarks: {
        [a.typedField]: { revision: 1, written: true, carriers: [{ documentId: 'doc-dead-tab', heads: ['h1'] }] },
        [a.nextField]: { revision: 2 },
      } })
      witnessAnswers(kind, id, { ...seen, [a.typedField]: 'C by a colleague' })
      const bridge = await bootReplayPaused(kind, v1, id)
      await settleWrites()
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('G unsent'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.[a.typedField], 'the document').toBe('C by a colleague')
      expect(await offered(id)).toEqual([[a.typedField, 'A replayed']])
    }, 30_000)

    it('a read AHEAD of the overlay is not a replaced value: the overlay\'s older value arrives, then the read again: it is taken', async () => {
      const v1 = versionGraph()
      await boot(v1)
      const id = `${tag}-rc17-ahead`
      const v0 = a.entity(id)
      await reseedFrom(id, { ...v0, [a.typedField]: 'C by a colleague' })
      a.putInOverlay(v1, id, { ...v0, [a.typedField]: 'B by a colleague' })
      await settleWrites()
      removeFromOverlay(v1, id)
      await settleWrites()
      await reseedFrom(id, { ...v0, [a.typedField]: 'C by a colleague' })
      expect(a.shown(id)?.[a.typedField], 'shown').toBe('C by a colleague')
      expect((await typeNextAndRead(v1, id))?.[a.typedField], 'the document').toBe('C by a colleague')
    }, 30_000)

    // Required on V1 (22/12/2026): the tab writes « a »,
    // « ab », « abc », types another field and dies. A copy still at « ab » is
    // behind; taken for a colleague's, the user goes back to « ab ». `copy`
    // is what each source answers.
    // The record the dying tab holds is put on disk as a dead tab's.
    async function threeWritesThenDies(v1: Graph, id: string, cut: boolean): Promise<Record<string, unknown>> {
      const v0 = a.entity(id)
      serverAnswers.set(a.path(id), a.wrap(clone(v0)))
      await a.seed(await a.lookup(id))
      a.select(id)
      for (const value of ['a', 'ab', 'abc']) {
        a.update(id, { [a.typedField]: value })
        await vi.waitFor(() => expect(a.doc(v1, id)?.[a.typedField], 'void-run guard: written').toBe(value), { timeout: 5_000 })
        await settleWrites()
      }
      // The server confirmed the three (`releaseSent`), then the compaction.
      expect(pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true), 'void-run guard: confirmed').toBeGreaterThanOrEqual(1)
      if (cut) window.dispatchEvent(new Event('offline'))
      const record = await dieWithNextTyped(v1, id)
      expect(record?.snapshot?.[a.typedField], 'void-run guard').toBe('abc')
      return v0
    }

    /** The entity is compacted out of the overlay, `patch` is typed and not
     * written, the tab dies; its record is on disk as a dead tab's. */
    async function dieWithNextTyped(graph: Graph, id: string, patch: Record<string, unknown> = { [a.nextField]: 'G unsent' }) {
      removeFromOverlay(graph, id)
      await settleWrites()
      const bridge = await import('./bridge')
      bridge.__pauseWritesAsByHopForTest(true)
      a.select(id)
      a.update(id, patch)
      await settleWrites()
      const record = a.journaled(id)
      const onDisk = pendingEntityIntents.serialize(KEY).filter((entry) => entry.id === id)
      expect([record?.fieldMarks?.[a.typedField], a.doc(graph, id)], 'void-run guard: the name is confirmed, the next field is not written').toEqual([undefined, undefined])
      bridge.stopBridge()
      await settleWrites()
      resetStores()
      pendingEntityIntents.__forgetInMemoryForTest(KEY)
      __setWorkspaceKvBaseForTest(createMemoryKvStore())
      const { durabilityKvStore } = await import('./durabilityNamespace')
      await durabilityKvStore().set('pending-entity-intents:v5:tab:dead-tab', clone(onDisk))
      await durabilityKvStore().set('pending-entity-intents:v5:tabs', ['dead-tab'])
      return record
    }
    it.each([
      ['the witness', 'witness', false],
      ['the substrate', 'substrate', false],
      ['the witness (the connection was lost before the last keystroke)', 'witness', true],
      ['the seed, from the server', 'seed', false],
      ['the seed, from the local index', 'index', false],
    ] as const)('the dead tab wrote « a », « ab », « abc »; %s answers a copy still at « ab »: « abc » stays', async (_who, who, cut) => {
      const before = versionGraph()
      await boot(before)
      const id = `${tag}-rc17-steps-${who}-${cut}`
      const v0 = await threeWritesThenDies(before, id, cut)
      // The next page boots on the compacted version: fresh overlay documents.
      const v1 = versionGraph()
      const late = { ...v0, [a.typedField]: 'ab' }
      serverAnswers.delete(a.path(id))
      if (who === 'witness') witnessAnswers(kind, id, late)
      if (who === 'substrate') serverAnswers.set(a.path(id), a.wrap(clone(late)))
      const bridge = await bootReplayPaused(kind, v1, id)
      try {
        if (who === 'seed') serverAnswers.set(a.path(id), a.wrap(clone(late)))
        if (who === 'index') await putInIndex(id, late)
        if (who === 'seed' || who === 'index') {
          const found = await a.lookup(id)
          expect(found?.[a.typedField], 'void-run guard: the seed read the late copy').toBe('ab')
          await a.seed(found)
        }
      } finally {
        bridge.__pauseWritesAsByHopForTest(false)
      }
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('G unsent'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.[a.typedField], 'the document').toBe('abc')
    }, 40_000)

    async function putInIndex(id: string, value: Record<string, unknown>): Promise<void> {
      const { workspaceKvStore } = await import('../modelQuery/kvStore')
      await workspaceKvStore().set(`${kind === 'connection' ? 'c' : 'o'}:${id}`, clone(value))
    }

    it('a value this browser never knew, answered by the local index, replaces the written field, which stays owed to its author', async () => {
      const v1 = versionGraph()
      const id = `${tag}-rc17-unknown-index`
      const seen = a.entity(id)
      await journalWrittenThenTyped(id, seen)
      await bootReplayPaused(kind, v1, id)
      await putInIndex(id, { ...seen, [a.typedField]: 'never known here' })
      const found = await a.lookup(id)
      expect(found?.[a.typedField], 'void-run guard: the copy was read').toBe('never known here')
      await a.seed(found)
      // Someone else's text stays (rule A); hers, never confirmed, is offered by the next replay.
      expect(a.shown(id)?.[a.typedField]).toBe('never known here')
      expect(pendingEntityIntents.folded(KEY).find((r) => r.id === id)).toMatchObject({ typed: expect.arrayContaining([a.typedField]), snapshot: { [a.typedField]: 'A replayed' } })
    }, 40_000)

    // « Never seen here » does not prove a colleague's change: a V1 rule that
    // gave the written field up on it lost the user's own text.
    // The copy's text stays, and hers is offered back. A v4 record does
    // not know « ab » was hers; a v5 one does (« the dead tab wrote », above).
    it.each([
      ['« ab », a value of this tab\'s own', 'ab'],
      ['a value written elsewhere, never seen here', 'written elsewhere'],
    ])('a replayed field already written, a late copy at %s: hers is offered back, the other field is written', async (_what, late) => {
      const v1 = versionGraph()
      const id = `${tag}-rc17-late-${late.length}`
      const seen = a.entity(id)
      await journalWrittenThenTyped(id, seen)
      witnessAnswers(kind, id, { ...seen, [a.typedField]: late })
      const bridge = await bootReplayPaused(kind, v1, id)
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('G unsent'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.[a.typedField]).toBe(late)
      expect(await offered(id)).toEqual([[a.typedField, 'A replayed']])
    }, 30_000)

    // Two of a colleague's values in one edit.
    it('a colleague\'s C1 then C2 arrive during one edit, the tab types again and dies: a copy still at C1 does not replace C2', async () => {
      const before = versionGraph()
      await boot(before)
      const id = `${tag}-rc17-two-arrivals`
      const v0 = a.entity(id)
      serverAnswers.set(a.path(id), a.wrap(clone(v0)))
      await a.seed(await a.lookup(id))
      const bridge = await import('./bridge')
      bridge.__pauseWritesAsByHopForTest(true)
      a.select(id)
      a.update(id, { description: 'mine' })
      for (const theirs of ['C1', 'C2']) {
        a.putInOverlay(before, id, { ...v0, [a.typedField]: theirs })
        await settleWrites()
      }
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, before, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(before, id)?.description, 'void-run guard: written').toBe('mine'), { timeout: 5_000 })
      await settleWrites()
      expect(pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true), 'void-run guard: confirmed').toBeGreaterThanOrEqual(1)
      await dieWithNextTyped(before, id)
      witnessAnswers(kind, id, { ...v0, description: 'mine', [a.typedField]: 'C1' })
      const v1 = versionGraph()
      const next = await bootReplayPaused(kind, v1, id)
      next.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, v1, `${id}-other2`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('G unsent'), { timeout: 5_000 })
      expect(a.doc(v1, id)?.[a.typedField]).toBe('C2')
    }, 40_000)

    // The record goes once its replay is
    // written; what the first tab knew must outlive it.
    it('« a », « ab », « abc », a crash, the replay written and confirmed, another field typed, a second crash: a copy still at « ab » does not replace « abc »', async () => {
      const first = versionGraph()
      await boot(first)
      const id = `${tag}-rc17-two-crashes`
      const v0 = await threeWritesThenDies(first, id, false)
      serverAnswers.delete(a.path(id))
      const second = versionGraph()
      const bridge = await bootReplayPaused(kind, second, id)
      // Opened before the write, from a copy behind: the edit base is « drawn ».
      serverAnswers.set(a.path(id), a.wrap(clone(v0)))
      await a.seed(await a.lookup(id))
      a.select(id)
      bridge.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, second, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(second, id)?.[a.nextField], 'void-run guard: the replay is written').toBe('G unsent'), { timeout: 5_000 })
      await settleWrites()
      expect(pendingEntityIntents.releaseSent(KEY, 'default/V1', () => true), 'void-run guard: confirmed').toBeGreaterThanOrEqual(1)
      const record = await dieWithNextTyped(second, id, { description: 'typed in the second life' })
      expect(record?.snapshot?.[a.typedField], 'void-run guard').toBe('abc')
      witnessAnswers(kind, id, { ...v0, [a.typedField]: 'ab', [a.nextField]: 'G unsent' })
      const third = versionGraph()
      const last = await bootReplayPaused(kind, third, id)
      last.__pauseWritesAsByHopForTest(false)
      await editAnotherOf(kind, third, `${id}-other2`)
      await vi.waitFor(() => expect(a.doc(third, id)?.description).toBe('typed in the second life'), { timeout: 5_000 })
      expect(a.doc(third, id)?.[a.typedField]).toBe('abc')
    }, 60_000)

    // X6: the page seeds the entity WHILE the replay awaits its substrate read
    // (the replay has not injected it yet: the seed takes the server's copy),
    // then the user types another field. The replayed field, the field typed
    // now and the colleague's compacted field must all reach the document.
    it('X6: seeded while the replay awaits the substrate, then a keystroke: the replayed field, the typed field and the colleague\'s compacted field all reach the document', async () => {
      const v1 = versionGraph()
      const id = `${tag}-qa2-x6-seed-during-substrate`
      const seen = a.entity(id)
      await journalDeadTab(kind, id, { ...seen, [a.typedField]: 'A replayed' }, seen)
      serverAnswers.set(a.path(id), a.wrap({ ...seen, description: 'by a colleague, compacted' }))
      const asked: string[] = []
      readModelInstrumented({
        seen: asked,
        // The first read of the entity is the replay's substrate: slow. The
        // page's own lookup afterwards answers at once.
        delay: (p) => (p === a.path(id) && asked.filter((x) => x === p).length === 1 ? 1_500 : undefined),
      })
      await boot(v1)
      await vi.waitFor(() => expect(asked, 'void-run guard: the substrate is being read').toContain(a.path(id)), { timeout: 5_000 })
      expect(a.dirty(), 'void-run guard: not injected yet').toBe(0)
      await a.seed(await a.lookup(id))
      a.select(id)
      a.update(id, { [a.nextField]: 'typed after' })
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      await settleWrites()
      await editAnotherOf(kind, v1, `${id}-other`)
      await vi.waitFor(() => expect(a.doc(v1, id)?.[a.nextField]).toBe('typed after'), { timeout: 5_000 })
      await settleWrites()
      const doc = a.doc(v1, id)
      expect({ typed: doc?.[a.typedField], next: doc?.[a.nextField], description: doc?.description }, 'the document')
        .toEqual({ typed: 'A replayed', next: 'typed after', description: 'by a colleague, compacted' })
    }, 30_000)
  })

  // X4: more than one injection chunk (250 upserts): the substrate merges the
  // first 50 (the cap), and an entity of the SECOND chunk still gets its edit
  // base: a colleague's field written into the overlay before the write
  // survives, beside the replayed field.
  it('260 replayed connections (two injection chunks): every replayed field is written, the substrate merged within the cap, and a second-chunk entity keeps a colleague\'s field', async () => {
    const v1 = versionGraph()
    pendingEntityIntents.__forgetInMemoryForTest(KEY)
    const { durabilityKvStore } = await import('./durabilityNamespace')
    const ids = Array.from({ length: 260 }, (_, i) => `k-qa2-x4-${i}`)
    const entity = (id: string, over: Record<string, unknown> = {}) => ({ id, fromId: 'o-x', toId: 'o-y', label: 'drawn', description: 'd', ...over })
    await durabilityKvStore().set('pending-entity-intents:v4:tab:dead-tab', ids.map((id, i) => ({
      workspaceKey: KEY, revision: i + 1, recordedAt: Date.now(), kind: 'connection', op: 'upsert', id,
      snapshot: entity(id, { label: 'A replayed' }),
      baseline: entity(id),
      typed: ['label'],
    })))
    await durabilityKvStore().set('pending-entity-intents:v4:tabs', ['dead-tab'])
    for (const id of ids) serverAnswers.set(`/api/model/connection/${id}`, { connection: entity(id, { description: 'compacted' }) })
    const asked: string[] = []
    readModelInstrumented({ seen: asked })
    const bridge = await import('./bridge')
    await boot(v1)
    bridge.__pauseWritesAsByHopForTest(true)
    const dirty = () => (window as any).__bridgeDebug?.().dirtyConn
    await vi.waitFor(() => expect(dirty(), 'void-run guard: all replayed, pending').toBe(260), { timeout: 10_000 })
    await settleWrites()
    const late = ids[255]
    v1.connectionHead.change((doc: any) => { doc.connections[late] = entity(late, { technology: 'by a colleague' }) })
    await settleWrites()
    bridge.__pauseWritesAsByHopForTest(false)
    const a = adapter('connection')
    await editAnotherOf('connection', v1, 'k-qa2-x4other')
    await vi.waitFor(() => expect(ids.filter((id) => read(v1.connectionHead).connections[id]?.label === 'A replayed').length).toBe(260), { timeout: 10_000 })
    await settleWrites()
    const docs = read(v1.connectionHead).connections
    const substrateReads = asked.filter((p) => ids.some((id) => p === `/api/model/connection/${id}`))
    expect(substrateReads.length, 'substrate reads capped').toBe(50)
    const merged = ids.filter((id) => docs[id]?.description === 'compacted')
    expect(merged.length, 'the substrate copies merged').toBe(50)
    expect({ label: docs[late]?.label, technology: docs[late]?.technology }, 'the second-chunk entity').toEqual({ label: 'A replayed', technology: 'by a colleague' })
    void a
  }, 60_000)

})
