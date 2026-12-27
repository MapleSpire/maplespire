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
 * Late undo: scenarios written independently of the first ones, against the frozen
 * change. Same bench as
 * `bridgeLateUndo.test.ts`: the real bridge and the real history, the server's
 * answers computed from the documents.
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

describe('second pass: the read on its own', () => {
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


  /** The overlay heads hold these ids and nothing else. */
  const expectOverlay = (w: Workspace, objects: string[], connections: string[], when: string) => {
    expect(Object.keys(read(w.objectHead).objects).sort(), `${when}: object overlay`).toEqual([...objects].sort())
    expect(Object.keys(read(w.connectionHead).connections).sort(), `${when}: connection overlay`).toEqual([...connections].sort())
  }
  /** An edit that makes the bridge compare the whole store, then its write. */
  const sweep = async () => {
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-a' }] } as any)
    useModelStore.setState({ selectedItems: [] } as any)
    store().addFlow({ name: 'sweep', diagramId: D, steps: [] } as any)
    await settleWrites()
  }
  const colleagueEdits = (w: Workspace, id: string, patch: object) => w.objectHead.change((doc: any) => {
    doc.objects[id] = { ...copy(read(w.objectBase).objects[id]), ...copy(doc.objects[id] ?? {}), ...patch }
  })
  const compact = (w: Workspace, id: string) => {
    const value = copy(read(w.objectHead).objects[id])
    w.objectBase.change((doc: any) => { doc.objects[id] = value })
    w.objectHead.change((doc: any) => { delete doc.objects[id] })
  }
  const nameOf = (id: string) => store().objects.find((o) => o.id === id)?.name
  const WITHOUT_B = { ...ALL, objects: ['o-a', 'o-c'], connections: [GA.id] }


  const project = () => (window as any).__projectActive()
  const compactLine = (w: Workspace, id: string) => {
    const value = copy(read(w.connectionHead).connections[id])
    w.connectionBase.change((doc: any) => { doc.connections[id] = value })
    w.connectionHead.change((doc: any) => { delete doc.connections[id] })
  }
  const labelOf = (id: string) => store().connections.find((c) => c.id === id)?.label
  const live = (w: Workspace) => reads.fetchDurabilityWitness.mockImplementation(async (_j: unknown, o: string[], c: string[]) => witness(w, o, c))
  /** The server's answer as it is when asked, given back when `answer()` is called. */
  const question = (w: Workspace) => {
    const waiting: Array<() => void> = []
    let asked = 0
    reads.fetchDurabilityWitness.mockImplementation(async (_j: unknown, objects: string[], connections: string[]) => {
      asked++
      const value = witness(w, objects, connections)
      await new Promise<void>((resolve) => { waiting.push(resolve) })
      return value
    })
    return { count: () => asked, answer: async () => { live(w); waiting.splice(0).forEach((go) => go()); await pause(0); await pause(0) } }
  }
  /** o-b cut and held, and one question about it on its way. */
  const asking = async (w: Workspace) => {
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const q = question(w)
    await project()
    expect(q.count(), 'void-run guard: a question is on its way').toBe(1)
    return q
  }
  const field = (id: string, name: string) => (store().objects.find((o) => o.id === id) as any)?.[name]
  const deleted = (w: Workspace) => [...read(w.meta).deletedObjectIds, ...read(w.meta).deletedConnectionIds].map(String).sort()

  /** The server answers about the ids asked, no other. */
  const onlyAsked = (answer: ReturnType<typeof witness>, objects: string[], connections: string[]) => ({
    ...answer,
    objects: new Map([...answer.objects].filter(([id]) => objects.includes(id))),
    connections: new Map([...answer.connections].filter(([id]) => connections.includes(id))),
  })

  it('U1 a colleague change received BEFORE the question, a server still behind it, folded before the answer', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const behind = witness(w, ['o-b'], [AB.id, BC.id])
    colleagueEdits(w, 'o-b', { name: 'Theirs' })
    await settleWrites()
    expect(nameOf('o-b'), 'void-run guard').toBe('Theirs')
    let go = () => {}
    reads.fetchDurabilityWitness.mockImplementation(async (_j: unknown, o: string[], c: string[]) => { await new Promise<void>((resolve) => { go = resolve }); return onlyAsked(behind, o, c) })
    await project()
    compact(w, 'o-b')
    await pause(0)
    live(w)
    go()
    await settleWrites()
    expect.soft(nameOf('o-b'), 'on the page').toBe('Theirs')
    undoHistory.undo()
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-b' }] } as any)
    store().updateObject('o-b', { description: 'mine' } as any)
    useModelStore.setState({ selectedItems: [] } as any)
    await settleWrites()
    expect(copy(read(w.objectHead).objects['o-b']), 'written').toMatchObject({ name: 'Theirs', description: 'mine' })
  }, 60_000)

  it('U1b the same as U1 on a line', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const behind = witness(w, ['o-b'], [AB.id, BC.id])
    w.connectionHead.change((doc: any) => { doc.connections[AB.id] = { ...AB, label: 'Theirs' } })
    await settleWrites()
    expect(labelOf(AB.id), 'void-run guard').toBe('Theirs')
    let go = () => {}
    reads.fetchDurabilityWitness.mockImplementation(async (_j: unknown, o: string[], c: string[]) => { await new Promise<void>((resolve) => { go = resolve }); return onlyAsked(behind, o, c) })
    await project()
    compactLine(w, AB.id)
    await pause(0)
    live(w)
    go()
    await settleWrites()
    expect(labelOf(AB.id)).toBe('Theirs')
  }, 60_000)

  it('U2 the connection drops while an answer older than this tab\'s own folded edit is on its way', async () => {
    const w = workspace()
    await open(w)
    const behind = witness(w, ['o-b'], [AB.id, BC.id])
    store().updateObject('o-b', { name: 'Mine' } as any)
    await settleWrites()
    undoHistory.seal()
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    let go = () => {}
    reads.fetchDurabilityWitness.mockImplementation(async (_j: unknown, o: string[], c: string[]) => { await new Promise<void>((resolve) => { go = resolve }); return onlyAsked(behind, o, c) })
    await project()
    compact(w, 'o-b')
    ;(repo.networkSubsystem as any).emit('peer-disconnected', { peerId: 'server' })
    await pause(0)
    go()
    await settleWrites()
    expect(nameOf('o-b')).toBe('Mine')
  }, 60_000)

  it('U3 the bridge restarts on the same workspace while a question is on its way', async () => {
    const w = workspace()
    await open(w)
    const q = await asking(w)
    w.objectBase.change((doc: any) => { doc.objects['o-b'].name = 'Later' })
    const { stopBridge, startBridge } = await import('./bridge')
    stopBridge()
    live(w)
    await startBridge(REF)
    await goTo(w, D)
    const before = store().objects
    await q.answer()
    expect(store().objects, 'the first session\'s answer is not taken').toBe(before)
    await sweep()
    expectOverlay(w, [], [], 'end')
    store().removeObjectsFromDiagram(['o-a'])
    await rereads()
    expect(inStore('o-a'), 'the new session holds and asks').toBe(true)
  }, 60_000)

  it('U4 the undo, then the redo, while the question is on its way', async () => {
    const w = workspace()
    await open(w)
    const q = await asking(w)
    w.objectBase.change((doc: any) => { doc.objects['o-b'].name = 'Later' })
    expect(undoHistory.undo()).toBe(true)
    await q.answer()
    expect(shown()).toEqual(ALL)
    expect(undoHistory.redo()).toBe(true)
    await expectDiagram(w, WITHOUT_B, 'redone')
    expect(undoHistory.undo()).toBe(true)
    await expectDiagram(w, ALL, 'undone')
    expect(nameOf('o-b')).toBe('Later')
    await sweep()
    expectOverlay(w, [], [], 'end')
    expect(said).toEqual([])
  }, 60_000)

  it('U5 undone while the question is on its way, then typed in before the answer', async () => {
    const w = workspace()
    await open(w)
    const q = await asking(w)
    undoHistory.undo()
    store().updateObject('o-b', { description: 'mine' } as any)
    store().updateConnection(AB.id, { label: 'mine' } as any)
    await q.answer()
    expect([field('o-b', 'description'), labelOf(AB.id)]).toEqual(['mine', 'mine'])
    await expectDiagram(w, ALL, 'undone')
    expect(read(w.objectHead).objects['o-b'].description).toBe('mine')
    expect(read(w.connectionHead).connections[AB.id].label).toBe('mine')
    undoHistory.undo()
    await rereads()
    expect([field('o-b', 'description'), labelOf(AB.id)]).toEqual(['', AB.label])
    expectOverlay(w, ['o-b'], [AB.id], 'end')
  }, 60_000)

  it('U6 the held shape deleted from the model here while the question is on its way', async () => {
    const w = workspace()
    await open(w)
    const q = await asking(w)
    store().deleteObject('o-b')
    await q.answer()
    expect(['o-b', AB.id, BC.id].filter(inStore), 'not brought back').toEqual([])
    await rereads()
    expect(deleted(w)).toEqual([AB.id, BC.id, 'o-b'].sort())
    expect(undoHistory.undo()).toBe(true)
    expect(undoHistory.undo()).toBe(true)
    await expectDiagram(w, ALL, 'both undone')
    expect(deleted(w)).toEqual([])
  }, 60_000)

  it('U7 deleted and undone while the question is on its way, the answer says absent', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    let go = () => {}
    reads.fetchDurabilityWitness.mockImplementation(async () => {
      await new Promise<void>((resolve) => { go = resolve })
      return { absenceProvable: true, landedBatchIds: new Set(), incident: new Map(), objects: new Map(), connections: new Map() }
    })
    await project()
    store().deleteObject('o-b')
    undoHistory.undo()
    live(w)
    go()
    await pause(0)
    await pause(0)
    expect(['o-b', AB.id, BC.id].filter(inStore)).toEqual(['o-b', AB.id, BC.id])
    await settleWrites()
    expect(undoHistory.undo()).toBe(true)
    await expectDiagram(w, ALL, 'undone')
    expect(deleted(w)).toEqual([])
  }, 60_000)

  it('U8 the held shape selected and left while the question is on its way', async () => {
    const w = workspace()
    await open(w)
    const q = await asking(w)
    w.objectBase.change((doc: any) => { doc.objects['o-b'].name = 'Later' })
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-b' }] } as any)
    useModelStore.setState({ selectedItems: [] } as any)
    await q.answer()
    await sweep()
    expectOverlay(w, [], [], 'after the answer')
    await rereads()
    expect(nameOf('o-b')).toBe('Later')
    await sweep()
    expectOverlay(w, [], [], 'end')
  }, 60_000)

  it('U9 another diagram opened while the question is on its way, the answer lands there', async () => {
    const w = workspace()
    await open(w)
    const q = await asking(w)
    store().setCurrentDiagram(ELSEWHERE)
    await vi.waitFor(() => expect(inStore('o-c')).toBe(false), { timeout: 5_000 })
    await q.answer()
    await sweep()
    expectOverlay(w, [], [], 'elsewhere')
    await goTo(w, D)
    useUIStore.setState({ currentView: 'diagram', currentFlowId: null } as any)
    undoHistory.undo()
    await expectDiagram(w, ALL, 'undone')
    expect([...read(w.other).objectIds].map(String)).toEqual(['o-a'])
  }, 60_000)

  it('U10 a question that never gets an answer: the next one is asked once the deadline has passed', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    reads.fetchDurabilityWitness.mockImplementation(() => new Promise(() => {}))
    await project()
    w.objectBase.change((doc: any) => { doc.objects['o-b'].name = 'Later' })
    await project() // asks again, once
    live(w)
    expect(nameOf('o-b')).toBe('Name of o-b')
    await pause(5_600)
    expect(nameOf('o-b')).toBe('Later')
  }, 60_000)

  it('U11 a question that fails at once does not keep the next from being asked', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    reads.fetchDurabilityWitness.mockImplementation(() => { throw new Error('refused') })
    await rereads()
    w.objectBase.change((doc: any) => { doc.objects['o-b'].name = 'Later' })
    live(w)
    await rereads()
    expect(nameOf('o-b')).toBe('Later')
  }, 60_000)

  it('U12 an answer adds no undo step, closes none, and gives up no redo', async () => {
    const w = workspace()
    await open(w)
    store().removeConnectionFromDiagram(GA.id)
    undoHistory.seal()
    const q = await asking(w)
    undoHistory.undo()
    const before = undoHistory.inspect()
    w.objectBase.change((doc: any) => { doc.objects['o-b'].name = 'Later' })
    await q.answer()
    await project()
    await settleWrites()
    expect(undoHistory.inspect()).toEqual(before)
    expect([before.undo.length, before.redo.length]).toEqual([1, 1])
  }, 60_000)

  it('U13 the server proves the shape gone and still has its lines: no line comes back without its end', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.objectBase.change((doc: any) => { delete doc.objects['o-b'] })
    await rereads()
    expect(inStore('o-b')).toBe(false)
    undoHistory.undo()
    await settleWrites()
    expect(listed(w)).toEqual(WITHOUT_B)
    expect(said).toEqual([[3, 'undo']])
    await sweep()
    expectOverlay(w, [], [], 'end')
  }, 60_000)

  it('U14 undone while the answer that proves it gone is on its way: nothing is written back to the model', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.objectBase.change((doc: any) => { delete doc.objects['o-b'] })
    w.connectionBase.change((doc: any) => { delete doc.connections[AB.id]; delete doc.connections[BC.id] })
    const q = question(w)
    await project()
    undoHistory.undo()
    await q.answer()
    expect(shown()).toEqual(WITHOUT_B)
    await sweep()
    await rereads()
    expect(shown()).toEqual(WITHOUT_B)
    expectOverlay(w, [], [], 'end')
    expect(deleted(w)).toEqual([])
  }, 60_000)

  it('U15 an answer that changes nothing leaves the lists as they are (the comment of takeUndoHoldRead)', async () => {
    const w = workspace()
    await open(w)
    const q = await asking(w)
    const { objects, connections } = store()
    await q.answer()
    expect(store().objects === objects && store().connections === connections).toBe(true)
  }, 60_000)

  it('U16 a line: a colleague change arrives and is folded while an older answer is on its way', async () => {
    const w = workspace()
    await open(w)
    const q = await asking(w)
    w.connectionHead.change((doc: any) => { doc.connections[AB.id] = { ...AB, label: 'Theirs' } })
    await pause(50)
    compactLine(w, AB.id)
    await sweep()
    expectOverlay(w, [], [], 'nothing written')
    await q.answer()
    expect(labelOf(AB.id)).toBe('Theirs')
    undoHistory.undo()
    undoHistory.undo()
    store().updateConnection(AB.id, { technology: 'mine' } as any)
    await settleWrites()
    expect(copy(read(w.connectionHead).connections[AB.id])).toMatchObject({ label: 'Theirs', technology: 'mine' })
  }, 60_000)

  it('U18 edited here, cut, a colleague changes another field, folded: both steps undone keep theirs', async () => {
    const w = workspace()
    await open(w)
    store().updateObject('o-b', { description: 'mine' } as any)
    await rereads()
    undoHistory.seal()
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    colleagueEdits(w, 'o-b', { name: 'Theirs', description: 'mine' })
    await pause(20)
    compact(w, 'o-b')
    await rereads()
    expect(undoHistory.undo()).toBe(true)
    expect(undoHistory.undo()).toBe(true)
    await expectDiagram(w, ALL, 'both undone')
    expect(copy(read(w.objectHead).objects['o-b'])).toMatchObject({ name: 'Theirs', description: '' })
  }, 60_000)

  it('U19 a shape made here, cut, not in the server\'s read model yet: an absent answer does not take it', async () => {
    const w = workspace()
    await open(w)
    reads.fetchDurabilityWitness.mockImplementation(async () => (
      { absenceProvable: true, landedBatchIds: new Set(), incident: new Map(), objects: new Map(), connections: new Map() }))
    const made = store().addObject({ type: 'system', name: 'Made', description: '', ...at(1500) } as any)
    undoHistory.seal()
    store().removeObjectsFromDiagram([made])
    await project()
    await pause(0)
    expect(inStore(made), 'not written yet').toBe(true)
    await rereads()
    expect(inStore(made), 'written, not projected yet').toBe(true)
    expect(undoHistory.undo()).toBe(true)
    await expectDiagram(w, { ...ALL, objects: [...ALL.objects, made].sort() }, 'undone')
  }, 60_000)

  it('U22 proved gone, then the server goes silent: the shape does not come back', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.objectBase.change((doc: any) => { delete doc.objects['o-b'] })
    await rereads()
    expect(inStore('o-b'), 'void-run guard: let go').toBe(false)
    reads.fetchDurabilityWitness.mockRejectedValue(new TypeError('Failed to fetch'))
    await rereads()
    expect(inStore('o-b')).toBe(false)
  }, 60_000)

  it('U24 taken out of a group here, then off the diagram by a colleague: the undo puts it back in the group', async () => {
    const w = workspace()
    await open(w)
    store().addObjectToGroup('o-b', 'g-1')
    store().addObjectToGroup('o-c', 'g-1')
    await rereads()
    undoHistory.clear()
    store().removeObjectFromGroup('o-b', 'g-1')
    await rereads()
    w.doc.change((doc: any) => {
      doc.objectIds.splice([...doc.objectIds].map(String).indexOf('o-b'), 1)
      for (const id of [AB.id, BC.id]) doc.connectionIds.splice([...doc.connectionIds].map(String).indexOf(id), 1)
    })
    await rereads()
    expect(undoHistory.undo()).toBe(true)
    expect(said).toEqual([])
    await settleWrites()
    expect([...read(w.meta).groups!['g-1'].objectIds].map(String).sort()).toEqual(['o-b', 'o-c'])
  }, 60_000)

  const results = new Map<string, unknown>()
  for (const seed of [11, 12, 13, 14, 15]) {
    for (const withReads of [false, true]) {
      it(`U21 random sequence ${seed}, ${withReads ? 'answers late by up to 0.9 s' : 'no re-read'}`, async () => {
        let state = seed * 7919
        const next = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor((state / 2147483648) * n) }
        const w = workspace()
        await open(w)
        let late = seed
        if (withReads) reads.fetchDurabilityWitness.mockImplementation(async (_j: unknown, o: string[], c: string[]) => {
          const value = witness(w, o, c)
          late = (late * 48271) % 2147483647
          await pause(late % 900)
          return value
        })
        const log: string[] = []
        const touched = new Set<string>()
        for (let i = 0; i < 28; i++) {
          const s = store()
          const diagram = s.diagrams.find((d) => d.id === D)!
          const op = next(10)
          const a = next(1000)
          const objects = [...diagram.objectIds].sort()
          const lines = diagram.connectionIds.filter((id) => s.connections.some((c) => c.id === id && c.kind !== 'lower')).sort()
          undoHistory.seal()
          if (op === 0 && objects.length) { log.push(`cut ${objects[a % objects.length]}`); s.removeObjectsFromDiagram([objects[a % objects.length]]) }
          else if (op === 1 && lines.length) { log.push(`cut ${lines[a % lines.length]}`); s.removeConnectionFromDiagram(lines[a % lines.length]) }
          else if (op === 2 || op === 3) log.push(`undo ${undoHistory.undo()}`)
          else if (op === 4) log.push(`redo ${undoHistory.redo()}`)
          else if (op >= 5 && op <= 7) { if (withReads) { await project(); await pause(a % 500) } }
          else if (op === 8 && objects.length) {
            const id = objects[a % objects.length]
            touched.add(id); log.push(`edit ${id}`); s.updateObject(id, { description: `edit ${i}` } as any)
          } else if (op === 9 && lines.length) {
            const id = lines[a % lines.length]
            touched.add(id); log.push(`edit ${id}`); s.updateConnection(id, { label: `edit ${i}` } as any)
          }
        }
        await settleWrites()
        if (withReads) { await project(); await pause(1_900) }
        const end = {
          log: [...log], listed: listed(w), shown: shown(), said: said.length,
          text: [...shown().objects.map((id) => field(id, 'description')), ...shown().connections.map(labelOf)],
        }
        while (undoHistory.undo()) await pause(0)
        await settleWrites()
        if (withReads) { await project(); await pause(1_900) }
        const strays = [...Object.keys(read(w.objectHead).objects), ...Object.keys(read(w.connectionHead).connections)].filter((id) => !touched.has(id))
        expect(strays, `overlay strays after ${log.join(', ')}`).toEqual([])
        expect(log.length, 'void-run guard').toBeGreaterThan(8)
        expect({ listed: listed(w), shown: shown() }, `everything undone after ${log.join(', ')}`).toEqual({ listed: ALL, shown: ALL })
        expect([...shown().objects.map((id) => field(id, 'description')), labelOf(AB.id), labelOf(BC.id), labelOf(GA.id)])
          .toEqual(['', '', '', AB.label, BC.label, GA.label])
        if (!withReads) results.set(`${seed}`, end)
        else expect(end, log.join(', ')).toEqual(results.get(`${seed}`))
      }, 90_000)
    }
  }
})
