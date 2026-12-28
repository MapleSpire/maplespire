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
 * Late undo: scenarios written independently of
 * the first ones. Same bench as
 * `bridgeLateUndo.test.ts`: the real bridge and the real history, the server's
 * answers computed from the documents.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { itInParts } from '../../testing/splitSuite.testkit'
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

// Too slow for one file: its tests run in 4, this one and its `.part` siblings
// (src/testing/splitSuite.testkit.ts).
const it = itInParts(4, import.meta.url)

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
  lookupMany: vi.fn(),
  connectionsMany: vi.fn(),
}))
vi.mock('../modelQuery/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../modelQuery/server')>()
  return {
    ...actual,
    fetchDurabilityWitness: reads.fetchDurabilityWitness,
    serverModelQuery: { ...actual.serverModelQuery, lookupMany: reads.lookupMany, connectionsMany: reads.connectionsMany },
  }
})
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
  reads.lookupMany.mockImplementation(async (ids: string[]) => witness(w, ids, []).objects)
  reads.connectionsMany.mockImplementation(async (ids: string[]) => witness(w, [], ids).connections)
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

describe('independent scenarios: an undo after the page has read the server again (boot-from-server)', () => {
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

  it('S1a colleague edit reaches the held shape, no re-read, then undo', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    colleagueEdits(w, 'o-b', { name: 'Theirs' })
    await settleWrites()
    expect(nameOf('o-b')).toBe('Theirs')
    await sweep()
    expect(undoHistory.undo()).toBe(true)
    await sweep()
    await expectDiagram(w, ALL, 'undone')
    expect(nameOf('o-b')).toBe('Theirs')
    expectOverlay(w, ['o-b'], [], 'end')
    expect(copy(read(w.objectHead).objects['o-b'])).toEqual({ ...object('o-b', 300), name: 'Theirs' })
    expect(said).toEqual([])
  }, 60_000)

  it('S1b colleague edit arrives after the undo, before and after a re-read', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    undoHistory.undo()
    colleagueEdits(w, 'o-b', { name: 'Theirs 1' })
    await sweep()
    expect(nameOf('o-b')).toBe('Theirs 1')
    await expectDiagram(w, ALL, 'undone')
    colleagueEdits(w, 'o-b', { name: 'Theirs 2' })
    await sweep()
    expect(nameOf('o-b')).toBe('Theirs 2')
    expectOverlay(w, ['o-b'], [], 'end')
    expect(copy(read(w.objectHead).objects['o-b'])).toEqual({ ...object('o-b', 300), name: 'Theirs 2' })
  }, 60_000)

  for (const reread of [false, true]) {
    it(`S1c colleague edit of a held shape folded into the base, ${reread ? 'with' : 'without'} a re-read between`, async () => {
      const w = workspace()
      await open(w)
      store().removeObjectsFromDiagram(['o-b'])
      await rereads()
      colleagueEdits(w, 'o-b', { name: 'Theirs' })
      await settleWrites()
      if (reread) await rereads()
      compact(w, 'o-b')
      await sweep()
      expectOverlay(w, [], [], 'after the fold and an unrelated edit')
      await rereads()
      expect(nameOf('o-b')).toBe('Theirs')
    }, 60_000)
  }

  it('S1e a colleague renames then deletes a held shape before the page re-reads: this tab writes nothing', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    colleagueEdits(w, 'o-b', { name: 'Theirs' })
    await settleWrites()
    // What a delete writes in the colleague's tab: the tombstone, and the overlay entry goes.
    w.meta.change((doc: any) => { doc.deletedObjectIds.push('o-b'); doc.deletedConnectionIds.push(AB.id, BC.id) })
    w.objectHead.change((doc: any) => { delete doc.objects['o-b'] })
    await sweep()
    const written = copy(read(w.objectHead).objects)
    await rereads()
    await sweep()
    expect(written, 'written right after').toEqual({})
    expectOverlay(w, [], [], 'end')
    expect([...read(w.meta).deletedObjectIds]).toEqual(['o-b'])
  }, 60_000)

  it('S3e a colleague deletes, the page re-reads, the colleague undoes it (writes the entities back)', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.meta.change((doc: any) => { doc.deletedObjectIds.push('o-b'); doc.deletedConnectionIds.push(AB.id, BC.id) })
    await rereads()
    w.meta.change((doc: any) => { doc.deletedObjectIds.splice(0, 1); doc.deletedConnectionIds.splice(0, 2) })
    w.objectHead.change((doc: any) => { doc.objects['o-b'] = object('o-b', 300) })
    w.connectionHead.change((doc: any) => { doc.connections[AB.id] = { ...AB }; doc.connections[BC.id] = { ...BC } })
    await rereads()
    expect(undoHistory.undo()).toBe(true)
    await expectDiagram(w, ALL, 'undone')
    expectOverlay(w, ['o-b'], [AB.id, BC.id], 'end')
  }, 60_000)

  it('S3f how long after a colleague\'s delete the page still holds the shape, with no re-read asked', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.meta.change((doc: any) => { doc.deletedObjectIds.push('o-b'); doc.deletedConnectionIds.push(AB.id, BC.id) })
    const from = Date.now()
    while (inStore('o-b') && Date.now() - from < 4_000) await pause(5)
    const held = Date.now() - from
    expect(held, `held for ${held} ms`).toBeLessThan(1_000)
  }, 60_000)

  it('S9 a LINE made here, taken off the diagram by a colleague: undoing its creation does not delete it from the model', async () => {
    const w = workspace()
    await open(w)
    const line = store().addConnection({ fromId: 'o-a', toId: 'o-c', label: 'made here' } as any)
    await rereads()
    expect(listed(w).connections, 'void-run guard').toContain(line)
    w.doc.change((doc: any) => { doc.connectionIds.splice([...doc.connectionIds].map(String).indexOf(line), 1) })
    await rereads()
    undoHistory.undo()
    await rereads()
    expect([...read(w.meta).deletedConnectionIds].map(String)).toEqual([])
  }, 60_000)

  it('S10 the server is slow to answer about the held entities: another diagram still opens at once', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    reads.fetchDurabilityWitness.mockImplementation(() => new Promise(() => {}))
    const from = Date.now()
    w.objectBase.change((doc: any) => { doc.objects['o-a'].name = 'Seen elsewhere' })
    store().setCurrentDiagram(ELSEWHERE)
    while (nameOf('o-a') !== 'Seen elsewhere' && Date.now() - from < 12_000) await pause(20)
    const waited = Date.now() - from
    expect(waited, `the diagram's render reached the page after ${waited} ms`).toBeLessThan(1_500)
  }, 60_000)

  const slowWitness = (w: Workspace) => {
    const waiting: Array<() => void> = []
    reads.fetchDurabilityWitness.mockImplementation(async (_j: unknown, objects: string[], connections: string[]) => {
      const answer = witness(w, objects, connections)
      await new Promise<void>((resolve) => { waiting.push(resolve) })
      return answer
    })
    return { waiting, off: () => reads.fetchDurabilityWitness.mockImplementation(async (_j: unknown, o: string[], c: string[]) => witness(w, o, c)) }
  }

  it('S11 a held shape edited here while the server is being read: the edit stays and is written', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const slow = slowWitness(w)
    const pending = (window as any).__projectActive()
    await vi.waitFor(() => expect(slow.waiting.length).toBeGreaterThan(0))
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-b' }] } as any)
    store().updateObject('o-b', { description: 'mine' } as any)
    slow.off()
    slow.waiting.forEach((go) => go())
    await pending
    await settleWrites() // the answer has landed
    expect(store().objects.find((o) => o.id === 'o-b')!.description).toBe('mine')
    useModelStore.setState({ selectedItems: [] } as any)
    await sweep()
    await rereads()
    expect(copy(read(w.objectHead).objects['o-b'])).toMatchObject({ description: 'mine', name: 'Name of o-b' })
    expectOverlay(w, ['o-b'], [], 'end')
  }, 60_000)

  it('S12 a colleague change arrives and is folded while an older server answer is on its way', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const slow = slowWitness(w)
    const pending = (window as any).__projectActive()
    await vi.waitFor(() => expect(slow.waiting.length).toBeGreaterThan(0))
    colleagueEdits(w, 'o-b', { name: 'Theirs' })
    await pause(50)
    compact(w, 'o-b')
    slow.off()
    slow.waiting.forEach((go) => go())
    await pending
    await settleWrites() // the answer has landed
    expect.soft(nameOf('o-b'), 'the older answer does not win').toBe('Theirs')
    undoHistory.undo()
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-b' }] } as any)
    store().updateObject('o-b', { description: 'mine' } as any)
    useModelStore.setState({ selectedItems: [] } as any)
    await expectDiagram(w, ALL, 'undone')
    expect(copy(read(w.objectHead).objects['o-b'])).toMatchObject({ description: 'mine', name: 'Theirs' })
  }, 60_000)

  it('S12b the page reads the diagram again while a question is on its way: it is asked again after the answer', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const slow = slowWitness(w)
    await (window as any).__projectActive()
    expect(slow.waiting.length, 'void-run guard: one question under way').toBe(1)
    w.objectBase.change((doc: any) => { doc.objects['o-b'].name = 'Theirs' })
    await (window as any).__projectActive()
    expect(slow.waiting.length, 'one at a time').toBe(1)
    slow.off()
    slow.waiting.forEach((go) => go())
    await settleWrites()
    expect(nameOf('o-b')).toBe('Theirs')
  }, 60_000)

  it('S12c the bridge stops while a question is on its way: the late answer changes nothing', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.objectBase.change((doc: any) => { doc.objects['o-b'].name = 'Theirs' })
    const slow = slowWitness(w)
    await (window as any).__projectActive()
    expect(slow.waiting.length, 'void-run guard: one question under way').toBe(1)
    const { stopBridge } = await import('./bridge')
    stopBridge()
    const before = store().objects
    slow.waiting.forEach((go) => go())
    await settleWrites()
    expect(store().objects).toBe(before)
  }, 60_000)

  // A draft that reads its base version's rows: `fetchDurabilityWitness` discards the answer, and
  // the lookup gives those rows, without what the draft's own documents changed.
  const forwardedDraft = (w: Workspace) => {
    reads.fetchDurabilityWitness.mockImplementation(async () => ({
      absenceProvable: false, landedBatchIds: new Set(), incident: new Map(), objects: new Map(), connections: new Map(),
    }))
    const rows = (family: Record<string, unknown>, ids: string[]) => new Map(ids.filter((id) => family[id]).map((id) => [id, copy(family[id])]))
    reads.lookupMany.mockImplementation(async (ids: string[]) => rows(read(w.objectBase).objects, ids))
    reads.connectionsMany.mockImplementation(async (ids: string[]) => rows(read(w.connectionBase).connections, ids))
  }

  it('C1 a draft over its base: a change made in the base reaches what is held, and is not written over', async () => {
    const w = workspace()
    await open(w)
    forwardedDraft(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.objectBase.change((doc: any) => { doc.objects['o-b'].name = 'Theirs' })
    w.connectionBase.change((doc: any) => { doc.connections[AB.id].label = 'theirs' })
    await rereads()
    expect(nameOf('o-b')).toBe('Theirs')
    undoHistory.undo()
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-b' }] } as any)
    store().updateObject('o-b', { description: 'mine' } as any)
    store().updateConnection(AB.id, { technology: 'mine' } as any)
    useModelStore.setState({ selectedItems: [] } as any)
    await expectDiagram(w, ALL, 'undone')
    expect(copy(read(w.objectHead).objects['o-b'])).toMatchObject({ name: 'Theirs', description: 'mine' })
    expect(copy(read(w.connectionHead).connections[AB.id])).toMatchObject({ label: 'theirs', technology: 'mine' })
  }, 60_000)

  it('C2 a draft over its base: an id its rows do not have is not taken as deleted', async () => {
    const w = workspace()
    await open(w)
    forwardedDraft(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.objectBase.change((doc: any) => { delete doc.objects['o-b'] })
    await rereads()
    expect(inStore('o-b')).toBe(true)
  }, 60_000)

  for (const whose of ['a colleague', 'this tab'] as const) {
    it(`C5 edited in the draft by ${whose}, then a new write head: the base's older row does not replace it`, async () => {
      const w = workspace()
      await open(w)
      forwardedDraft(w)
      if (whose === 'this tab') {
        store().updateObject('o-b', { name: 'Draft' } as any)
        store().updateConnection(AB.id, { label: 'draft' } as any)
        await rereads()
        undoHistory.seal()
      } else {
        colleagueEdits(w, 'o-b', { name: 'Draft' })
        w.connectionHead.change((doc: any) => { doc.connections[AB.id] = { ...AB, label: 'draft' } })
        await rereads()
      }
      store().removeObjectsFromDiagram(['o-b'])
      await rereads()
      if (whose === 'this tab') (repo as any).networkSubsystem.emit('peer', { peerId: 'server' })
      const [head, lineHead] = [repo.create<any>({ objects: {}, writeHeadVersion: 1 }), repo.create<any>({ connections: {}, writeHeadVersion: 1 })]
      w.meta.change((doc: any) => {
        doc.editsObjectShardUrl = head.url; doc.editsObjectShardUrls = [head.url]
        doc.editsConnectionShardUrl = lineHead.url; doc.editsConnectionShardUrls = [lineHead.url]
      })
      await rereads()
      await rereads()
      expect([nameOf('o-b'), labelOf(AB.id)]).toEqual(['Draft', 'draft'])
      useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-b' }] } as any)
      store().updateObject('o-b', { description: 'typed later' } as any)
      store().updateConnection(AB.id, { technology: 'typed later' } as any)
      useModelStore.setState({ selectedItems: [] } as any)
      await rereads()
      expect(copy(read(head).objects['o-b'])).toMatchObject({ name: 'Draft', description: 'typed later' })
      expect(copy(read(lineHead).connections[AB.id])).toMatchObject({ label: 'draft', technology: 'typed later' })
    }, 60_000)
  }

  it('C3 more than 100 held shapes in such a draft: every one is looked up, 100 at a time', async () => {
    const w = workspace()
    await open(w)
    forwardedDraft(w)
    const { seedObjectForEdit } = await import('./bridge')
    const ids = Array.from({ length: 230 }, (_, i) => `x-${i}`)
    w.objectBase.change((doc: any) => { for (const id of ids) doc.objects[id] = object(id, 0) })
    for (const id of ids) seedObjectForEdit(object(id, 0) as any)
    for (const id of ids) store().addObjectToDiagram(id)
    undoHistory.undo()
    await rereads()
    // What this tab reads in the overlay is not asked about: the fold takes it away, if it is there.
    w.objectHead.change((doc: any) => { for (const id of ids) delete doc.objects[id] })
    await pause(0)
    reads.lookupMany.mockClear()
    await project()
    await settleWrites()
    const calls = reads.lookupMany.mock.calls.map((call: any[]) => call[0] as string[])
    expect(Math.max(...calls.map((c) => c.length))).toBeLessThanOrEqual(100)
    const asked = new Set(calls.flat())
    expect(ids.filter((id) => !asked.has(id))).toEqual([])
  }, 60_000)

  it('C4 the server repeats what the page holds: the store does not move', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const slow = slowWitness(w)
    await project()
    expect(slow.waiting.length, 'void-run guard: one question under way').toBe(1)
    const before = [store().objects, store().connections]
    slow.off()
    slow.waiting.forEach((go) => go())
    await settleWrites()
    expect(store().objects).toBe(before[0])
    expect(store().connections).toBe(before[1])
    await sweep()
    expectOverlay(w, [], [], 'end')
  }, 60_000)

  it('S13 this tab edits, cuts, the edit is folded, the server answers late with the old copy', async () => {
    const w = workspace()
    await open(w)
    store().updateObject('o-b', { name: 'Mine' } as any)
    await settleWrites()
    undoHistory.seal()
    const old = object('o-b', 300)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    compact(w, 'o-b')
    reads.fetchDurabilityWitness.mockImplementation(async (_j: unknown, o: string[], c: string[]) => {
      const answer = witness(w, o, c)
      if (answer.objects.has('o-b')) answer.objects.set('o-b', copy(old))
      return answer
    })
    await rereads()
    expect(nameOf('o-b')).toBe('Mine')
    undoHistory.undo()
    await expectDiagram(w, ALL, 'undone')
    expect(nameOf('o-b')).toBe('Mine')
    expectOverlay(w, [], [], 'end')
  }, 60_000)

  it('S10b the server is slow about the held entities: a shape a colleague adds to the open diagram still shows at once', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    reads.fetchDurabilityWitness.mockImplementation(() => new Promise(() => {}))
    const from = Date.now()
    w.doc.change((doc: any) => { doc.objectIds.push('o-e'); doc.layouts['o-e'] = at(900) })
    void (window as any).__projectActive() // what the invalidation asks
    while (!shown().objects.includes('o-e') && Date.now() - from < 12_000) await pause(20)
    const waited = Date.now() - from
    expect(waited, `shown after ${waited} ms`).toBeLessThan(1_500)
  }, 60_000)

  it('S14 a shape and its line made in two steps, both taken off by a colleague: nothing is deleted', async () => {
    const w = workspace()
    await open(w)
    const made = store().addObject({ type: 'system', name: 'Made', description: '', ...at(1500) } as any)
    undoHistory.seal()
    const line = store().addConnection({ fromId: made, toId: 'o-a', label: 'made' } as any)
    await rereads()
    w.doc.change((doc: any) => {
      doc.connectionIds.splice([...doc.connectionIds].map(String).indexOf(line), 1)
      doc.objectIds.splice([...doc.objectIds].map(String).indexOf(made), 1)
    })
    await rereads()
    while (undoHistory.undo()) await pause(0)
    await rereads()
    expect([...read(w.meta).deletedConnectionIds, ...read(w.meta).deletedObjectIds].map(String)).toEqual([])
  }, 60_000)

  const noWitness = () => reads.fetchDurabilityWitness.mockRejectedValue(new TypeError('Failed to fetch'))
  const project = () => (window as any).__projectActive()
  const takeOff = (w: Workspace, id: string) => w.doc.change((doc: any) => {
    doc.objectIds.splice([...doc.objectIds].map(String).indexOf(id), 1)
    for (const c of [AB, BC, GA]) {
      const at = [...doc.connectionIds].map(String).indexOf(c.id)
      if ((c.fromId === id || c.toId === id) && at >= 0) doc.connectionIds.splice(at, 1)
    }
  })

  it('T15 this tab edits then cuts, folded, the server silent about it: the edit is still shown', async () => {
    const w = workspace()
    await open(w)
    reads.fetchDiagramRender.mockImplementation(async (id: string) => {
      const answer = render(w, id)
      for (const o of answer.objects) if (o.id === 'o-b') o.name = 'Name of o-b' // the read model is behind
      return answer
    })
    store().updateObject('o-b', { name: 'Mine' } as any)
    await rereads()
    undoHistory.seal()
    noWitness()
    store().removeObjectsFromDiagram(['o-b'])
    await settleWrites()
    compact(w, 'o-b')
    await rereads()
    expect(nameOf('o-b')).toBe('Mine')
  }, 60_000)

  it('T16 a colleague deleted a held line, folded since: the page lets go of it', async () => {
    const w = workspace()
    await open(w)
    store().removeConnectionFromDiagram(AB.id)
    await rereads()
    w.connectionBase.change((doc: any) => { delete doc.connections[AB.id] })
    await rereads()
    expect(inStore(AB.id)).toBe(false)
  }, 60_000)

  it('T17 only a line is held: a colleague change folded since is still read', async () => {
    const w = workspace()
    await open(w)
    store().removeConnectionFromDiagram(AB.id)
    await rereads()
    w.connectionBase.change((doc: any) => { doc.connections[AB.id].label = 'Theirs' })
    await rereads()
    expect(store().connections.find((c) => c.id === AB.id)?.label).toBe('Theirs')
  }, 60_000)

  it('T18 more than 500 held shapes: every one of them is asked about', async () => {
    const w = workspace()
    await open(w)
    const { seedObjectForEdit } = await import('./bridge')
    const ids = Array.from({ length: 620 }, (_, i) => `x-${i}`)
    w.objectBase.change((doc: any) => { for (const id of ids) doc.objects[id] = object(id, 0) })
    for (const id of ids) seedObjectForEdit(object(id, 0) as any)
    for (const id of ids) store().addObjectToDiagram(id)
    undoHistory.undo()
    await rereads()
    // What this tab reads in the overlay is not asked about: the fold takes it away, if it is there.
    w.objectHead.change((doc: any) => { for (const id of ids) delete doc.objects[id] })
    await pause(0)
    reads.fetchDurabilityWitness.mockClear()
    await project()
    await settleWrites()
    const asked = new Set(reads.fetchDurabilityWitness.mock.calls.flatMap((call: any[]) => call[1]))
    expect(ids.filter((id) => !asked.has(id))).toEqual([])
  }, 60_000)

  it('T19 a colleague deleted the shape and the server is silent: the tombstone in the documents is enough', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    noWitness()
    w.meta.change((doc: any) => { doc.deletedObjectIds.push('o-b') })
    await rereads()
    expect(inStore('o-b')).toBe(false)
  }, 60_000)

  it('T20 the server is silent for several re-reads, the selection moves: still held, never written', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    noWitness()
    await rereads()
    await rereads()
    await rereads()
    await sweep()
    expectOverlay(w, [], [], 'after an unrelated edit')
    undoHistory.undo()
    undoHistory.undo()
    await expectDiagram(w, ALL, 'undone')
  }, 60_000)

  it('T21 a shape and a line made here, cut and re-read before their first write: the undo works', async () => {
    const w = workspace()
    await open(w)
    const made = store().addObject({ type: 'system', name: 'Made', description: '', ...at(1500) } as any)
    const line = store().addConnection({ fromId: made, toId: 'o-a', label: 'made' } as any)
    undoHistory.seal()
    store().removeObjectsFromDiagram([made])
    await project()
    expect([made, line].filter(inStore), 'both kept').toEqual([made, line])
    expect(undoHistory.undo()).toBe(true)
    await expectDiagram(w, { ...ALL, objects: [...ALL.objects, made].sort(), connections: [...ALL.connections, line].sort() }, 'undone')
  }, 60_000)

  it('T22 what is let go does not come back at the re-read after', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    undoHistory.clear()
    await project()
    expect(['o-b', AB.id, BC.id].filter(inStore)).toEqual([])
    await project()
    expect(['o-b', AB.id, BC.id].filter(inStore)).toEqual([])
  }, 60_000)

  /** Edited here, cut, then a colleague's rename folded under a new write head. */
  const foldedUnderNewHead = async (w: Workspace) => {
    store().updateObject('o-b', { description: 'mine' } as any)
    store().updateConnection(AB.id, { technology: 'mine' } as any)
    await rereads()
    undoHistory.seal()
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const [head, lineHead] = [repo.create<any>({ objects: {}, writeHeadVersion: 1 }), repo.create<any>({ connections: {}, writeHeadVersion: 1 })]
    w.objectBase.change((doc: any) => { Object.assign(doc.objects['o-b'], { description: 'mine', name: 'Theirs' }) })
    w.connectionBase.change((doc: any) => { Object.assign(doc.connections[AB.id], { technology: 'mine', label: 'Theirs' }) })
    w.meta.change((doc: any) => {
      doc.editsObjectShardUrl = head.url; doc.editsObjectShardUrls = [head.url]
      doc.editsConnectionShardUrl = lineHead.url; doc.editsConnectionShardUrls = [lineHead.url]
    })
    w.objectHead = head
    w.connectionHead = lineHead
  }
  const labelOf = (id: string) => store().connections.find((c) => c.id === id)?.label

  it('T24 folded under a new write head, then the server goes silent: the colleague\'s values stay', async () => {
    const w = workspace()
    await open(w)
    await foldedUnderNewHead(w)
    await rereads()
    await rereads()
    expect([nameOf('o-b'), labelOf(AB.id)]).toEqual(['Theirs', 'Theirs'])
    noWitness()
    await rereads()
    expect([nameOf('o-b'), labelOf(AB.id)], 'server silent').toEqual(['Theirs', 'Theirs'])
  }, 60_000)

  it('T23 the same, the step given up, then the shape opened from Model Objects: the colleague\'s value is shown', async () => {
    const w = workspace()
    await open(w)
    await foldedUnderNewHead(w)
    undoHistory.clear()
    await rereads()
    await rereads()
    expect(inStore('o-b')).toBe(false)
    const { seedObjectForEdit } = await import('./bridge')
    seedObjectForEdit(copy(read(w.objectBase).objects['o-b']) as any)
    expect(nameOf('o-b')).toBe('Theirs')
  }, 60_000)

  it('T25 opening a diagram asks for the held shapes by itself a little later', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    await pause(2_700)
    w.objectBase.change((doc: any) => { doc.objects['o-b'].name = 'Theirs' })
    useAutomergeStatus.setState({ status: 'ready' } as any)
    store().setCurrentDiagram(ELSEWHERE)
    await vi.waitFor(() => expect(nameOf('o-b')).toBe('Theirs'), { timeout: 6_000 })
  }, 60_000)

  it('T26 a delete undone, a re-read before the tombstone is lifted in the documents: the shape stays', async () => {
    const w = workspace()
    await open(w)
    store().deleteObject('o-b')
    await rereads()
    expect(undoHistory.undo()).toBe(true)
    await project()
    expect(shown()).toEqual(ALL)
    await expectDiagram(w, ALL, 'undone')
  }, 60_000)

  it('T28 undone, the history cleared, and a render still behind: the shape stays drawn', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const behind = render(w, D)
    undoHistory.undo()
    undoHistory.clear()
    reads.fetchDiagramRender.mockImplementation(async () => copy(behind))
    await project()
    expect(shown()).toEqual(ALL)
  }, 60_000)

  it('T30 the redo of a delete still deletes a shape a colleague took off the diagram', async () => {
    const w = workspace()
    await open(w)
    store().deleteObject('o-b')
    await rereads()
    undoHistory.undo()
    await rereads()
    takeOff(w, 'o-b')
    await rereads()
    undoHistory.redo()
    await rereads()
    expect([...read(w.meta).deletedObjectIds].map(String)).toEqual(['o-b'])
  }, 60_000)

  it('T31 a line deleted here, then its end taken off by a colleague: the undo gives the line back to the model', async () => {
    const w = workspace()
    await open(w)
    store().deleteConnection(AB.id)
    await rereads()
    takeOff(w, 'o-b')
    await rereads()
    undoHistory.undo()
    await rereads()
    expect([...read(w.meta).deletedConnectionIds].map(String)).toEqual([])
  }, 60_000)

  it('T33 an edit here, then the shape taken off by a colleague: the edit can still be undone', async () => {
    const w = workspace()
    await open(w)
    store().updateObject('o-b', { description: 'mine' } as any)
    await rereads()
    takeOff(w, 'o-b')
    // Folded: only the history keeps it on the page.
    compact(w, 'o-b')
    await rereads()
    await rereads()
    expect(undoHistory.undo()).toBe(true)
    expect(store().objects.find((o) => o.id === 'o-b')?.description).toBe('')
  }, 60_000)

  it('S2a a held shape edited here (Model Objects), then the redo given up', async () => {
    const w = workspace()
    await open(w)
    const { seedObjectForEdit } = await import('./bridge')
    seedObjectForEdit(object('o-e', 900) as any)
    store().addObjectToDiagram('o-e')
    await rereads()
    undoHistory.undo()
    await rereads()
    useUIStore.setState({ currentView: 'objects' } as any)
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-e' }] } as any)
    store().updateObject('o-e', { description: 'mine' } as any)
    useModelStore.setState({ selectedItems: [] } as any)
    useUIStore.setState({ currentView: 'diagram' } as any)
    store().removeConnectionFromDiagram(GA.id) // gives the redo up
    await (window as any).__projectActive() // before the write
    await settleWrites()
    await rereads()
    await sweep()
    expectOverlay(w, ['o-e'], [], 'end')
    expect(copy(read(w.objectHead).objects['o-e'])).toMatchObject({ name: 'Name of o-e', description: 'mine' })
    colleagueEdits(w, 'o-e', { description: 'theirs, later' })
    await sweep()
    await rereads()
    expect(read(w.objectHead).objects['o-e'].description).toBe('theirs, later')
  }, 60_000)

  it('S2b a held shape edited here, still selected when the step goes', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-b' }] } as any)
    store().updateObject('o-b', { description: 'one' } as any)
    undoHistory.clear()
    await rereads()
    expect(inStore('o-b'), 'selected: still editable').toBe(true)
    store().updateObject('o-b', { name: 'two' } as any)
    useModelStore.setState({ selectedItems: [] } as any)
    undoHistory.clear()
    await rereads()
    await sweep()
    expectOverlay(w, ['o-b'], [], 'end')
    expect(copy(read(w.objectHead).objects['o-b'])).toMatchObject({ name: 'two', description: 'one' })
  }, 60_000)

  const deferred = () => {
    const waiting: Array<() => void> = []
    return {
      waiting,
      arm: (w: Workspace) => reads.fetchDiagramRender.mockImplementation(async (id: string) => {
        const answer = render(w, id)
        await new Promise<void>((resolve) => { waiting.push(resolve) })
        return answer
      }),
      off: (w: Workspace) => reads.fetchDiagramRender.mockImplementation(async (id: string) => render(w, id)),
    }
  }

  it('S4a an undo between two overlapping re-reads, the older dropped as stale', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const gate = deferred()
    gate.arm(w)
    const older = (window as any).__projectActive()
    await vi.waitFor(() => expect(gate.waiting.length).toBe(1))
    const newer = (window as any).__projectActive()
    await vi.waitFor(() => expect(gate.waiting.length).toBe(2))
    gate.waiting[1]()
    await newer
    expect(undoHistory.undo()).toBe(true)
    gate.waiting[0]()
    await older
    gate.off(w)
    expect(shown()).toEqual(ALL)
    await sweep()
    await expectDiagram(w, ALL, 'undone')
    expectOverlay(w, [], [], 'end')
  }, 60_000)

  it('S4b the undo while one re-read is on its way, which lands after it', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    const gate = deferred()
    gate.arm(w)
    const pending = (window as any).__projectActive()
    await vi.waitFor(() => expect(gate.waiting.length).toBe(1))
    expect(undoHistory.undo()).toBe(true)
    gate.waiting[0]()
    await pending
    gate.off(w)
    expect(shown(), 'the late render does not take it off').toEqual(ALL)
    await sweep()
    await expectDiagram(w, ALL, 'undone')
    expectOverlay(w, [], [], 'end')
  }, 60_000)

  it('S4c a render from before the cut lands last, then the undo', async () => {
    const w = workspace()
    await open(w)
    const gate = deferred()
    gate.arm(w)
    const old = (window as any).__projectActive()
    await vi.waitFor(() => expect(gate.waiting.length).toBe(1))
    gate.off(w)
    store().removeObjectsFromDiagram(['o-b'])
    gate.waiting[0]()
    await old
    await rereads()
    expect(undoHistory.undo()).toBe(true)
    await sweep()
    await expectDiagram(w, ALL, 'undone')
    expectOverlay(w, [], [], 'end')
  }, 60_000)

  it('S5a a step past the 100th is forgotten and its shape let go, unwritten', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    undoHistory.seal()
    for (let i = 0; i < 99; i++) { store().updateObject('o-a', { description: `v${i}` } as any); undoHistory.seal() }
    await rereads()
    expect(inStore('o-b'), 'the 100th step still holds it').toBe(true)
    store().updateObject('o-a', { description: 'v99' } as any)
    await rereads()
    expect(['o-b', AB.id, BC.id].filter(inStore)).toEqual([])
    await sweep()
    expectOverlay(w, ['o-a'], [], 'end')
  }, 60_000)

  it('S5b a hundred undos, re-read in the middle, bring the shape back', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    undoHistory.seal()
    for (let i = 0; i < 99; i++) { store().updateObject('o-a', { description: `v${i}` } as any); undoHistory.seal() }
    await rereads()
    for (let i = 0; i < 50; i++) undoHistory.undo()
    await rereads()
    for (let i = 0; i < 50; i++) undoHistory.undo()
    await expectDiagram(w, ALL, 'undone')
    expect(store().objects.find((o) => o.id === 'o-a')!.description).toBe('')
    expectOverlay(w, ['o-a'], [], 'end')
    for (let i = 0; i < 100; i++) undoHistory.redo()
    await expectDiagram(w, WITHOUT_B, 'redone')
  }, 60_000)

  it('S6a a switch of diagram with a redo pending', async () => {
    const w = workspace()
    await open(w)
    const { seedObjectForEdit } = await import('./bridge')
    seedObjectForEdit(object('o-e', 900) as any)
    store().addObjectToDiagram('o-e')
    await rereads()
    undoHistory.undo()
    await rereads()
    await goTo(w, ELSEWHERE)
    await sweep()
    await goTo(w, D)
    expect(undoHistory.redo()).toBe(true)
    await expectDiagram(w, { ...ALL, objects: [...ALL.objects, 'o-e'] }, 'redone')
    expectOverlay(w, [], [], 'end')
    expect([...read(w.other).objectIds]).toEqual(['o-a'])
  }, 60_000)

  it('S6b each diagram undoes its own steps; the redo of D survives an edit elsewhere', async () => {
    const w = workspace()
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    undoHistory.undo()
    await rereads()
    await goTo(w, ELSEWHERE)
    store().removeObjectsFromDiagram(['o-a'])
    await rereads()
    await goTo(w, D)
    expect(undoHistory.redo()).toBe(true)
    await expectDiagram(w, WITHOUT_B, 'redone')
    await goTo(w, ELSEWHERE)
    expect(undoHistory.undo()).toBe(true)
    await rereads()
    expect([...read(w.other).objectIds]).toEqual(['o-a'])
    await goTo(w, D)
    expect(undoHistory.undo()).toBe(true)
    await expectDiagram(w, ALL, 'undone')
    expectOverlay(w, [], [], 'end')
  }, 60_000)

  it('S8 a line cut, then a colleague takes its end off the diagram (still in the model)', async () => {
    const w = workspace()
    await open(w)
    store().removeConnectionFromDiagram(AB.id)
    await rereads()
    w.doc.change((doc: any) => {
      doc.objectIds.splice([...doc.objectIds].map(String).indexOf('o-b'), 1)
      doc.connectionIds.splice([...doc.connectionIds].map(String).indexOf(BC.id), 1)
    })
    await rereads()
    undoHistory.undo()
    await rereads()
    expect(listed(w), 'no line without its end').toEqual(WITHOUT_B)
    expect(said.length).toBe(1)
    expectOverlay(w, [], [], 'end')
  }, 60_000)

  const results = new Map<string, unknown>()
  for (const [seed, model] of [[1, false], [2, false], [3, false], [4, true], [5, true], [6, true]] as const) {
    // « with » is compared with the result « without » left: one part for both.
    it.together((it) => { for (const withReads of [false, true]) {
      it(`S7 random sequence ${seed}${model ? ' with model edits' : ''}, ${withReads ? 'with' : 'without'} re-reads and visits`, async () => {
        let state = seed * 7919
        const next = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor((state / 2147483648) * n) }
        const w = workspace()
        await open(w)
        const log: string[] = []
        const touched = new Set<string>()
        for (let i = 0; i < 24; i++) {
          const s = store()
          const diagram = s.diagrams.find((d) => d.id === D)!
          const op = next(model ? 10 : 8)
          const a = next(1000)
          const objects = [...diagram.objectIds].sort()
          const lines = diagram.connectionIds.filter((id) => s.connections.some((c) => c.id === id && c.kind !== 'lower')).sort()
          undoHistory.seal()
          if (op === 0 && objects.length) { log.push(`cut ${objects[a % objects.length]}`); s.removeObjectsFromDiagram([objects[a % objects.length]]) }
          else if (op === 1 && lines.length) { log.push(`cut ${lines[a % lines.length]}`); s.removeConnectionFromDiagram(lines[a % lines.length]) }
          else if (op === 2 || op === 3) log.push(`undo ${undoHistory.undo()}`)
          else if (op === 4) log.push(`redo ${undoHistory.redo()}`)
          else if (op === 5 || op === 6) { if (withReads) await rereads() }
          else if (op === 7) { if (withReads) { await goTo(w, ELSEWHERE); await goTo(w, D) } }
          else if (op === 8 && objects.length) {
            const id = objects[a % objects.length]
            touched.add(id); log.push(`edit ${id}`); s.updateObject(id, { description: `edit ${i}` } as any)
          } else if (op === 9 && objects.length) {
            const id = objects[a % objects.length]
            touched.add(id); for (const c of [AB, BC, GA]) if (c.fromId === id || c.toId === id) touched.add(c.id)
            log.push(`delete ${id}`); s.deleteObject(id)
          }
        }
        await settleWrites()
        if (withReads) await rereads()
        const snapshot = () => ({
          log: [...log], listed: listed(w),
          // An id deleted twice between two writes may be listed twice.
          deleted: [...new Set([...read(w.meta).deletedObjectIds, ...read(w.meta).deletedConnectionIds].map(String))].sort(),
          descriptions: Object.fromEntries(shown().objects.map((id) => [id, store().objects.find((o) => o.id === id)!.description])),
          shown: shown(), said: said.map(([, d]) => d),
        })
        const end = snapshot()
        while (undoHistory.undo()) await pause(0)
        await rereads()
        const all = { end, undone: { listed: listed(w), shown: shown(), deleted: snapshot().deleted } }
        const strays = [...Object.keys(read(w.objectHead).objects), ...Object.keys(read(w.connectionHead).connections)].filter((id) => !touched.has(id))
        expect(strays, `overlay strays after ${log.join(', ')}`).toEqual([])
        expect(log.length, 'void-run guard').toBeGreaterThan(8)
        expect(all.undone, `everything undone after ${log.join(', ')}`).toEqual({ listed: ALL, shown: ALL, deleted: [] })
        if (!withReads) results.set(`${seed}`, all)
        else expect(all, log.join(', ')).toEqual(results.get(`${seed}`))
      }, 90_000)
    } })
  }
})
