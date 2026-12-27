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
 * Under boot-from-server, an undo that comes after the page has read the
 * server again. Cutting a shape takes it off the diagram and leaves it in the
 * model; the next render no longer lists it, so the shape left the store and
 * `planApply` read that as "a colleague deleted it": the step was dropped
 * without a word.
 *
 * The real bridge and the real history. Only the server's render is replaced:
 * it is computed from the documents, so it lists what the diagram's document
 * lists, as the read model does once it has caught up.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { pendingEntityIntents } from './entityIntents'
import { diagramMemberIntents } from './diagramMemberIntents'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import type { DiagramDoc, ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  rememberResolvedWorkspace,
} from './workspaceBinding'
import { createMemoryKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { undoHistory } from '../history/undoHistory'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'

vi.mock('../api/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/http')>(),
  apiFetch: vi.fn(async () => { throw new TypeError('Failed to fetch') }),
  workspaceApiFetch: vi.fn(async () => { throw new TypeError('Failed to fetch') }),
}))
const reads = vi.hoisted(() => ({
  fetchDiagramListPage: vi.fn(),
  fetchDiagramMeta: vi.fn(),
  fetchDiagramRender: vi.fn(),
  fetchDurabilityWitness: vi.fn(),
}))
vi.mock('../modelQuery/server', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/server')>(),
  fetchDurabilityWitness: reads.fetchDurabilityWitness,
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
const D = 'dg-late'
const ELSEWHERE = 'dg-elsewhere'
const at = (x: number) => ({ position: { x, y: 40 }, size: { width: 200, height: 100 } })
const object = (id: string, x: number) => ({
  id, type: 'system', name: `Name of ${id}`, description: '', ...at(x), tagAssignments: {}, tagOrder: [],
})
const AB = { id: 'k-ab', fromId: 'o-a', toId: 'o-b', label: 'a to b' }
const BC = { id: 'k-bc', fromId: 'o-b', toId: 'o-c', label: 'b to c' }
const GA = { id: 'k-ga', fromId: 'g-1', fromType: 'group', toId: 'o-a', label: 'group to a' }

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const read = (handle: { doc(): unknown }) => handle.doc() as any
const store = () => useModelStore.getState()

/** D draws a, b, c, the group and their three lines; e is in the model only. */
function workspace({ summary = false } = {}) {
  const objectBase = repo.create<any>({
    objects: { 'o-a': object('o-a', 0), 'o-b': object('o-b', 300), 'o-c': object('o-c', 600), 'o-e': object('o-e', 900) },
  })
  const connectionBase = repo.create<any>({ connections: { [AB.id]: { ...AB }, [BC.id]: { ...BC }, [GA.id]: { ...GA } } })
  const objectHead = repo.create<any>({ objects: {}, writeHeadVersion: 1 })
  const connectionHead = repo.create<any>({ connections: {}, writeHeadVersion: 1 })
  const meta = repo.create<ModelMeta>({
    objectShardUrls: [objectBase.url], connectionShardUrls: [connectionBase.url],
    editsOverlayWriteHeadVersion: OVERLAY_WRITE_HEAD_VERSION,
    editsObjectShardUrl: objectHead.url, editsConnectionShardUrl: connectionHead.url,
    editsObjectShardUrls: [objectHead.url], editsConnectionShardUrls: [connectionHead.url],
    groups: { 'g-1': { id: 'g-1', name: 'Group', objectIds: [], ...at(1200) } },
    domains: {}, tagSnapshots: {}, decisionRecords: {}, deletedObjectIds: [], deletedConnectionIds: [],
  } as unknown as ModelMeta)
  const drawn = () => ({
    objectIds: ['o-a', 'o-b', 'o-c'], connectionIds: [AB.id, BC.id, GA.id], groupIds: ['g-1'],
    layouts: { 'o-a': at(0), 'o-b': at(300), 'o-c': at(600), 'g-1': at(1200) },
    lowerRouting: { [AB.id]: { shape: 'straight', waypoints: [{ x: 250, y: 10 }] } },
  })
  const elsewhere = () => ({ objectIds: ['o-a'], connectionIds: [], groupIds: [], layouts: { 'o-a': at(0) } })
  const doc = repo.create<DiagramDoc>({ id: D, name: 'Late', type: 'context', ...drawn(), comments: {}, flows: {} } as unknown as DiagramDoc)
  const other = repo.create<DiagramDoc>({ id: ELSEWHERE, name: 'Elsewhere', type: 'context', ...elsewhere(), comments: {}, flows: {} } as unknown as DiagramDoc)
  const shard = repo.create<RegistryShard>({ diagrams: {
    [D]: { id: D, name: 'Late', type: 'context', docUrl: doc.url, ...drawn() },
    [ELSEWHERE]: { id: ELSEWHERE, name: 'Elsewhere', type: 'context', docUrl: other.url, ...elsewhere() },
  } } as unknown as RegistryShard)
  const writeHead = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const root = repo.create<RootDoc>({
    modelUrl: '', modelMetaUrl: meta.url, shardUrls: [shard.url],
    ...(summary ? { registryWriteUrl: writeHead.url, registrySummaryOnly: true } : {}),
  } as unknown as RootDoc)
  return { root, meta, shard, objectBase, connectionBase, objectHead, connectionHead, doc, other, summary }
}
type Workspace = ReturnType<typeof workspace>

/** What the read model answers for a diagram: what its document lists, minus
 * what the model deleted. */
function render(w: Workspace, id: string) {
  const diagram = read(id === D ? w.doc : w.other)
  const pick = (base: any, head: any, family: string, ids: string[], deleted: string[]) =>
    [...ids].map(String).filter((x) => ![...deleted].map(String).includes(x))
      .map((x) => read(head)[family][x] ?? read(base)[family][x]).filter(Boolean).map(copy)
  return {
    projectionGeneration: 1,
    objects: pick(w.objectBase, w.objectHead, 'objects', diagram.objectIds, read(w.meta).deletedObjectIds),
    connections: pick(w.connectionBase, w.connectionHead, 'connections', diagram.connectionIds, read(w.meta).deletedConnectionIds),
    groups: Object.values(copy(read(w.meta).groups)),
  }
}

/** What the server answers about named entities, whatever diagram lists them. */
function witness(w: Workspace, objectIds: readonly string[], connectionIds: readonly string[], absenceProvable = true) {
  const pick = (base: any, head: any, family: string, ids: readonly string[], deleted: string[]) =>
    new Map(ids.filter((x) => ![...deleted].map(String).includes(x))
      .map((x) => [x, read(head)[family][x] ?? read(base)[family][x]] as const).filter(([, value]) => value).map(([x, value]) => [x, copy(value)]))
  return {
    absenceProvable, landedBatchIds: new Set(), incident: new Map(),
    objects: pick(w.objectBase, w.objectHead, 'objects', objectIds, read(w.meta).deletedObjectIds),
    connections: pick(w.connectionBase, w.connectionHead, 'connections', connectionIds, read(w.meta).deletedConnectionIds),
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function settleWrites(): Promise<void> {
  for (const ms of [300, 0, 0, 100, 0, 0]) await pause(ms)
}
/** The write is done and the page reads the server again, what the invalidation
 * does once the user has been idle for 2.5 s. */
async function rereads(): Promise<void> {
  await settleWrites()
  await (window as any).__projectActive()
  await settleWrites()
}

async function open(w: Workspace): Promise<void> {
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId: 'V1' }, { from: 'root-fetch', rootUrl: w.root.url })
    return w.root as any
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(w.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue((w.summary ? [] : [w.shard]) as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
  reads.fetchDiagramRender.mockImplementation(async (id: string) => render(w, id))
  reads.fetchDurabilityWitness.mockImplementation(async (_journal: unknown, objects: string[], connections: string[]) => witness(w, objects, connections))
  if (w.summary) {
    const metas = () => copy(read(w.shard).diagrams)
    reads.fetchDiagramListPage.mockImplementation(async () => ({ items: Object.values(metas()), nextCursor: null, total: 2 }))
    reads.fetchDiagramMeta.mockImplementation(async (id: string) => {
      const { docUrl: _docUrl, ...diagram } = metas()[id]
      return { meta: metas()[id], diagram, comments: [], flows: [] }
    })
  }
  const { startBridge, isBootFromServerActive } = await import('./bridge')
  await startBridge(REF)
  expect(isBootFromServerActive(), 'void-run guard: boot-from-server').toBe(true)
  await goTo(w, D)
  useUIStore.setState({ currentView: 'diagram', currentFlowId: null } as any)
  expect(store().objects.map((o) => o.id).sort(), 'void-run guard: the window is D').toEqual(['o-a', 'o-b', 'o-c'])
}

async function goTo(w: Workspace, id: string): Promise<void> {
  const { getActiveDiagramHandle } = await import('./bridge')
  store().setCurrentDiagram(id)
  await vi.waitFor(() => expect(getActiveDiagramHandle()?.documentId).toBe((id === D ? w.doc : w.other).documentId), { timeout: 5_000 })
  await rereads()
}

const listed = (w: Workspace) => ({
  objects: [...read(w.doc).objectIds].map(String).sort(),
  connections: [...read(w.doc).connectionIds].map(String).sort(),
  groups: [...read(w.doc).groupIds].map(String).sort(),
})
const shown = () => {
  const s = store()
  const diagram = s.diagrams.find((d) => d.id === D)!
  return {
    objects: diagram.objectIds.filter((id) => s.objects.some((o) => o.id === id)).sort(),
    connections: diagram.connectionIds.filter((id) => s.connections.some((c) => c.id === id && c.kind !== 'lower')).sort(),
    groups: diagram.groupIds.filter((id) => s.groups.some((g) => g.id === id)).sort(),
  }
}
const ALL = { objects: ['o-a', 'o-b', 'o-c'], connections: [AB.id, BC.id, GA.id], groups: ['g-1'] }
const inStore = (id: string) => store().objects.some((o) => o.id === id) || store().connections.some((c) => c.id === id)

/** On the canvas, in the document, and still there once the server is read again. */
async function expectDiagram(w: Workspace, expected: typeof ALL, when: string): Promise<void> {
  expect(shown(), `${when}, on the canvas`).toEqual(expected)
  await rereads()
  expect(listed(w), `${when}, in the document`).toEqual(expected)
  expect(shown(), `${when}, after another read of the server`).toEqual(expected)
}

describe('an undo after the page has read the server again (boot-from-server)', () => {
  let said: Array<[number, string]> = []
  let unlisten = () => {}

  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    setActiveWorkspaceRef(REF)
    for (const journal of [pendingEntityIntents, diagramMemberIntents]) journal.__forgetInMemoryForTest(workspaceRefKey(REF))
    undoHistory.clear()
    said = []
    unlisten = undoHistory.onNotApplied((skipped, direction) => { said.push([skipped, direction]) })
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    reads.fetchDiagramMeta.mockResolvedValue(undefined)
    useModelStore.setState({
      objects: [], connections: [], groups: [], domains: [], tags: [], diagrams: [], comments: [], flows: [], decisionRecords: [],
      currentDiagramId: null, selectedItems: [], workspaceReadOnly: false,
      pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [], pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [], deletedDiagramIds: [],
    })
    useAutomergeStatus.setState({
      status: 'connecting', ready: false, visualReady: false, editReady: false,
      projectedWorkspace: null, error: null, bootFallbackActive: false, workspaceRepointNotice: null,
    })
    for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    repoModule.activeDocumentShare.beginSession('rc46: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    localStorage.clear()
    undoHistory.clear()
    unlisten()
    vi.restoreAllMocks()
  })

  for (const summary of [false, true]) {
    it(`a shape cut with its lines comes back, ${summary ? 'summary' : 'ordinary'}; redone and undone again too`, async () => {
      const w = workspace({ summary })
      await open(w)
      store().removeObjectsFromDiagram(['o-b'])
      await rereads()
      const without = { ...ALL, objects: ['o-a', 'o-c'], connections: [GA.id] }
      expect(listed(w), 'void-run guard: the cut reached the document').toEqual(without)

      expect(undoHistory.undo()).toBe(true)
      await expectDiagram(w, ALL, 'undone')
      expect(read(w.doc).layouts['o-b'].position, 'at its place').toEqual(at(300).position)
      expect(copy(read(w.doc).lowerRouting[AB.id].waypoints), 'with its route').toEqual([{ x: 250, y: 10 }])

      expect(undoHistory.redo()).toBe(true)
      await expectDiagram(w, without, 'redone')
      expect(undoHistory.undo()).toBe(true)
      await expectDiagram(w, ALL, 'undone again')
      expect(said, 'nothing was refused').toEqual([])
    }, 40_000)
  }

  it('several shapes, a group, then a line alone: each step comes back in turn', async () => {
    const w = workspace()
    await open(w)
    store().removeConnectionFromDiagram(AB.id)
    await rereads()
    undoHistory.seal()
    store().removeGroupsFromDiagram(['g-1'])
    await rereads()
    undoHistory.seal()
    store().removeObjectsFromDiagram(['o-b', 'o-c'])
    await rereads()
    expect(listed(w), 'void-run guard').toEqual({ objects: ['o-a'], connections: [], groups: [] })

    undoHistory.undo()
    await expectDiagram(w, { objects: ALL.objects, connections: [BC.id], groups: [] }, 'the shapes')
    undoHistory.undo()
    await expectDiagram(w, { objects: ALL.objects, connections: [BC.id, GA.id], groups: ['g-1'] }, 'the group and its line')
    undoHistory.undo()
    await expectDiagram(w, ALL, 'the line alone')
  }, 40_000)

  it('an element put on the diagram: undone, then redone late', async () => {
    const w = workspace()
    await open(w)
    const { seedObjectForEdit } = await import('./bridge')
    seedObjectForEdit(object('o-e', 900) as any)
    store().addObjectToDiagram('o-e')
    await rereads()
    undoHistory.undo()
    await rereads()
    expect(listed(w).objects, 'void-run guard').toEqual(ALL.objects)
    expect(undoHistory.redo()).toBe(true)
    await expectDiagram(w, { ...ALL, objects: [...ALL.objects, 'o-e'] }, 'redone')
  }, 40_000)

  it('another diagram was opened in between', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    await goTo(w, ELSEWHERE)
    await goTo(w, D)
    expect(undoHistory.undo()).toBe(true)
    await expectDiagram(w, ALL, 'undone')
  }, 40_000)

  it('the server stops answering after the read: the undo still works', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    reads.fetchDurabilityWitness.mockRejectedValue(new TypeError('Failed to fetch'))
    await rereads()
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(undoHistory.undo()).toBe(true)
    await settleWrites()
    expect(shown()).toEqual(ALL)
    expect(listed(w)).toEqual(ALL)
  }, 40_000)

  it('a colleague changed the shape and the diagram meanwhile: both changes stay', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.objectHead.change((doc: any) => { doc.objects['o-b'] = { ...object('o-b', 300), name: 'Renamed by a colleague' } })
    w.doc.change((doc: any) => { doc.objectIds.push('o-e'); doc.layouts['o-e'] = at(900) })
    await rereads()
    expect(undoHistory.undo()).toBe(true)
    // The next edit comes before the page has read the server again, and gives
    // up the redo step that named the shape.
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-b' }] } as any)
    store().updateObject('o-b', { description: 'typed after the undo' } as any)
    useModelStore.setState({ selectedItems: [] } as any)
    await expectDiagram(w, { ...ALL, objects: [...ALL.objects, 'o-e'] }, 'undone')
    expect(copy(read(w.objectHead).objects['o-b'])).toMatchObject({ name: 'Renamed by a colleague', description: 'typed after the undo' })
  }, 40_000)

  // The server folds the overlay into the base every night: a colleague's change made and folded
  // while this tab slept reaches it through no document it reads, only through the server.
  it('a colleague changed the shape and a line, folded into the base since: neither is written over', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.objectBase.change((doc: any) => { doc.objects['o-b'].name = 'Renamed by a colleague' })
    w.connectionBase.change((doc: any) => { doc.connections[AB.id].label = 'relabelled by a colleague' })
    await rereads()
    expect(store().objects.find((o) => o.id === 'o-b')?.name, 'the page shows it').toBe('Renamed by a colleague')
    expect(undoHistory.undo()).toBe(true)
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-b' }] } as any)
    store().updateObject('o-b', { description: 'typed after the undo' } as any)
    store().updateConnection(AB.id, { technology: 'typed too' } as any)
    useModelStore.setState({ selectedItems: [] } as any)
    await expectDiagram(w, ALL, 'undone')
    expect(copy(read(w.objectHead).objects['o-b'])).toMatchObject({ name: 'Renamed by a colleague', description: 'typed after the undo' })
    expect(copy(read(w.connectionHead).connections[AB.id])).toMatchObject({ label: 'relabelled by a colleague', technology: 'typed too' })
  }, 40_000)

  for (const proved of [true, false]) {
    it(`a colleague deleted the shape, folded since, and the server ${proved ? 'proves it: refused and said' : 'cannot prove it: kept'}`, async () => {
      const w = workspace()
      await open(w)
      store().removeObjectsFromDiagram(['o-b'])
      await rereads()
      w.objectBase.change((doc: any) => { delete doc.objects['o-b'] })
      w.connectionBase.change((doc: any) => { delete doc.connections[AB.id]; delete doc.connections[BC.id] })
      reads.fetchDurabilityWitness.mockImplementation(async (_journal: unknown, objects: string[], connections: string[]) => witness(w, objects, connections, proved))
      await rereads()
      expect(inStore('o-b')).toBe(!proved)
      if (!proved) return
      undoHistory.undo()
      await settleWrites()
      expect(listed(w)).toEqual({ ...ALL, objects: ['o-a', 'o-c'], connections: [GA.id] })
      expect(said).toEqual([[3, 'undo']])
    }, 40_000)
  }

  it('a shape made here, taken off by a colleague: undoing its creation does not delete it', async () => {
    const w = workspace()
    await open(w)
    const made = store().addObject({ type: 'system', name: 'Made here', description: '', ...at(1500) } as any)
    await rereads()
    w.doc.change((doc: any) => { doc.objectIds.splice([...doc.objectIds].map(String).indexOf(made), 1) })
    await rereads()
    undoHistory.undo()
    await rereads()
    expect([...read(w.meta).deletedObjectIds]).toEqual([])
    expect(said.length).toBe(1)
  }, 40_000)

  it('a line drawn here, taken off by a colleague: undoing its creation does not delete it', async () => {
    const w = workspace()
    await open(w)
    const line = store().addConnection({ fromId: 'o-a', toId: 'o-c', label: 'drawn here' } as any)
    await rereads()
    w.doc.change((doc: any) => { doc.connectionIds.splice([...doc.connectionIds].map(String).indexOf(line), 1) })
    await rereads()
    undoHistory.undo()
    await rereads()
    expect([...read(w.meta).deletedConnectionIds]).toEqual([])
    expect(said.length).toBe(1)
  }, 40_000)

  it('a colleague deleted, folded since, a shape the diagram still lists: the page lets go of it', async () => {
    const w = workspace()
    await open(w)
    const { seedObjectForEdit } = await import('./bridge')
    seedObjectForEdit(object('o-e', 900) as any)
    store().addObjectToDiagram('o-e')
    await rereads()
    expect(inStore('o-e'), 'void-run guard').toBe(true)
    w.objectBase.change((doc: any) => { delete doc.objects['o-e'] })
    await rereads()
    await rereads()
    expect(listed(w).objects, 'void-run guard: still listed').toContain('o-e')
    expect(inStore('o-e')).toBe(false)
  }, 40_000)

  it('edited here first, then changed by a colleague and folded under a new write head: theirs stays', async () => {
    const w = workspace()
    await open(w)
    store().updateObject('o-b', { description: 'mine, before the cut' } as any)
    await rereads()
    expect(read(w.objectHead).objects['o-b']?.description, 'void-run guard: written').toBe('mine, before the cut')
    undoHistory.seal()
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const head = repo.create<any>({ objects: {}, writeHeadVersion: 1 })
    w.objectBase.change((doc: any) => { doc.objects['o-b'].description = 'mine, before the cut'; doc.objects['o-b'].name = 'Renamed by a colleague' })
    w.meta.change((doc: any) => { doc.editsObjectShardUrl = head.url; doc.editsObjectShardUrls = [head.url] })
    w.objectHead = head
    await rereads()
    await rereads()
    expect(store().objects.find((o) => o.id === 'o-b')?.name).toBe('Renamed by a colleague')
    undoHistory.undo()
    store().updateObject('o-b', { technology: 'typed after the undo' } as any)
    await expectDiagram(w, ALL, 'undone')
    expect(copy(read(head).objects['o-b'])).toMatchObject({ name: 'Renamed by a colleague', technology: 'typed after the undo' })
  }, 40_000)

  it('the server never answers about what is kept: opening a diagram does not wait for it', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    reads.fetchDurabilityWitness.mockImplementation(() => new Promise(() => {}))
    const asked = Date.now()
    store().setCurrentDiagram(ELSEWHERE)
    await vi.waitFor(() => expect(store().objects.some((o) => o.id === 'o-c'), 'the window moved').toBe(false), { timeout: 8_000 })
    await vi.waitFor(() => expect(useAutomergeStatus.getState().editReady).toBe(true), { timeout: 8_000 })
    expect(Date.now() - asked).toBeLessThan(2_000)
    expect(inStore('o-b'), 'kept meanwhile').toBe(true)
  }, 40_000)

  it('the undo alone writes no entity: only the diagram is touched', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    expect(undoHistory.undo()).toBe(true)
    // Any later edit makes the bridge look for what changed in the whole store.
    store().addObject({ type: 'system', name: 'New', description: '', ...at(1500) } as any)
    useModelStore.setState({ selectedItems: [] } as any)
    await settleWrites()
    expect(Object.keys(read(w.objectHead).objects), 'the new shape and nothing else').not.toContain('o-b')
    expect(Object.keys(read(w.connectionHead).connections)).toEqual([])
  }, 40_000)

  it('a colleague deleted the shape from the model: it stays deleted, and the page says so', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.meta.change((doc: any) => { doc.deletedObjectIds.push('o-b'); doc.deletedConnectionIds.push(AB.id, BC.id) })
    await rereads()
    expect(inStore('o-b'), 'the page lets go of it').toBe(false)
    undoHistory.undo()
    await settleWrites()
    expect(listed(w)).toEqual({ ...ALL, objects: ['o-a', 'o-c'], connections: [GA.id] })
    expect(read(w.objectHead).objects['o-b'], 'not written back').toBeUndefined()
    expect([...read(w.meta).deletedObjectIds]).toEqual(['o-b'])
    expect(said).toEqual([[3, 'undo']])
  }, 40_000)

  it('a colleague deleted the shape and not its lines: no line comes back without its end', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.meta.change((doc: any) => { doc.deletedObjectIds.push('o-b') })
    await rereads()
    undoHistory.undo()
    await settleWrites()
    expect(listed(w)).toEqual({ ...ALL, objects: ['o-a', 'o-c'], connections: [GA.id] })
    expect(said).toEqual([[3, 'undo']])
  }, 40_000)

  it('a step given up while its element is off the diagram: that element is never written', async () => {
    const w = workspace()
    await open(w)
    const { seedObjectForEdit } = await import('./bridge')
    seedObjectForEdit(object('o-e', 900) as any)
    store().addObjectToDiagram('o-e')
    await rereads()
    undoHistory.undo()
    await rereads()
    expect(inStore('o-e'), 'void-run guard: held for the redo').toBe(true)
    // A new edit gives the redo up, the selection moves, one more edit.
    store().removeConnectionFromDiagram(GA.id)
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-a' }] } as any)
    useModelStore.setState({ selectedItems: [] } as any)
    store().removeConnectionFromDiagram(BC.id)
    await rereads()
    expect(Object.keys(read(w.objectHead).objects)).toEqual([])
    expect(inStore('o-e')).toBe(false)
  }, 40_000)

  it('a shape made here, cut later: its undo comes back too', async () => {
    const w = workspace()
    await open(w)
    const made = store().addObject({ type: 'system', name: 'Made here', description: '', ...at(1500) } as any)
    const line = store().addConnection({ fromId: made, toId: 'o-a', label: 'made here' } as any)
    await rereads()
    undoHistory.seal()
    store().removeObjectsFromDiagram([made])
    await rereads()
    await rereads()
    undoHistory.undo()
    await expectDiagram(w, { ...ALL, objects: [...ALL.objects, made].sort(), connections: [...ALL.connections, line].sort() }, 'undone')
  }, 40_000)

  it('a shape deleted from the MODEL, undone late: it comes back with its lines', async () => {
    const w = workspace()
    await open(w)
    store().deleteObject('o-b')
    await rereads()
    expect([...read(w.meta).deletedObjectIds], 'void-run guard: deleted').toEqual(['o-b'])
    expect(inStore('o-b'), 'a deleted shape is not held').toBe(false)
    expect(undoHistory.undo()).toBe(true)
    await expectDiagram(w, ALL, 'undone')
    expect([...read(w.meta).deletedObjectIds]).toEqual([])
  }, 40_000)

  it('a line a flow uses, deleted: undone, redone, undone, each time late', async () => {
    const w = workspace()
    await open(w)
    store().addFlow({ name: 'Flow', diagramId: D, steps: [] } as any)
    const flow = store().flows[0]
    store().addFlowStep(flow.id, { connectionId: AB.id, description: '' } as any)
    await rereads()
    store().deleteConnection(AB.id)
    await rereads()
    undoHistory.undo()
    await expectDiagram(w, ALL, 'undone')
    undoHistory.redo()
    await rereads()
    undoHistory.undo()
    await expectDiagram(w, ALL, 'undone again')
  }, 40_000)

  it('what no step needs any more leaves the page at the next read', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    expect(inStore('o-b'), 'positive control: held while the step can be undone').toBe(true)
    undoHistory.clear()
    await rereads()
    expect(['o-b', AB.id, BC.id].filter(inStore)).toEqual([])
  }, 40_000)
})
