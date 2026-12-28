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
 * Boot-from-server: an element put back stays, a deleted one stays
 * deleted. The real bridge; the server is what the documents say. The harness
 * is `bridgeLateUndo.test.ts`'s. The code before this change fails 36 of these 104 cases
 *
 * 1. A tab wrote every tombstone it knew of again at each edit, so it deleted
 *    once more what a colleague or a merged draft had put back.
 * 2. The undo of a deleted line was refused when an end was in the model but
 *    not in the tab's window.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { itInParts } from '../../testing/splitSuite.testkit'
import * as A from '@automerge/automerge'
import { generateAutomergeUrl } from '@automerge/automerge-repo'
import * as repoModule from './repo'
import * as durableSyncModule from './durableSync'
import { repo } from './repo'
import { pendingEntityIntents } from './entityIntents'
import { diagramMemberIntents } from './diagramMemberIntents'
import { OVERLAY_COMPACTION_CLEAR_MESSAGE } from './overlayClearRescue'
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

// Too slow for one file: its tests run in 5, this one and its `.part` siblings
// (src/testing/splitSuite.testkit.ts).
const it = itInParts(5, import.meta.url)

vi.mock('../api/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/http')>(),
  apiFetch: vi.fn(async () => { throw new TypeError('Failed to fetch') }),
  workspaceApiFetch: vi.fn(async () => { throw new TypeError('Failed to fetch') }),
}))
const reads = vi.hoisted(() => ({
  fetchDiagramListPage: vi.fn(),
  fetchDiagramMeta: vi.fn(),
  fetchDiagramRender: vi.fn(),
  readCachedDiagramRender: vi.fn(),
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
  readCachedDiagramRender: reads.readCachedDiagramRender,
}))

const REF: WorkspaceRef = { landscapeId: 'default', versionId: 'current' }
const D = 'dg-open'
const ELSEWHERE = 'dg-elsewhere'
const at = (x: number) => ({ position: { x, y: 40 }, size: { width: 200, height: 100 } })
const object = (id: string, x: number) => ({
  id, type: 'system', name: `Name of ${id}`, description: '', ...at(x), tagAssignments: {}, tagOrder: [],
})
const AB = { id: 'k-ab', fromId: 'o-a', toId: 'o-b', label: 'a to b' }
const BC = { id: 'k-bc', fromId: 'o-b', toId: 'o-c', label: 'b to c' }
/** Its end o-e is in the model, on no diagram of the window. */
const CE = { id: 'k-ce', fromId: 'o-c', toId: 'o-e', label: 'c to e' }
const GA = { id: 'k-ga', fromId: 'g-1', fromType: 'group', toId: 'o-a', label: 'group to a' }

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const read = (handle: { doc(): unknown }) => handle.doc() as any
const store = () => useModelStore.getState()

/** D draws a, b, c, the group and their three lines; e is in the model only. */
function workspace({ summary = false, dead = [] as string[] } = {}) {
  const objectBase = repo.create<any>({
    objects: { 'o-a': object('o-a', 0), 'o-b': object('o-b', 300), 'o-c': object('o-c', 600), 'o-e': object('o-e', 900) },
  })
  const connectionBase = repo.create<any>({ connections: { [AB.id]: { ...AB }, [BC.id]: { ...BC }, [GA.id]: { ...GA }, [CE.id]: { ...CE } } })
  const objectHead = repo.create<any>({ objects: {}, writeHeadVersion: 1 })
  const connectionHead = repo.create<any>({ connections: {}, writeHeadVersion: 1 })
  const meta = repo.create<ModelMeta>({
    objectShardUrls: [objectBase.url], connectionShardUrls: [connectionBase.url],
    editsOverlayWriteHeadVersion: OVERLAY_WRITE_HEAD_VERSION,
    editsObjectShardUrl: objectHead.url, editsConnectionShardUrl: connectionHead.url,
    editsObjectShardUrls: [objectHead.url], editsConnectionShardUrls: [connectionHead.url],
    groups: { 'g-1': { id: 'g-1', name: 'Group', objectIds: [], ...at(1200) } },
    domains: {}, tagSnapshots: {}, decisionRecords: {}, deletedObjectIds: dead, deletedConnectionIds: [],
  } as unknown as ModelMeta)
  const drawn = () => ({
    objectIds: ['o-a', 'o-b', 'o-c'], connectionIds: [AB.id, BC.id, GA.id, CE.id], groupIds: ['g-1'],
    layouts: { 'o-a': at(0), 'o-b': at(300), 'o-c': at(600), 'g-1': at(1200) },
    lowerRouting: { [AB.id]: { shape: 'straight', waypoints: [{ x: 250, y: 10 }] } },
  })
  const elsewhere = () => ({ objectIds: ['o-a'], connectionIds: [], groupIds: [], layouts: { 'o-a': at(0) } })
  const doc = repo.create<DiagramDoc>({ id: D, name: 'Open', type: 'context', ...drawn(), comments: {}, flows: {} } as unknown as DiagramDoc)
  const other = repo.create<DiagramDoc>({ id: ELSEWHERE, name: 'Elsewhere', type: 'context', ...elsewhere(), comments: {}, flows: {} } as unknown as DiagramDoc)
  const shard = repo.create<RegistryShard>({ diagrams: {
    [D]: { id: D, name: 'Open', type: 'context', docUrl: doc.url, ...drawn() },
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

async function open(w: Workspace, shown = ['o-a', 'o-b', 'o-c']): Promise<void> {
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
  expect(store().objects.map((o) => o.id).sort(), 'void-run guard: the window is D').toEqual(shown)
}

async function goTo(w: Workspace, id: string): Promise<void> {
  const { getActiveDiagramHandle } = await import('./bridge')
  store().setCurrentDiagram(id)
  await vi.waitFor(() => expect(getActiveDiagramHandle()?.documentId).toBe((id === D ? w.doc : w.other).documentId), { timeout: 5_000 })
  await rereads()
}

/** What a merged draft does on the server: the entity, then its tombstone lifted. */
function mergeRestores(w: Workspace, id: string): void {
  w.objectHead.change((d: any) => { d.objects[id] = { ...object(id, 300), name: 'from the draft' } })
  w.meta.change((d: any) => { d.deletedObjectIds.splice([...d.deletedObjectIds].map(String).indexOf(id), 1) })
}
const inStore = (id: string) => store().connections.some((c) => c.id === id)
const dead = (w: Workspace) => [...read(w.meta).deletedObjectIds].map(String)
const deadLines = (w: Workspace) => [...read(w.meta).deletedConnectionIds].map(String)

describe('an element put back stays (boot-from-server)', () => {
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
    repoModule.activeDocumentShare.beginSession('rc48: next test')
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

  const edits = (w: Workspace) => read(w.objectHead).objects['o-a']?.description
  /** Any edit of the tab, elsewhere: what made it write its tombstones again. */
  async function editsElsewhere(w: Workspace, text = 'something else'): Promise<void> {
    store().updateObject('o-a', { description: text })
    await rereads()
    expect(edits(w), 'void-run guard: the tab still writes').toBe(text)
  }
  const removeAll = (list: string[], id: string) => { for (let i = list.length - 1; i >= 0; i--) if (String(list[i]) === id) list.splice(i, 1) }
  const objectShown = (id: string) => store().objects.some((o) => o.id === id)

  for (const summary of [true, false]) {
    const where = summary ? 'summary' : 'ordinary'
    it(`a merge puts back what this tab deleted (${where})`, async () => {
      const w = workspace({ summary })
      await open(w)
      store().deleteObject('o-b')
      await rereads()
      expect(dead(w), 'void-run guard: the delete is durable').toEqual(['o-b'])
      expect(deadLines(w).sort(), 'void-run guard: its lines too').toEqual([AB.id, BC.id])
      mergeRestores(w, 'o-b')
      w.meta.change((d: any) => removeAll(d.deletedConnectionIds, AB.id))
      w.doc.change((d: any) => { d.objectIds.push('o-b'); d.connectionIds.push(AB.id) })
      await rereads()
      await editsElsewhere(w)
      expect(dead(w), 'nobody deleted it again').toEqual([])
      expect(deadLines(w), 'the line put back stays, the other stays deleted').toEqual([BC.id])
      expect(store().objects.find((o) => o.id === 'o-b')?.name, 'shown again here').toBe('from the draft')
      expect(inStore(AB.id)).toBe(true)
      expect(inStore(BC.id)).toBe(false)
    }, 40_000)

    it(`deleted by somebody else before this tab opened, then put back (${where})`, async () => {
      const w = workspace({ summary, dead: ['o-e'] })
      await open(w)
      const { hasDeleteTombstone } = await import('./bridge')
      expect(hasDeleteTombstone('object', 'o-e')).toBe(true)
      mergeRestores(w, 'o-e')
      expect(hasDeleteTombstone('object', 'o-e'), 'the lists stop hiding it').toBe(false)
      await rereads()
      await editsElsewhere(w)
      expect(dead(w), 'this tab never deleted it').toEqual([])
    }, 40_000)
  }

  it('a diagram put back by a merged draft', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().deleteDiagram(ELSEWHERE)
    await rereads()
    expect([...read(w.meta).deletedDiagramIds].map(String), 'void-run guard: the delete is durable').toEqual([ELSEWHERE])
    w.meta.change((d: any) => removeAll(d.deletedDiagramIds, ELSEWHERE))
    await rereads()
    await editsElsewhere(w)
    expect([...read(w.meta).deletedDiagramIds].map(String)).toEqual([])
    expect(store().deletedDiagramIds, 'the lists stop hiding it').toEqual([])
  }, 40_000)

  /** The server rolled the epoch: a new meta, which `change` makes differ. */
  async function hop(w: Workspace, change: (meta: any) => void): Promise<any> {
    const next = copy(read(w.meta))
    change(next)
    const meta = repo.create<any>({ ...next, modelEpoch: 2, epochPredecessorRef: new A.ImmutableString(w.meta.url) })
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(meta as any)
    w.root.change((d: any) => { d.modelMetaUrl = meta.url })
    const { epochHopProbe } = await import('./bridge')
    await vi.waitFor(async () => expect((await epochHopProbe()).bootedMetaUrl).toBe(meta.url), { timeout: 10_000 })
    return meta
  }
  const rollable = () => {
    const w = workspace({ summary: true })
    w.meta.change((d: any) => { d.modelEpoch = 1 })
    vi.spyOn(durableSyncModule, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
      documents.map(({ documentId }) => ({ documentId, durable: true, forwarded: true, targetHeads: [] })) as any)
    return w
  }

  it('a diagram put back while the epoch rolled', async () => {
    const w = rollable()
    await open(w)
    store().deleteDiagram(ELSEWHERE)
    await rereads()
    expect([...read(w.meta).deletedDiagramIds].map(String), 'void-run guard: the delete is durable').toEqual([ELSEWHERE])
    await vi.waitFor(() => expect(pendingEntityIntents.pending(workspaceRefKey(REF))).toEqual([]), { timeout: 10_000 })
    const next = await hop(w, (meta) => { meta.deletedDiagramIds = [] })
    store().updateObject('o-a', { description: 'after the hop' })
    await rereads()
    expect(read(w.objectHead).objects['o-a']?.description, 'void-run guard: the tab still writes').toBe('after the hop')
    expect([...read({ doc: () => next.doc() }).deletedDiagramIds].map(String)).toEqual([])
    expect(store().deletedDiagramIds).toEqual([])
  }, 60_000)

  it('undone just after the epoch rolled, the new meta still listing the delete', async () => {
    const w = rollable()
    await open(w)
    store().deleteObject('o-b')
    await rereads()
    const next = await hop(w, () => {})
    undoHistory.undo()
    await rereads()
    expect(objectShown('o-b'), 'void-run guard: undone').toBe(true)
    expect([...read(next).deletedObjectIds].map(String)).toEqual([])
    expect([...read(next).deletedConnectionIds].map(String)).toEqual([])
  }, 60_000)

  it('undone after the epoch rolled and folded it away, then deleted by a colleague: stays deleted', async () => {
    const w = rollable()
    await open(w)
    store().deleteObject('o-b')
    await rereads()
    const next = await hop(w, (meta) => { meta.deletedObjectIds = []; meta.deletedConnectionIds = [] })
    undoHistory.undo()
    await rereads()
    expect(objectShown('o-b'), 'void-run guard: undone').toBe(true)
    // The next compaction folds it into the base; then a colleague deletes it.
    w.objectHead.change((d: any) => { delete d.objects['o-b'] })
    next.change((d: any) => { d.deletedObjectIds.push('o-b') })
    store().updateObject('o-a', { description: 'after the hop' })
    await rereads()
    expect(read(w.objectHead).objects['o-a']?.description, 'void-run guard: the tab still writes').toBe('after the hop')
    expect([...read(next).deletedObjectIds].map(String)).toEqual(['o-b'])
  }, 60_000)

  it('after a reload the tab that deleted it does not delete it again', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().deleteObject('o-b')
    await rereads()
    mergeRestores(w, 'o-b')
    const { stopBridge } = await import('./bridge')
    stopBridge()
    store().setCurrentDiagram(null as any)
    useModelStore.setState({ objects: [], connections: [], groups: [], diagrams: [] })
    w.doc.change((d: any) => { d.objectIds.push('o-b') })
    await open(w)
    await editsElsewhere(w)
    expect(dead(w)).toEqual([])
  }, 60_000)

  describe('a real delete stays one', () => {
    it('put back by a merge, then deleted again by a colleague', async () => {
      const w = workspace({ summary: true })
      await open(w)
      store().deleteObject('o-b')
      await rereads()
      mergeRestores(w, 'o-b')
      w.doc.change((d: any) => { d.objectIds.push('o-b') })
      await rereads()
      expect(objectShown('o-b'), 'void-run guard: shown').toBe(true)
      w.meta.change((d: any) => { d.deletedObjectIds.push('o-b') })
      await editsElsewhere(w)
      expect(dead(w)).toEqual(['o-b'])
      await editsElsewhere(w, 'once more')
      expect(dead(w)).toEqual(['o-b'])
      expect(objectShown('o-b')).toBe(false)
    }, 40_000)

    it('put back by a merge, deleted again by a colleague, then undone here: the undo is the last word', async () => {
      for (const folded of [false, true]) {
        const w = workspace({ summary: true })
        await open(w)
        store().deleteObject('o-b')
        await rereads()
        mergeRestores(w, 'o-b')
        w.meta.change((d: any) => { d.deletedConnectionIds = [] })
        w.doc.change((d: any) => { d.objectIds.push('o-b'); d.connectionIds.push(AB.id, BC.id) })
        await rereads()
        expect(objectShown('o-b'), 'void-run guard: put back').toBe(true)
        w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id) })
        await rereads()
        expect(objectShown('o-b'), 'void-run guard: deleted again').toBe(false)
        if (folded) {
          w.objectHead.change((d: any) => { delete d.objects['o-b'] })
          folds(w)
          await rereads()
        }
        undoHistory.undo()
        await rereads()
        expect([objectShown('o-b'), dead(w), deadLines(w), said], `folded: ${folded}`).toEqual([true, [], [], []])
        expect(read(w.objectHead).objects['o-b'], 'written whole').toMatchObject({ id: 'o-b', type: 'system' })
        const { stopBridge } = await import('./bridge')
        stopBridge()
        undoHistory.clear()
      }
    }, 90_000)

    for (const summary of [true, false]) for (const listFirst of [true, false]) {
      it(`undone here, deleted by a colleague, then an edit here before the page redraws: not written back (${summary ? 'summary' : 'ordinary'}, ${listFirst ? 'the list' : 'the entry'} first)`, async () => {
        const w = workspace({ summary })
        await open(w)
        store().deleteObject('o-b')
        await rereads()
        undoHistory.undo()
        await rereads()
        expect(read(w.objectHead).objects['o-b'], 'void-run guard: its entry is in the overlay').toBeDefined()
        expect(read(w.connectionHead).connections[AB.id], 'void-run guard: and its line').toBeDefined()
        // The page cannot read again before the edit below.
        reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
        const list = () => w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id) })
        const entries = () => {
          w.objectHead.change((d: any) => { delete d.objects['o-b'] })
          w.connectionHead.change((d: any) => { delete d.connections[AB.id]; delete d.connections[BC.id] })
        }
        for (const step of listFirst ? [list, entries] : [entries, list]) step()
        expect(objectShown('o-b'), 'void-run guard: still on screen').toBe(true)
        store().updateObject('o-a', { description: 'at once' })
        await settleWrites()
        expect(edits(w), 'void-run guard: written').toBe('at once')
        expect(read(w.objectHead).objects['o-b']).toBeUndefined()
        expect(Object.keys(read(w.connectionHead).connections)).toEqual([])
        expect(dead(w)).toEqual(['o-b'])
      }, 60_000)
    }

    for (const edited of [true, false]) {
      it(`off the diagram here, deleted by a colleague, then a click and an edit before the page redraws: not written back (${edited ? 'edited here before' : 'never edited'})`, async () => {
        const w = workspace()
        await open(w)
        if (edited) {
          store().updateObject('o-b', { description: 'typed here' })
          store().updateConnection(AB.id, { label: 'typed here' })
          await rereads()
        }
        store().removeObjectsFromDiagram(['o-b'])
        await rereads()
        expect(objectShown('o-b') && inStore(AB.id), 'void-run guard: kept for the undo').toBe(true)
        reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
        reads.fetchDurabilityWitness.mockImplementation(() => new Promise(() => {}))
        w.objectHead.change((d: any) => { delete d.objects['o-b'] })
        w.connectionHead.change((d: any) => { delete d.connections[AB.id]; delete d.connections[BC.id] })
        w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id) })
        expect(objectShown('o-b') && inStore(AB.id), 'void-run guard: not redrawn yet').toBe(true)
        useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-a' }] } as any)
        await settleWrites()
        store().updateObject('o-a', { description: 'at once' })
        await settleWrites()
        expect(edits(w), 'void-run guard: written').toBe('at once')
        expect(read(w.objectHead).objects['o-b']).toBeUndefined()
        expect(Object.keys(read(w.connectionHead).connections)).toEqual([])
        expect(dead(w)).toEqual(['o-b'])
      }, 60_000)
    }

    // A tab left hidden: the page does not redraw between the delete and its fold.
    for (const summary of [true, false]) for (const received of [false, true]) {
      it(`off the diagram here, ${received ? "a colleague's value received, " : ''}deleted by a colleague and folded away, then ${received ? '' : 'a click and '}an edit before the page redraws: not written back (${summary ? 'summary' : 'ordinary'})`, async () => {
        const w = workspace({ summary })
        await open(w)
        store().removeObjectsFromDiagram(['o-b'])
        await rereads()
        expect(objectShown('o-b') && inStore(AB.id), 'void-run guard: kept for the undo').toBe(true)
        reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
        reads.fetchDurabilityWitness.mockImplementation(() => new Promise(() => {}))
        if (received) {
          w.objectHead.change((d: any) => { d.objects['o-b'] = { ...object('o-b', 300), description: 'colleague' } })
          w.connectionHead.change((d: any) => { d.connections[AB.id] = { ...AB, label: 'colleague' } })
          expect(store().objects.find((o) => o.id === 'o-b')?.description, 'void-run guard: received').toBe('colleague')
        }
        w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id) })
        w.objectHead.change((d: any) => { delete d.objects['o-b'] })
        w.connectionHead.change((d: any) => { delete d.connections[AB.id]; delete d.connections[BC.id] })
        w.objectBase.change((d: any) => { delete d.objects['o-b'] })
        w.connectionBase.change((d: any) => { delete d.connections[AB.id]; delete d.connections[BC.id] })
        w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b'); for (const id of [AB.id, BC.id]) removeAll(d.deletedConnectionIds, id) })
        expect(objectShown('o-b') && inStore(AB.id), 'void-run guard: not redrawn yet').toBe(true)
        if (!received) useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-a' }] } as any)
        await settleWrites()
        store().updateObject('o-a', { description: 'at once' })
        await settleWrites()
        expect(edits(w), 'void-run guard: written').toBe('at once')
        expect([Object.keys(read(w.objectHead).objects), Object.keys(read(w.connectionHead).connections)]).toEqual([['o-a'], []])
      }, 60_000)
    }

    it('only selected, out of the window, then deleted by a colleague: an edit elsewhere does not write it back', async () => {
      const { seedObjectForEdit, seedConnectionForEdit } = await import('./bridge')
      const w = workspace()
      await open(w)
      await goTo(w, ELSEWHERE)
      useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-e' }, { type: 'connection', id: CE.id }] } as any)
      seedObjectForEdit(object('o-e', 900) as any)
      seedConnectionForEdit({ ...CE } as any)
      await settleWrites()
      reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
      useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-a' }] } as any)
      w.meta.change((d: any) => { d.deletedObjectIds.push('o-e'); d.deletedConnectionIds.push(CE.id) })
      expect(objectShown('o-e') && inStore(CE.id), 'void-run guard: still in the store').toBe(true)
      store().updateObject('o-a', { description: 'at once' })
      await settleWrites()
      expect(edits(w), 'void-run guard: written').toBe('at once')
      expect(Object.keys(read(w.objectHead).objects)).toEqual(['o-a'])
      expect(Object.keys(read(w.connectionHead).connections)).toEqual([])
    }, 60_000)

    // A baseline is only the last value known: the store can give the very same reference back.
    for (const summary of [true, false]) for (const how of ['let go of', 'folded into the base', 'let go of, a colleague\'s value received'] as const) {
      it(`${how}, another value written, then the very entity shown before is put back: written (${summary ? 'summary' : 'ordinary'})`, async () => {
        const { seedObjectForEdit, seedConnectionForEdit } = await import('./bridge')
        const w = workspace({ summary })
        await open(w)
        const letGo = how !== 'folded into the base'
        const [objectId, lineId] = letGo ? ['o-e', CE.id] : ['o-b', AB.id]
        const type = (value: string) => {
          store().updateObject(objectId, { description: value })
          store().updateConnection(lineId, { label: value })
        }
        const written = () => [read(w.objectHead).objects[objectId]?.description, read(w.connectionHead).connections[lineId]?.label]
        if (letGo) {
          await goTo(w, ELSEWHERE)
          useModelStore.setState({ selectedItems: [{ type: 'object', id: objectId }, { type: 'connection', id: lineId }] } as any)
          seedObjectForEdit({ ...object('o-e', 900), description: 'first' } as any)
          seedConnectionForEdit({ ...CE, label: 'first' } as any)
          await settleWrites()
        } else {
          type('first')
          await rereads()
          expect(written(), 'void-run guard: written once').toEqual(['first', 'first'])
        }
        reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
        if (letGo) useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-a' }] } as any)
        else {
          w.objectHead.change((d: any) => { delete d.objects[objectId] })
          w.connectionHead.change((d: any) => { delete d.connections[lineId] })
        }
        await settleWrites()
        const o = store().objects.find((x) => x.id === objectId)!
        const c = store().connections.find((x) => x.id === lineId)!
        expect([o.description, c.label, ...written()], 'void-run guard: shown, not written').toEqual(['first', 'first', undefined, undefined])
        if (how === 'let go of, a colleague\'s value received') {
          w.objectHead.change((d: any) => { d.objects[objectId] = { ...copy(o), description: 'second' } })
          w.connectionHead.change((d: any) => { d.connections[lineId] = { ...copy(c), label: 'second' } })
        } else type('second')
        await settleWrites()
        expect(written(), 'void-run guard: the other value').toEqual(['second', 'second'])
        expect(store().objects.find((x) => x.id === objectId)?.description, 'void-run guard: shown').toBe('second')
        useModelStore.setState((state) => ({
          objects: state.objects.map((x) => (x.id === objectId ? o : x)),
          connections: state.connections.map((x) => (x.id === lineId ? c : x)),
        }))
        await settleWrites()
        expect(written()).toEqual(['first', 'first'])
      }, 60_000)
    }

    for (const summary of [true, false]) {
      it(`only selected, let go of, typed, then undone with the undo history: written (${summary ? 'summary' : 'ordinary'})`, async () => {
        const { seedObjectForEdit, seedConnectionForEdit } = await import('./bridge')
        const w = workspace({ summary })
        await open(w)
        await goTo(w, ELSEWHERE)
        useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-e' }, { type: 'connection', id: CE.id }] } as any)
        seedObjectForEdit({ ...object('o-e', 900), description: 'first' } as any)
        seedConnectionForEdit({ ...CE, label: 'first' } as any)
        await settleWrites()
        reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
        useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-a' }] } as any)
        await settleWrites()
        const written = () => [read(w.objectHead).objects['o-e']?.description, read(w.connectionHead).connections[CE.id]?.label]
        store().updateObject('o-e', { description: 'second' })
        await settleWrites()
        store().updateConnection(CE.id, { label: 'second' })
        await settleWrites()
        expect(written(), 'void-run guard: typed').toEqual(['second', 'second'])
        for (let i = 0; i < 2; i++) { undoHistory.undo(); await settleWrites() }
        expect([store().objects.find((x) => x.id === 'o-e')?.description, store().connections.find((x) => x.id === CE.id)?.label], 'shown').toEqual(['first', 'first'])
        expect(written()).toEqual(['first', 'first'])
      }, 60_000)
    }

    for (const summary of [true, false]) {
      it(`selected, typed and written, deleted by a colleague, let go of before the page redraws: an edit elsewhere does not write it back (${summary ? 'summary' : 'ordinary'})`, async () => {
        const { seedObjectForEdit, seedConnectionForEdit } = await import('./bridge')
        const w = workspace({ summary })
        await open(w)
        await goTo(w, ELSEWHERE)
        useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-e' }, { type: 'connection', id: CE.id }] } as any)
        seedObjectForEdit({ ...object('o-e', 900), description: 'first' } as any)
        seedConnectionForEdit({ ...CE, label: 'first' } as any)
        await settleWrites()
        store().updateObject('o-e', { description: 'typed' })
        store().updateConnection(CE.id, { label: 'typed' })
        await settleWrites()
        undoHistory.clear() // typed on a page that is not the canvas: no step keeps it
        expect([read(w.objectHead).objects['o-e']?.description, read(w.connectionHead).connections[CE.id]?.label], 'void-run guard: written').toEqual(['typed', 'typed'])
        reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
        w.objectHead.change((d: any) => { delete d.objects['o-e'] })
        w.connectionHead.change((d: any) => { delete d.connections[CE.id] })
        w.meta.change((d: any) => { d.deletedObjectIds.push('o-e'); d.deletedConnectionIds.push(CE.id) })
        expect(objectShown('o-e') && inStore(CE.id), 'void-run guard: not redrawn yet').toBe(true)
        useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-a' }] } as any)
        await settleWrites()
        store().updateObject('o-a', { description: 'at once' })
        await settleWrites()
        expect(edits(w), 'void-run guard: written').toBe('at once')
        expect([Object.keys(read(w.objectHead).objects), Object.keys(read(w.connectionHead).connections)]).toEqual([['o-a'], []])
      }, 60_000)

      it(`selected, then a colleague's value received and folded into the base, an edit elsewhere, the page redrawn: that value stays (${summary ? 'summary' : 'ordinary'})`, async () => {
        const { seedObjectForEdit, seedConnectionForEdit } = await import('./bridge')
        const w = workspace({ summary })
        await open(w)
        await goTo(w, ELSEWHERE)
        useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-e' }, { type: 'connection', id: CE.id }] } as any)
        seedObjectForEdit({ ...object('o-e', 900), description: 'first' } as any)
        seedConnectionForEdit({ ...CE, label: 'first' } as any)
        await settleWrites()
        w.objectHead.change((d: any) => { d.objects['o-e'] = { ...object('o-e', 900), description: 'colleague' } })
        w.connectionHead.change((d: any) => { d.connections[CE.id] = { ...CE, label: 'colleague' } })
        await settleWrites()
        const shown = () => [store().objects.find((x) => x.id === 'o-e')?.description, store().connections.find((x) => x.id === CE.id)?.label]
        expect(shown(), 'void-run guard: received').toEqual(['colleague', 'colleague'])
        w.objectHead.change((d: any) => { delete d.objects['o-e'] })
        w.connectionHead.change((d: any) => { delete d.connections[CE.id] })
        store().updateObject('o-a', { description: 'at once' })
        await rereads()
        expect(edits(w), 'void-run guard: written').toBe('at once')
        expect(shown(), 'shown').toEqual(['colleague', 'colleague'])
        store().updateObject('o-e', { technology: 'typed here' } as any)
        store().updateConnection(CE.id, { technology: 'typed here' } as any)
        await settleWrites()
        const [o, c] = [read(w.objectHead).objects['o-e'], read(w.connectionHead).connections[CE.id]]
        expect([o?.technology, c?.technology], 'void-run guard: written').toEqual(['typed here', 'typed here'])
        expect([o?.description, c?.label]).toEqual(['colleague', 'colleague'])
      }, 60_000)

      it(`a colleague's value folded into the base before the page redraws, then taken off the diagram here and undone: that value stays (${summary ? 'summary' : 'ordinary'})`, async () => {
        const w = workspace({ summary })
        await open(w)
        const o = copy(store().objects.find((x) => x.id === 'o-b'))
        const c = copy(store().connections.find((x) => x.id === AB.id))
        w.objectHead.change((d: any) => { d.objects['o-b'] = { ...o, description: 'colleague' } })
        w.connectionHead.change((d: any) => { d.connections[AB.id] = { ...c, label: 'colleague' } })
        w.objectHead.change((d: any) => { delete d.objects['o-b'] })
        w.connectionHead.change((d: any) => { delete d.connections[AB.id] })
        const shown = () => [store().objects.find((x) => x.id === 'o-b')?.description, store().connections.find((x) => x.id === AB.id)?.label]
        expect(shown(), 'void-run guard: received').toEqual(['colleague', 'colleague'])
        // The server says nothing about what the undo keeps.
        reads.fetchDurabilityWitness.mockImplementation(() => new Promise(() => {}))
        store().removeObjectsFromDiagram(['o-b'])
        await rereads()
        expect(objectShown('o-b') && inStore(AB.id), 'void-run guard: kept for the undo').toBe(true)
        expect(shown(), 'kept').toEqual(['colleague', 'colleague'])
        undoHistory.undo()
        await settleWrites()
        store().updateObject('o-b', { technology: 'typed here' } as any)
        store().updateConnection(AB.id, { technology: 'typed here' } as any)
        await settleWrites()
        expect([read(w.objectHead).objects['o-b']?.technology, read(w.connectionHead).connections[AB.id]?.technology], 'void-run guard: written').toEqual(['typed here', 'typed here'])
        expect([read(w.objectHead).objects['o-b']?.description, read(w.connectionHead).connections[AB.id]?.label]).toEqual(['colleague', 'colleague'])
      }, 60_000)
    }

    it('deleted by a colleague, then here before the page redraws, then undone here: written again whole', async () => {
      const w = workspace()
      await open(w)
      store().deleteObject('o-b')
      await rereads()
      undoHistory.undo()
      await rereads()
      expect(read(w.objectHead).objects['o-b'], 'void-run guard: its entry is in the overlay').toBeDefined()
      reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
      w.objectHead.change((d: any) => { delete d.objects['o-b'] })
      w.connectionHead.change((d: any) => { delete d.connections[AB.id]; delete d.connections[BC.id] })
      w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id) })
      store().deleteObject('o-b')
      await settleWrites()
      undoHistory.undo()
      await settleWrites()
      expect(dead(w)).toEqual([])
      expect(deadLines(w)).toEqual([])
      expect(read(w.objectHead).objects['o-b']).toBeDefined()
      expect(Object.keys(read(w.connectionHead).connections).sort()).toEqual([AB.id, BC.id].sort())
    }, 60_000)

    it('put back by a merge, then deleted again here', async () => {
      const w = workspace({ summary: true })
      await open(w)
      store().deleteObject('o-b')
      await rereads()
      mergeRestores(w, 'o-b')
      w.doc.change((d: any) => { d.objectIds.push('o-b') })
      await rereads()
      store().deleteObject('o-b')
      await rereads()
      await editsElsewhere(w)
      expect(dead(w)).toEqual(['o-b'])
      expect(objectShown('o-b')).toBe(false)
    }, 40_000)

    it('deleted here while the lift of an OLDER delete is on its way', async () => {
      const w = workspace({ summary: true })
      await open(w)
      // The server already shows it put back; ModelMeta here still lists it.
      reads.fetchDiagramRender.mockImplementation(async (id: string) => {
        const answer = render(w, id)
        return answer.objects.some((o: any) => o.id === 'o-b') || id !== D ? answer : { ...answer, objects: [...answer.objects, object('o-b', 300)] }
      })
      w.meta.change((d: any) => { d.deletedObjectIds.push('o-b') })
      await rereads()
      expect(objectShown('o-b'), 'void-run guard: still shown').toBe(true)
      const lifted = A.change(A.clone(w.meta.doc() as any), (d: any) => removeAll(d.deletedObjectIds, 'o-b'))
      store().deleteObject('o-b')
      await rereads()
      w.meta.update((d: any) => A.merge(d, lifted as any))
      await editsElsewhere(w)
      expect(dead(w), 'the newer delete outlives the lift').toEqual(['o-b'])
    }, 40_000)

    it('a diagram deleted here and by a colleague, whose delete alone is undone', async () => {
      const w = workspace({ summary: true })
      await open(w)
      const theirs = A.change(A.clone(w.meta.doc() as any), (d: any) => { d.deletedDiagramIds = [ELSEWHERE] })
      const lifted = A.change(A.clone(theirs), (d: any) => removeAll(d.deletedDiagramIds, ELSEWHERE))
      store().deleteDiagram(ELSEWHERE)
      w.meta.update((d: any) => A.merge(d, theirs as any))
      await rereads()
      w.meta.update((d: any) => A.merge(d, lifted as any))
      await editsElsewhere(w)
      expect([...read(w.meta).deletedDiagramIds].map(String)).toEqual([ELSEWHERE])
      expect(store().deletedDiagramIds).toEqual([ELSEWHERE])
    }, 40_000)

    it('an undo before the delete was written does not lift a colleague\'s later delete', async () => {
      const w = workspace({ summary: true })
      await open(w)
      for (const line of [false, true]) {
        const id = line ? AB.id : 'o-b'
        if (line) store().deleteConnection(id); else store().deleteObject(id)
        undoHistory.undo()
      }
      await rereads()
      expect([dead(w), deadLines(w)], 'void-run guard: nothing deleted').toEqual([[], []])
      expect(objectShown('o-b') && inStore(AB.id), 'void-run guard: both undone').toBe(true)
      w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id) })
      await editsElsewhere(w)
      expect(dead(w)).toEqual(['o-b'])
      expect(deadLines(w)).toEqual([AB.id])
    }, 40_000)

    it('deleted, undone, deleted again', async () => {
      const w = workspace({ summary: true })
      await open(w)
      store().deleteObject('o-b')
      await rereads()
      undoHistory.undo()
      await rereads()
      expect(dead(w)).toEqual([])
      undoHistory.redo()
      await rereads()
      await editsElsewhere(w)
      expect(dead(w)).toEqual(['o-b'])
    }, 40_000)

    it('deleted from a list, out of the window', async () => {
      const w = workspace({ summary: true })
      await open(w)
      const { tombstoneObjectOffWindow, tombstoneConnectionOffWindow } = await import('./bridge')
      tombstoneObjectOffWindow('o-e')
      tombstoneConnectionOffWindow('k-far')
      await rereads()
      expect([dead(w), deadLines(w)]).toEqual([['o-e'], ['k-far']])
      mergeRestores(w, 'o-e')
      w.meta.change((d: any) => removeAll(d.deletedConnectionIds, 'k-far'))
      await editsElsewhere(w)
      expect([dead(w), deadLines(w)], 'put back: stays').toEqual([[], []])
    }, 40_000)

    it('the compaction folds it away: nobody lists it again', async () => {
      const w = workspace({ summary: true })
      await open(w)
      store().deleteObject('o-b')
      await rereads()
      w.objectBase.change((d: any) => { delete d.objects['o-b'] })
      w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b') })
      await editsElsewhere(w)
      expect(dead(w)).toEqual([])
      expect(read(w.objectHead).objects['o-b'], 'not written back').toBeUndefined()
      expect(objectShown('o-b')).toBe(false)
    }, 40_000)
  })

  it('an undo right after a merge put the object back keeps what the merge wrote', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().deleteObject('o-b')
    await rereads()
    mergeRestores(w, 'o-b')
    undoHistory.undo()
    await rereads()
    expect(dead(w)).toEqual([])
    expect(read(w.objectHead).objects['o-b'].name).toBe('from the draft')
  }, 40_000)

  /** The compaction: the entities leave every document, then the list. */
  const folds = (w: Workspace, meta: any = w.meta) => {
    w.objectBase.change((d: any) => { delete d.objects['o-b'] })
    w.connectionBase.change((d: any) => { for (const line of [AB, BC]) delete d.connections[line.id] })
    meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b'); for (const line of [AB, BC]) removeAll(d.deletedConnectionIds, line.id) })
  }
  /** Offline, the page draws the copy it kept, older than the delete. */
  const offlineWith = (kept: any) => {
    reads.fetchDiagramRender.mockImplementation(async () => { throw new TypeError('Failed to fetch') })
    reads.readCachedDiagramRender.mockImplementation(async (id: string) => (id === D ? copy(kept) : undefined))
  }
  for (const summary of [true, false]) for (const by of ['this tab', 'a colleague'] as const) for (const roll of summary ? [false, true] : [false]) {
    for (const offline of [false, true]) {
      it(`folded away, not put back: neither shown nor written (${summary ? 'summary' : 'ordinary'}, deleted by ${by}${roll ? ', the epoch rolled' : ''}, ${offline ? 'offline' : 'online'})`, async () => {
        const w = roll ? rollable() : workspace({ summary })
        await open(w)
        const kept = render(w, D)
        // Named by the history: the undo hold may keep it in the store.
        store().updateObject('o-b', { description: 'edited here first' })
        await rereads()
        if (by === 'this tab') store().deleteObject('o-b')
        else {
          w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id) })
          w.doc.change((d: any) => { removeAll(d.objectIds, 'o-b'); removeAll(d.connectionIds, AB.id); removeAll(d.connectionIds, BC.id) })
        }
        await rereads()
        expect(dead(w), 'void-run guard: the delete is durable').toEqual(['o-b'])
        if (offline) offlineWith(kept)
        w.objectHead.change((d: any) => { delete d.objects['o-b'] })
        let meta: any = w.meta
        if (roll) {
          await vi.waitFor(() => expect(pendingEntityIntents.pending(workspaceRefKey(REF))).toEqual([]), { timeout: 10_000 })
          meta = await hop(w, (next) => { next.deletedObjectIds = []; next.deletedConnectionIds = [] })
        }
        folds(w, meta)
        await rereads()
        await editsElsewhere(w)
        expect(objectShown('o-b'), 'not shown').toBe(false)
        expect([inStore(AB.id), inStore(BC.id)]).toEqual([false, false])
        expect(read(w.objectHead).objects['o-b'], 'not written').toBeUndefined()
        expect([...read(meta).deletedObjectIds].map(String), 'nor listed again').toEqual([])
      }, 60_000)
    }
  }

  it('put back, then folded into the base while the tab was offline: shown once the server answers', async () => {
    const w = workspace({ summary: true })
    await open(w)
    const kept = render(w, D)
    store().deleteObject('o-b')
    await rereads()
    offlineWith(kept)
    w.meta.change((d: any) => removeAll(d.deletedObjectIds, 'o-b'))
    w.doc.change((d: any) => { d.objectIds.push('o-b') })
    await rereads()
    expect(objectShown('o-b'), 'offline: nothing proves it is back').toBe(false)
    reads.fetchDiagramRender.mockImplementation(async (id: string) => render(w, id))
    await rereads()
    expect(objectShown('o-b')).toBe(true)
    offlineWith(render(w, D))
    await rereads()
    expect(objectShown('o-b'), 'and stays, offline again').toBe(true)
  }, 60_000)

  it('taken off the diagram here, deleted and put back by a colleague, then folded: the undo draws it again', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.meta.change((d: any) => { d.deletedObjectIds.push('o-b') })
    await rereads()
    mergeRestores(w, 'o-b')
    await rereads()
    w.objectBase.change((d: any) => { d.objects['o-b'] = { ...object('o-b', 300), name: 'from the draft' } })
    w.objectHead.change((d: any) => { delete d.objects['o-b'] })
    await rereads()
    undoHistory.undo()
    await rereads()
    expect(said).toEqual([])
    expect(store().objects.find((o) => o.id === 'o-b')?.name).toBe('from the draft')
    expect([...read(w.doc).objectIds].map(String)).toContain('o-b')
  }, 60_000)

  // A tab left hidden: the delete, the put-back and the fold all come before the page redraws.
  for (const summary of [true, false]) for (const order of ['the entry first', 'the list first'] as const) {
    it(`taken off the diagram here, deleted, put back (${order}) and folded by others before the page read again: the undo draws it again (${summary ? 'summary' : 'ordinary'})`, async () => {
      const w = workspace({ summary })
      await open(w)
      store().removeObjectsFromDiagram(['o-b'])
      await rereads()
      expect(objectShown('o-b') && inStore(AB.id), 'void-run guard: kept for the undo').toBe(true)
      w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id) })
      const back = { ...object('o-b', 300), name: 'put back' }
      const lineBack = { ...AB, label: 'put back' }
      const entries = () => {
        w.objectHead.change((d: any) => { d.objects['o-b'] = back })
        w.connectionHead.change((d: any) => { d.connections[AB.id] = lineBack; d.connections[BC.id] = { ...BC } })
      }
      const lifts = () => w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b'); for (const id of [AB.id, BC.id]) removeAll(d.deletedConnectionIds, id) })
      for (const step of order === 'the entry first' ? [entries, lifts] : [lifts, entries]) step()
      w.objectBase.change((d: any) => { d.objects['o-b'] = back })
      w.connectionBase.change((d: any) => { d.connections[AB.id] = lineBack })
      w.objectHead.change((d: any) => { delete d.objects['o-b'] })
      w.connectionHead.change((d: any) => { delete d.connections[AB.id]; delete d.connections[BC.id] })
      await rereads()
      expect(objectShown('o-b') && inStore(AB.id), 'still kept').toBe(true)
      undoHistory.undo()
      await rereads()
      expect(said).toEqual([])
      expect([store().objects.find((o) => o.id === 'o-b')?.name, store().connections.find((c) => c.id === AB.id)?.label]).toEqual(['put back', 'put back'])
      expect([...read(w.doc).objectIds].map(String)).toContain('o-b')
      expect([dead(w), deadLines(w)]).toEqual([[], []])
    }, 60_000)
  }

  // The two moments the tab learns of the put-back otherwise than by a change of an open document.
  for (const by of ['a new write head', 'a new epoch'] as const) {
    it(`taken off the diagram here, deleted, put back by ${by} and folded by others before the page read again: the undo draws it again`, async () => {
      const w = rollable()
      await open(w)
      store().removeObjectsFromDiagram(['o-b'])
      await rereads()
      expect(objectShown('o-b') && inStore(AB.id), 'void-run guard: kept for the undo').toBe(true)
      const answer = reads.fetchDiagramRender.getMockImplementation()!
      reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
      w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id) })
      const back = { ...object('o-b', 300), name: 'put back' }
      const lineBack = { ...AB, label: 'put back' }
      const lifts = (d: any) => { removeAll(d.deletedObjectIds, 'o-b'); for (const id of [AB.id, BC.id]) removeAll(d.deletedConnectionIds, id) }
      if (by === 'a new epoch') {
        w.objectHead.change((d: any) => { d.objects['o-b'] = back })
        w.connectionHead.change((d: any) => { d.connections[AB.id] = lineBack; d.connections[BC.id] = { ...BC } })
        w.meta = await hop(w, lifts)
      } else {
        w.objectHead = repo.create<any>({ objects: { 'o-b': back }, writeHeadVersion: 1 })
        w.connectionHead = repo.create<any>({ connections: { [AB.id]: lineBack, [BC.id]: { ...BC } }, writeHeadVersion: 1 })
        w.meta.change((d: any) => {
          lifts(d)
          d.editsObjectShardUrl = w.objectHead.url; d.editsObjectShardUrls = [w.objectHead.url]
          d.editsConnectionShardUrl = w.connectionHead.url; d.editsConnectionShardUrls = [w.connectionHead.url]
        })
      }
      await settleWrites()
      w.objectBase.change((d: any) => { d.objects['o-b'] = back })
      w.connectionBase.change((d: any) => { d.connections[AB.id] = lineBack; d.connections[BC.id] = { ...BC } })
      w.objectHead.change((d: any) => { delete d.objects['o-b'] })
      w.connectionHead.change((d: any) => { delete d.connections[AB.id]; delete d.connections[BC.id] })
      reads.fetchDiagramRender.mockImplementation(answer)
      await rereads()
      expect(objectShown('o-b') && inStore(AB.id), 'still kept').toBe(true)
      undoHistory.undo()
      await rereads()
      expect(said).toEqual([])
      expect([...read(w.doc).objectIds].map(String)).toContain('o-b')
      expect([dead(w), deadLines(w)]).toEqual([[], []])
    }, 60_000)
  }

  // A tab left hidden, or a server that does not answer: what the tab deleted itself is known gone.
  for (const summary of [true, false]) for (const what of ['an object and its lines', 'a line'] as const) {
    it(`deleted here, folded away before the page read again, the server silent, then undone here: written again whole (${what}, ${summary ? 'summary' : 'ordinary'})`, async () => {
      const w = workspace({ summary })
      await open(w)
      const answer = reads.fetchDiagramRender.getMockImplementation()!
      reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
      reads.fetchDurabilityWitness.mockRejectedValue(new TypeError('Failed to fetch'))
      const object = what !== 'a line'
      if (object) store().deleteObject('o-b'); else store().deleteConnection(AB.id)
      await settleWrites()
      expect([dead(w), deadLines(w).sort()], 'void-run guard: the delete is written').toEqual(object ? [['o-b'], [AB.id, BC.id]] : [[], [AB.id]])
      w.objectBase.change((d: any) => { if (object) delete d.objects['o-b'] })
      w.connectionBase.change((d: any) => { delete d.connections[AB.id]; if (object) delete d.connections[BC.id] })
      w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b'); for (const id of [AB.id, BC.id]) removeAll(d.deletedConnectionIds, id) })
      reads.fetchDiagramRender.mockImplementation(answer)
      await rereads()
      undoHistory.undo()
      await rereads()
      expect(said).toEqual([])
      expect(Object.keys(read(w.connectionHead).connections).sort()).toEqual(object ? [AB.id, BC.id] : [AB.id])
      expect(Object.keys(read(w.objectHead).objects)).toEqual(object ? ['o-b'] : [])
      expect(objectShown('o-b') && inStore(AB.id)).toBe(true)
    }, 60_000)
  }

  for (const summary of [true, false]) for (const by of ['here', 'before this tab opened'] as const) {
    it(`deleted ${by}, put back by a colleague and folded, then edited here out of the window and folded again: the edit can be undone (${summary ? 'summary' : 'ordinary'})`, async () => {
      const { seedObjectForEdit, seedConnectionForEdit, tombstoneObjectOffWindow, tombstoneConnectionOffWindow } = await import('./bridge')
      const w = workspace({ summary, dead: by === 'here' ? [] : ['o-e'] })
      if (by !== 'here') w.meta.change((d: any) => { d.deletedConnectionIds.push(CE.id) })
      await open(w)
      await goTo(w, ELSEWHERE)
      if (by === 'here') { tombstoneObjectOffWindow('o-e'); tombstoneConnectionOffWindow(CE.id); await settleWrites() }
      expect([dead(w), deadLines(w)], 'void-run guard: listed').toEqual([['o-e'], [CE.id]])
      const folds = () => {
        const entity = copy(read(w.objectHead).objects['o-e']); const line = copy(read(w.connectionHead).connections[CE.id])
        w.objectBase.change((d: any) => { d.objects['o-e'] = entity })
        w.connectionBase.change((d: any) => { d.connections[CE.id] = line })
        w.objectHead.change((d: any) => { delete d.objects['o-e'] })
        w.connectionHead.change((d: any) => { delete d.connections[CE.id] })
      }
      w.objectHead.change((d: any) => { d.objects['o-e'] = object('o-e', 900) })
      w.connectionHead.change((d: any) => { d.connections[CE.id] = { ...CE } })
      w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-e'); removeAll(d.deletedConnectionIds, CE.id) })
      folds()
      useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-e' }, { type: 'connection', id: CE.id }] } as any)
      seedObjectForEdit(object('o-e', 900) as any)
      seedConnectionForEdit({ ...CE } as any)
      await settleWrites()
      store().updateObject('o-e', { description: 'typed' })
      store().updateConnection(CE.id, { label: 'typed' })
      await settleWrites()
      expect(read(w.objectHead).objects['o-e']?.description, 'void-run guard: written').toBe('typed')
      folds()
      await rereads()
      undoHistory.undo()
      undoHistory.undo()
      await rereads()
      expect(said).toEqual([])
      expect(read(w.objectHead).objects['o-e']?.description).toBe('')
      expect(read(w.connectionHead).connections[CE.id]?.label).toBe(CE.label)
    }, 60_000)
  }

  // The undo hold's rule: it lets go on the server's word, never on a guess.
  it('taken off the diagram here, deleted by a colleague and folded away, the server silent: nothing written back, gone after a reload', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    reads.fetchDurabilityWitness.mockRejectedValue(new TypeError('Failed to fetch'))
    w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id) })
    folds(w)
    await rereads()
    undoHistory.undo()
    await rereads()
    expect(objectShown('o-b'), 'still held').toBe(true)
    await editsElsewhere(w)
    expect(read(w.objectHead).objects['o-b'], 'not written back').toBeUndefined()
    reads.fetchDurabilityWitness.mockImplementation(async (_journal: unknown, objects: string[], connections: string[]) => witness(w, objects, connections))
    await editsElsewhere(w, 'once more')
    expect(read(w.objectHead).objects['o-b'], 'nor later').toBeUndefined()
    const { stopBridge } = await import('./bridge')
    stopBridge()
    undoHistory.clear()
    useModelStore.setState({ objects: [], connections: [], groups: [], diagrams: [], currentDiagramId: null } as any)
    await open(w, ['o-a', 'o-c'])
  }, 60_000)

  it('the list of deletes is a new array each time it changes (the cache of `isListed`)', () => {
    const handle = repo.create<any>({ ids: ['x', 'y'] })
    const lists = [read(handle).ids]
    handle.change((d: any) => { d.ids.push('z') })
    lists.push(read(handle).ids)
    handle.change((d: any) => { d.ids.splice(0, 1) })
    lists.push(read(handle).ids)
    const theirs = A.change(A.clone(read(handle)), (d: any) => { d.ids.push('w') })
    handle.update((d: any) => A.merge(d, theirs))
    lists.push(read(handle).ids)
    expect(new Set(lists).size).toBe(4)
    expect(lists.map((ids) => [...ids].join(''))).toEqual(['xy', 'xyz', 'yz', 'yzw'])
  })

  it('undone here while the write head cannot be read: still shown, its write waiting', async () => {
    const w = workspace({ summary: true })
    await open(w)
    const kept = render(w, D)
    const unread = generateAutomergeUrl()
    w.meta.change((d: any) => { d.editsObjectShardUrl = unread; d.editsObjectShardUrls.push(unread) })
    await rereads()
    store().deleteObject('o-b')
    await rereads()
    expect(dead(w), 'void-run guard: the delete is written').toEqual(['o-b'])
    offlineWith(kept)
    undoHistory.undo()
    await rereads()
    expect(dead(w)).toEqual([])
    expect(read(w.objectHead).objects['o-b'], 'void-run guard: not written').toBeUndefined()
    expect(objectShown('o-b')).toBe(true)
  }, 60_000)

  for (const renamed of [true, false]) {
    it(`deleted here, put back by a colleague (${renamed ? 'changed' : 'untouched'}), undone here before the server confirmed the delete: a reload does not replay it`, async () => {
      const w = workspace({ summary: true })
      await open(w)
      vi.spyOn(repo, 'flush').mockRejectedValue(new Error('disk busy'))
      reads.fetchDurabilityWitness.mockRejectedValue(new TypeError('Failed to fetch'))
      store().deleteObject('o-b')
      await rereads()
      expect(dead(w), 'void-run guard: written').toEqual(['o-b'])
      w.objectHead.change((d: any) => { d.objects['o-b'] = { ...object('o-b', 300), ...(renamed ? { name: 'put back' } : {}) } })
      w.meta.change((d: any) => removeAll(d.deletedObjectIds, 'o-b'))
      await rereads()
      undoHistory.undo()
      await rereads()
      expect([dead(w), objectShown('o-b'), inStore(AB.id)], 'void-run guard: undone').toEqual([[], true, true])
      expect(pendingEntityIntents.pending(workspaceRefKey(REF)).some(({ op, id }) => op === 'delete' && id === 'o-b'), 'void-run guard: the delete still journaled').toBe(true)
      const journal = copy(pendingEntityIntents.serialize(workspaceRefKey(REF)))
      const { stopBridge, startBridge } = await import('./bridge')
      stopBridge()
      pendingEntityIntents.__forgetInMemoryForTest(workspaceRefKey(REF))
      __setWorkspaceKvBaseForTest(createMemoryKvStore())
      pendingEntityIntents.hydrate(workspaceRefKey(REF), journal)
      store().setCurrentDiagram(null as any)
      useModelStore.setState({ objects: [], connections: [], groups: [], diagrams: [], pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [] })
      await startBridge(REF)
      await goTo(w, D)
      await rereads()
      expect([dead(w), objectShown('o-b')]).toEqual([[], true])
    }, 60_000)
  }

  it('put back, then edited here in an overlay entry the compaction clears: the edit stays owed', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().deleteObject('o-b')
    await rereads()
    mergeRestores(w, 'o-b')
    w.doc.change((d: any) => { d.objectIds.push('o-b') })
    await rereads()
    const cleared = A.change(A.clone(w.objectHead.doc() as any), { message: OVERLAY_COMPACTION_CLEAR_MESSAGE }, (d: any) => { delete d.objects['o-b'] })
    store().updateObject('o-b', { description: 'typed offline' })
    await rereads()
    expect(read(w.objectHead).objects['o-b']?.description, 'void-run guard: written').toBe('typed offline')
    w.objectHead.update((d: any) => A.merge(d, cleared as any))
    expect(read(w.objectHead).objects['o-b'], 'void-run guard: cleared').toBeUndefined()
    await settleWrites()
    const { epochHopProbe } = await import('./bridge')
    expect((await epochHopProbe()).overlayRescuesPending).toBe(1)
  }, 60_000)

  // The tab saw the delete, then neither the overlay nor an answer of the server says it was
  // put back: `goneFromModel` still says gone. What the user does to it is written all the same.
  for (const summary of [true, false]) {
    for (const gesture of ['typed', 'typed and undone', 'typed, then the very entity shown before', 'typed, the page closed before the write', 'nothing, the page reloaded'] as const) {
      it(`deleted, put back and folded by others, unseen in any answer, an edit elsewhere, then here: ${gesture} (${summary ? 'summary' : 'ordinary'})`, async () => {
        const w = workspace({ summary })
        await open(w)
        const { stopBridge, startBridge } = await import('./bridge')
        // No answer of the server until the reload.
        reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
        reads.fetchDurabilityWitness.mockImplementation(() => new Promise(() => {}))
        w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id) })
        const back = { ...object('o-b', 300), description: 'put back' }
        const lineBack = { ...AB, label: 'put back' }
        w.objectHead.change((d: any) => { d.objects['o-b'] = back })
        w.connectionHead.change((d: any) => { d.connections[AB.id] = lineBack })
        w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b'); for (const id of [AB.id, BC.id]) removeAll(d.deletedConnectionIds, id) })
        const shown = () => [store().objects.find((x) => x.id === 'o-b')?.description, store().connections.find((x) => x.id === AB.id)?.label]
        expect(shown(), 'void-run guard: received').toEqual(['put back', 'put back'])
        w.objectBase.change((d: any) => { d.objects['o-b'] = back })
        w.connectionBase.change((d: any) => { d.connections[AB.id] = lineBack })
        w.objectHead.change((d: any) => { delete d.objects['o-b'] })
        w.connectionHead.change((d: any) => { delete d.connections[AB.id] })
        store().updateObject('o-a', { description: 'at once' })
        await settleWrites()
        expect(edits(w), 'void-run guard: written').toBe('at once')
        expect(shown(), 'void-run guard: still on screen').toEqual(['put back', 'put back'])
        const o = store().objects.find((x) => x.id === 'o-b')!
        const c = store().connections.find((x) => x.id === AB.id)!
        const type = () => {
          store().updateObject('o-b', { description: 'typed' })
          store().updateConnection(AB.id, { label: 'typed' })
        }
        const model = () => {
          const served = render(w, D)
          return [served.objects.find((x: any) => x.id === 'o-b')?.description, served.connections.find((x: any) => x.id === AB.id)?.label]
        }
        let want = 'typed'
        if (gesture === 'typed, the page closed before the write') {
          const killed = [w.meta, w.doc, w.objectHead, w.connectionHead].map((handle) => vi.spyOn(handle as any, 'change').mockImplementation(() => undefined))
          type()
          const journal = copy(pendingEntityIntents.serialize(workspaceRefKey(REF)))
          stopBridge()
          for (const spy of killed) spy.mockRestore()
          expect(model(), 'void-run guard: never written').toEqual(['put back', 'put back'])
          pendingEntityIntents.__forgetInMemoryForTest(workspaceRefKey(REF))
          __setWorkspaceKvBaseForTest(createMemoryKvStore())
          pendingEntityIntents.hydrate(workspaceRefKey(REF), journal)
        } else if (gesture === 'nothing, the page reloaded') {
          want = 'put back'
          stopBridge()
        } else {
          type()
          await settleWrites()
          expect(model(), 'typed').toEqual(['typed', 'typed'])
          if (gesture !== 'typed') {
            want = 'put back'
            if (gesture === 'typed and undone') for (let i = 0; i < 2 && shown().includes('typed'); i++) { undoHistory.undo(); await settleWrites() }
            else useModelStore.setState((state) => ({
              objects: state.objects.map((x) => (x.id === 'o-b' ? o : x)),
              connections: state.connections.map((x) => (x.id === AB.id ? c : x)),
            }))
            await settleWrites()
            expect(shown(), 'void-run guard: back on screen').toEqual(['put back', 'put back'])
          }
          expect(model(), 'before the reload').toEqual([want, want])
          stopBridge()
        }
        // The page is loaded again and the server answers.
        reads.fetchDiagramRender.mockImplementation(async (id: string) => render(w, id))
        reads.fetchDurabilityWitness.mockImplementation(async (_journal: unknown, objects: string[], connections: string[]) => witness(w, objects, connections))
        store().setCurrentDiagram(null as any)
        useModelStore.setState({ objects: [], connections: [], groups: [], diagrams: [], pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [] })
        await startBridge(REF)
        await goTo(w, D)
        await rereads()
        expect(shown(), 'after the reload').toEqual([want, want])
        expect(model(), 'the model').toEqual([want, want])
        expect([dead(w), deadLines(w)]).toEqual([[], []])
      }, 60_000)
    }
  }

  for (const summary of [true, false]) {
    it(`typed offline in overlay entries the compaction clears, then an edit elsewhere, the page redrawn: still shown, written again (${summary ? 'summary' : 'ordinary'})`, async () => {
      const w = workspace({ summary })
      await open(w)
      const type = (value: string) => {
        store().updateObject('o-b', { description: value })
        store().updateConnection(AB.id, { label: value })
      }
      type('typed before')
      await rereads()
      const clear = (handle: any, collection: string, id: string) => A.change(A.clone(handle.doc()), { message: OVERLAY_COMPACTION_CLEAR_MESSAGE }, (d: any) => { delete d[collection][id] })
      const cleared = [clear(w.objectHead, 'objects', 'o-b'), clear(w.connectionHead, 'connections', AB.id)]
      type('typed offline')
      await rereads()
      const written = () => [read(w.objectHead).objects['o-b']?.description, read(w.connectionHead).connections[AB.id]?.label]
      expect(written(), 'void-run guard: written').toEqual(['typed offline', 'typed offline'])
      w.objectHead.update((d: any) => A.merge(d, cleared[0] as any))
      w.connectionHead.update((d: any) => A.merge(d, cleared[1] as any))
      expect(written(), 'void-run guard: cleared').toEqual([undefined, undefined])
      const { epochHopProbe } = await import('./bridge')
      expect((await epochHopProbe()).overlayRescuesPending, 'void-run guard: owed').toBe(2)
      await editsElsewhere(w)
      await rereads()
      expect(written()).toEqual(['typed offline', 'typed offline'])
      expect([store().objects.find((x) => x.id === 'o-b')?.description, store().connections.find((x) => x.id === AB.id)?.label]).toEqual(['typed offline', 'typed offline'])
    }, 60_000)
  }

  for (const deleteFirst of [true, false]) {
    it(`deleted again while put back elsewhere, ${deleteFirst ? 'the delete' : 'the lift'} arriving first: deleted for the deleter and for a third tab`, async () => {
      for (const here of [true, false]) {
        const w = workspace({ summary: true, dead: ['o-b'] })
        await open(w, ['o-a', 'o-c'])
        const start = A.clone(w.meta.doc() as any)
        const lifted = A.change(A.clone(start as any), (d: any) => removeAll(d.deletedObjectIds, 'o-b'))
        const again = A.change(A.clone(start as any), (d: any) => { d.deletedObjectIds.push('o-b') })
        w.objectHead.change((d: any) => { d.objects['o-b'] = { ...object('o-b', 300), name: 'put back' } })
        const { tombstoneObjectOffWindow } = await import('./bridge')
        const deletes = () => { if (here && objectShown('o-b')) store().deleteObject('o-b'); else if (here) tombstoneObjectOffWindow('o-b'); else w.meta.update((d: any) => A.merge(d, again as any)) }
        const lifts = () => w.meta.update((d: any) => A.merge(d, lifted as any))
        for (const step of deleteFirst ? [deletes, lifts] : [lifts, deletes]) { step(); await rereads() }
        await editsElsewhere(w)
        expect(dead(w), here ? 'the deleter' : 'a third tab').toEqual(['o-b'])
        expect(objectShown('o-b')).toBe(false)
        const { stopBridge } = await import('./bridge')
        stopBridge()
      }
    }, 90_000)
  }

  for (const renamed of [false, true]) {
    it(`deleted offline, the tab closed before the write, a colleague having deleted and put it back meanwhile: ${renamed ? 'changed, the user is asked' : 'untouched, deleted'}`, async () => {
      const w = workspace({ summary: true })
      await open(w)
      const { stopBridge, startBridge } = await import('./bridge')
      // The tab dies between the journal and the document: the journal as it
      // stands before the write, and documents that never get one.
      const killed = [w.meta, w.doc, w.objectHead, w.connectionHead].map((handle) => vi.spyOn(handle as any, 'change').mockImplementation(() => undefined))
      store().deleteObject('o-b')
      const journal = copy(pendingEntityIntents.serialize(workspaceRefKey(REF)))
      stopBridge()
      for (const spy of killed) spy.mockRestore()
      pendingEntityIntents.__forgetInMemoryForTest(workspaceRefKey(REF))
      __setWorkspaceKvBaseForTest(createMemoryKvStore())
      pendingEntityIntents.hydrate(workspaceRefKey(REF), journal)
      expect(dead(w), 'void-run guard: never written').toEqual([])
      expect(pendingEntityIntents.pending(workspaceRefKey(REF)).some(({ op, id }) => op === 'delete' && id === 'o-b'), 'void-run guard: journaled').toBe(true)
      w.meta.change((d: any) => { d.deletedObjectIds.push('o-b') })
      w.objectHead.change((d: any) => { d.objects['o-b'] = { ...object('o-b', 300), ...(renamed ? { name: 'put back' } : {}) } })
      w.meta.change((d: any) => removeAll(d.deletedObjectIds, 'o-b'))
      store().setCurrentDiagram(null as any)
      useModelStore.setState({ objects: [], connections: [], groups: [], diagrams: [], pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [] })
      await startBridge(REF)
      await goTo(w, D)
      await rereads()
      const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
      const asked = useEpochOverridesStore.getState().rows.map(({ entityId, reason }) => [entityId, reason])
      // Untouched, the delete the user made and never saw saved is replayed.
      // Changed since, it would take a colleague's work: the user is asked.
      expect([dead(w), objectShown('o-b'), asked]).toEqual(renamed ? [[], true, [['o-b', 'delete-held']]] : [['o-b'], false, []])
    }, 60_000)
  }

  describe('the undo of a deleted line', () => {
    for (const [name, line] of [['both ends in the window', AB], ['one end in the model, out of the window', CE]] as const) {
      it(name, async () => {
        const w = workspace({ summary: true })
        await open(w)
        expect(inStore(line.id), 'void-run guard: the line is shown').toBe(true)
        store().deleteConnection(line.id)
        await settleWrites()
        expect(deadLines(w), 'void-run guard: the delete is durable').toEqual([line.id])
        undoHistory.undo()
        await rereads()
        expect(said, 'nothing was refused').toEqual([])
        expect(deadLines(w)).toEqual([])
        expect(inStore(line.id)).toBe(true)
        expect([...read(w.doc).connectionIds].map(String)).toContain(line.id)
      }, 40_000)
    }

    it('a line taken along by its object, its other end out of the window', async () => {
      const w = workspace({ summary: true })
      await open(w)
      store().deleteObject('o-c')
      await rereads()
      expect(deadLines(w).sort(), 'void-run guard').toEqual([BC.id, CE.id])
      undoHistory.undo()
      await rereads()
      expect(said).toEqual([])
      expect([dead(w), deadLines(w)]).toEqual([[], []])
      expect(inStore(CE.id)).toBe(true)
    }, 40_000)

    for (const folded of [false, true]) {
      it(`refused, and said: a colleague deleted the end out of the window${folded ? ', folded away since' : ''}`, async () => {
        const w = workspace({ summary: true })
        await open(w)
        store().deleteConnection(CE.id)
        await rereads()
        w.meta.change((d: any) => { d.deletedObjectIds.push('o-e') })
        if (folded) {
          w.objectBase.change((d: any) => { delete d.objects['o-e'] })
          w.meta.change((d: any) => removeAll(d.deletedObjectIds, 'o-e'))
        }
        undoHistory.undo()
        await rereads()
        expect(deadLines(w)).toEqual([CE.id])
        expect(said.length).toBe(1)
      }, 40_000)
    }

    it('refused, and said: the end was deleted and folded away, the list cleared here before its overlay entry went', async () => {
      const w = workspace({ summary: true })
      w.objectHead.change((d: any) => { d.objects['o-e'] = object('o-e', 900) })
      await open(w)
      store().deleteConnection(CE.id)
      await rereads()
      w.meta.change((d: any) => { d.deletedObjectIds.push('o-e') })
      w.meta.change((d: any) => removeAll(d.deletedObjectIds, 'o-e'))
      w.objectBase.change((d: any) => { delete d.objects['o-e'] })
      w.objectHead.change((d: any) => { delete d.objects['o-e'] })
      await rereads()
      expect(objectShown('o-e'), 'void-run guard: the end has left the window').toBe(false)
      undoHistory.undo()
      await rereads()
      expect(deadLines(w)).toEqual([CE.id])
      expect(said.length).toBe(1)
    }, 40_000)

    it('comes back when the end was deleted, then put back', async () => {
      const w = workspace({ summary: true })
      await open(w)
      store().deleteConnection(CE.id)
      await rereads()
      w.meta.change((d: any) => { d.deletedObjectIds.push('o-e') })
      mergeRestores(w, 'o-e')
      await rereads()
      undoHistory.undo()
      await rereads()
      expect(deadLines(w)).toEqual([])
      expect(said).toEqual([])
    }, 40_000)

    it('refused, and said: a colleague deleted the group at its end', async () => {
      const w = workspace({ summary: true })
      await open(w)
      store().deleteConnection(GA.id)
      await rereads()
      w.meta.change((d: any) => { delete d.groups['g-1'] })
      await rereads()
      undoHistory.undo()
      await rereads()
      expect(deadLines(w)).toEqual([GA.id])
      expect(said.length).toBe(1)
    }, 40_000)

    it('refused, and said: the same, the bridge having restarted since', async () => {
      const w = workspace({ summary: true })
      await open(w)
      for (const line of [GA, CE]) {
        store().deleteConnection(line.id)
        await rereads()
      }
      w.meta.change((d: any) => { delete d.groups['g-1']; d.deletedObjectIds.push('o-e') })
      w.objectBase.change((d: any) => { delete d.objects['o-e'] })
      w.meta.change((d: any) => removeAll(d.deletedObjectIds, 'o-e'))
      const { stopBridge } = await import('./bridge')
      stopBridge()
      await open(w)
      undoHistory.undo()
      await rereads()
      undoHistory.undo()
      await rereads()
      expect(deadLines(w).sort()).toEqual([CE.id, GA.id])
      expect(said.length, JSON.stringify(said)).toBe(2)
    }, 60_000)
  })
})
