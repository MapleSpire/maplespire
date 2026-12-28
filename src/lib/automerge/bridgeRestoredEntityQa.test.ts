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
 * Cases beside `bridgeRestoredEntity.test.ts`, from faults it let
 * live and from sequences of two tabs. The harness is copied from there.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { generateAutomergeUrl } from '@automerge/automerge-repo'
import * as repoModule from './repo'
import * as durableSyncModule from './durableSync'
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

const inStore = (id: string) => store().connections.some((c) => c.id === id)
const objectShown = (id: string) => store().objects.some((o) => o.id === id)
const ids = (list: any) => [...new Set([...(list ?? [])].map(String))].sort()
const dead = (w: Workspace) => ids(read(w.meta).deletedObjectIds)
const deadLines = (w: Workspace) => ids(read(w.meta).deletedConnectionIds)
const removeAll = (list: any, id: string) => { for (let i = list.length - 1; i >= 0; i--) if (String(list[i]) === id) list.splice(i, 1) }

describe('restored entity, further cases (boot-from-server)', () => {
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

  /** ModelMeta moves for a reason of its own, before this tab wrote its delete. */
  const metaMoves = (w: Workspace) => w.meta.change((d: any) => { d.decisionRecords['adr-x'] = { id: 'adr-x', title: 'elsewhere' } })
  const colleagueDeletes = (w: Workspace) => {
    w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id) })
    w.doc.change((d: any) => { removeAll(d.objectIds, 'o-b'); removeAll(d.connectionIds, AB.id); removeAll(d.connectionIds, BC.id) })
    w.objectHead.change((d: any) => { delete d.objects['o-b'] })
  }
  const colleaguePutsBack = (w: Workspace) => {
    w.objectHead.change((d: any) => { d.objects['o-b'] = { ...object('o-b', 300), name: 'put back' } })
    w.doc.change((d: any) => { d.objectIds.push('o-b'); d.connectionIds.push(AB.id, BC.id) })
    w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b'); removeAll(d.deletedConnectionIds, AB.id); removeAll(d.deletedConnectionIds, BC.id) })
  }

  /** Offline, the page draws the copy it kept. */
  const offlineWith = (kept: any) => {
    reads.fetchDiagramRender.mockImplementation(async () => { throw new TypeError('Failed to fetch') })
    reads.readCachedDiagramRender.mockImplementation(async (id: string) => (id === D ? copy(kept) : undefined))
  }

  it('ModelMeta moves before the delete is written: still hidden from the lists, and the undo still lifts it', async () => {
    const w = workspace({ summary: true })
    await open(w)
    const { hasDeleteTombstone } = await import('./bridge')
    store().deleteObject('o-b')
    metaMoves(w)
    expect(dead(w), 'void-run guard: not written yet').toEqual([])
    expect([hasDeleteTombstone('object', 'o-b'), hasDeleteTombstone('connection', AB.id)]).toEqual([true, true])
    await rereads()
    expect(dead(w)).toEqual(['o-b'])
    undoHistory.undo()
    await rereads()
    expect([dead(w), deadLines(w), objectShown('o-b'), inStore(AB.id)]).toEqual([[], [], true, true])
  }, 40_000)

  it('ModelMeta moves before a diagram delete is written: the lists still hide it', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().deleteDiagram(ELSEWHERE)
    metaMoves(w)
    expect(ids(read(w.meta).deletedDiagramIds), 'void-run guard: not written yet').toEqual([])
    const { hasDeleteTombstone } = await import('./bridge')
    expect(hasDeleteTombstone('diagram', ELSEWHERE)).toBe(true)
  }, 40_000)

  it('deleted here, put back and deleted again by a colleague: the undo made here brings it back', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().deleteObject('o-b')
    await rereads()
    colleaguePutsBack(w)
    await rereads()
    expect(objectShown('o-b'), 'void-run guard: put back').toBe(true)
    colleagueDeletes(w)
    await rereads()
    expect(objectShown('o-b'), 'void-run guard: deleted again').toBe(false)
    undoHistory.undo()
    const shownAtOnce = objectShown('o-b')
    await rereads()
    // Refused and said, or done; never shown then silently lost.
    expect({ shownAtOnce, shown: objectShown('o-b'), dead: dead(w), deadLines: deadLines(w), said }).toEqual(
      { shownAtOnce: true, shown: true, dead: [], deadLines: [], said: [] })
  }, 60_000)

  it('a deleted object opened for editing from a stale list, then edited: the delete stays', async () => {
    for (const folded of [false, true]) {
      const w = workspace({ summary: true })
      await open(w)
      const stale = copy(store().objects.find((o) => o.id === 'o-b'))!
      colleagueDeletes(w)
      if (folded) {
        w.objectBase.change((d: any) => { delete d.objects['o-b'] })
        w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b') })
      }
      await rereads()
      const { seedObjectForEdit, stopBridge } = await import('./bridge')
      seedObjectForEdit(stale)
      expect(objectShown('o-b'), 'void-run guard: opened').toBe(true)
      store().updateObject('o-a', { description: 'elsewhere' })
      await settleWrites()
      store().updateObject('o-b', { description: 'typed on a deleted object' })
      await rereads()
      expect(read(w.objectHead).objects['o-a'].description, 'void-run guard: the tab writes').toBe('elsewhere')
      expect(dead(w)).toEqual(folded ? [] : ['o-b'])
      stopBridge()
    }
  }, 60_000)

  it('undone over a colleague\'s second delete, redone, undone again: each is the last word', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().deleteObject('o-b')
    await rereads()
    colleaguePutsBack(w)
    await rereads()
    colleagueDeletes(w)
    await rereads()
    for (const step of ['undo', 'redo', 'undo'] as const) {
      undoHistory[step]()
      await rereads()
      const gone = step === 'redo'
      expect([step, dead(w), deadLines(w), objectShown('o-b'), inStore(AB.id), inStore(BC.id)])
        .toEqual([step, gone ? ['o-b'] : [], gone ? [AB.id, BC.id] : [], !gone, !gone, !gone])
    }
    // Nothing of these undos is left to lift a delete made later elsewhere.
    colleagueDeletes(w)
    await rereads()
    store().updateObject('o-a', { description: 'elsewhere' })
    await rereads()
    expect([dead(w), objectShown('o-b')]).toEqual([['o-b'], false])
  }, 60_000)

  it('the colleague\'s put-back and the undo cross: put back, and a later delete is still a delete', async () => {
    for (const undoFirst of [true, false]) {
      const w = workspace({ summary: true })
      await open(w)
      store().deleteObject('o-b')
      await rereads()
      const steps = [() => undoHistory.undo(), () => colleaguePutsBack(w)]
      for (const step of undoFirst ? steps : steps.reverse()) step()
      await rereads()
      expect([undoFirst, dead(w), deadLines(w), objectShown('o-b'), inStore(AB.id)]).toEqual([undoFirst, [], [], true, true])
      colleagueDeletes(w)
      await rereads()
      store().updateObject('o-a', { description: 'elsewhere' })
      await rereads()
      expect([undoFirst, dead(w), deadLines(w), objectShown('o-b')]).toEqual([undoFirst, ['o-b'], [AB.id, BC.id], false])
      const { stopBridge } = await import('./bridge')
      stopBridge()
      undoHistory.clear()
    }
  }, 60_000)

  it('a line alone: deleted here, put back, deleted again by a colleague, then undone here', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().deleteConnection(AB.id)
    await rereads()
    w.meta.change((d: any) => { removeAll(d.deletedConnectionIds, AB.id) })
    w.doc.change((d: any) => { d.connectionIds.push(AB.id) })
    await rereads()
    expect(inStore(AB.id), 'void-run guard: put back').toBe(true)
    w.meta.change((d: any) => { d.deletedConnectionIds.push(AB.id) })
    w.doc.change((d: any) => { removeAll(d.connectionIds, AB.id) })
    await rereads()
    expect(inStore(AB.id), 'void-run guard: deleted again').toBe(false)
    undoHistory.undo()
    await rereads()
    expect([deadLines(w), inStore(AB.id), said]).toEqual([[], true, []])
  }, 60_000)

  it('only taken off the diagram here, deleted by a colleague: the undo does not lift the delete', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    colleagueDeletes(w)
    await rereads()
    undoHistory.undo()
    await rereads()
    expect([dead(w), deadLines(w), objectShown('o-b')]).toEqual([['o-b'], [AB.id, BC.id], false])
    expect(said.length).toBeGreaterThan(0)
  }, 60_000)

  it('the page is read again before the delete, then before the undo, is written: each holds', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().updateObject('o-b', { description: 'named by the history' })
    await rereads()
    store().deleteObject('o-b')
    await (window as any).__projectActive()
    expect(dead(w), 'void-run guard: the delete is not written yet').toEqual([])
    expect(objectShown('o-b')).toBe(false)
    await settleWrites()
    undoHistory.undo()
    await (window as any).__projectActive()
    expect(dead(w), 'void-run guard: the undo is not written yet').toEqual(['o-b'])
    expect([objectShown('o-b'), inStore(AB.id)]).toEqual([true, true])
  }, 40_000)

  it('a line put back and served once is still shown offline', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().deleteConnection(AB.id)
    await rereads()
    w.meta.change((d: any) => { removeAll(d.deletedConnectionIds, AB.id) })
    w.doc.change((d: any) => { d.connectionIds.push(AB.id) })
    await rereads()
    expect(inStore(AB.id), 'void-run guard: served').toBe(true)
    offlineWith(render(w, D))
    await rereads()
    expect(inStore(AB.id)).toBe(true)
  }, 40_000)

  it('put back before the server confirmed the delete: the delete leaves the journal', async () => {
    const w = workspace({ summary: true })
    let up = false
    await open(w)
    const flush = repo.flush.bind(repo)
    vi.spyOn(repo, 'flush').mockImplementation(async (documents) => { if (!up) throw new Error('disk busy'); return flush(documents) })
    reads.fetchDurabilityWitness.mockImplementation(async (_journal: unknown, objects: string[], connections: string[]) => {
      if (!up) throw new TypeError('Failed to fetch')
      return witness(w, objects, connections)
    })
    const owed = () => pendingEntityIntents.pending(workspaceRefKey(REF)).filter(({ op }) => op === 'delete').map(({ id }) => id).sort()
    store().deleteObject('o-b')
    await rereads()
    expect(owed(), 'void-run guard: not confirmed').toEqual([AB.id, BC.id, 'o-b'])
    colleaguePutsBack(w)
    await rereads()
    up = true
    store().updateObject('o-a', { description: 'elsewhere' })
    await rereads()
    await vi.waitFor(() => expect(owed()).toEqual([]), { timeout: 10_000 })
    expect([dead(w), objectShown('o-b')]).toEqual([[], true])
  }, 60_000)

  it('seen deleted in an earlier session, put back since: the copy kept for offline shows it', async () => {
    const w = workspace({ summary: true })
    await open(w)
    colleagueDeletes(w)
    await rereads()
    const { stopBridge } = await import('./bridge')
    stopBridge()
    w.doc.change((d: any) => { d.objectIds.push('o-b') })
    w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b') })
    store().setCurrentDiagram(null as any)
    useModelStore.setState({ objects: [], connections: [], groups: [], diagrams: [] })
    const kept = render(w, D)
    const { startBridge } = await import('./bridge')
    offlineWith(kept)
    await startBridge(REF)
    await goTo(w, D)
    expect(objectShown('o-b')).toBe(true)
  }, 60_000)
  /** The compaction: gone from every document, then from the list. */
  const foldsAway = (w: Workspace) => {
    w.objectBase.change((d: any) => { delete d.objects['o-b'] })
    w.connectionBase.change((d: any) => { delete d.connections[AB.id]; delete d.connections[BC.id] })
    w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b'); removeAll(d.deletedConnectionIds, AB.id); removeAll(d.deletedConnectionIds, BC.id) })
  }

  it('an end deleted from a list a moment ago, not written yet: the undo of its line is refused', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().deleteConnection(CE.id)
    await rereads()
    const { tombstoneObjectOffWindow } = await import('./bridge')
    tombstoneObjectOffWindow('o-e')
    expect(dead(w), 'void-run guard: not written yet').toEqual([])
    undoHistory.undo()
    await rereads()
    expect([dead(w), deadLines(w), said.length]).toEqual([['o-e'], [CE.id], 1])
  }, 40_000)

  it('put back, then deleted again by a colleague, before the server confirmed the delete made here: it leaves the journal', async () => {
    const w = workspace({ summary: true })
    let up = false
    await open(w)
    const flush = repo.flush.bind(repo)
    vi.spyOn(repo, 'flush').mockImplementation(async (documents) => { if (!up) throw new Error('disk busy'); return flush(documents) })
    reads.fetchDurabilityWitness.mockImplementation(async (_journal: unknown, objects: string[], connections: string[]) => {
      if (!up) throw new TypeError('Failed to fetch')
      return witness(w, objects, connections)
    })
    const owed = () => pendingEntityIntents.pending(workspaceRefKey(REF)).filter(({ op }) => op === 'delete').map(({ id }) => id).sort()
    store().deleteObject('o-b')
    await rereads()
    expect(owed(), 'void-run guard: not confirmed').toEqual([AB.id, BC.id, 'o-b'])
    colleaguePutsBack(w)
    await rereads()
    colleagueDeletes(w)
    await rereads()
    up = true
    store().updateObject('o-a', { description: 'elsewhere' })
    await rereads()
    await vi.waitFor(() => expect(owed()).toEqual([]), { timeout: 10_000 })
    expect([dead(w), objectShown('o-b')]).toEqual([['o-b'], false])
  }, 60_000)

  it('put back while the page attaches to ModelMeta: the lists stop hiding it', async () => {
    const w = workspace({ summary: true, dead: ['o-e'] })
    w.meta.change((d: any) => { d.deletedDiagramIds = [ELSEWHERE] })
    let lifted = false
    const stop = useModelStore.subscribe((s) => {
      if (lifted || !s.deletedDiagramIds.includes(ELSEWHERE)) return
      lifted = true
      queueMicrotask(() => w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-e') }))
    })
    await open(w)
    stop()
    expect(lifted, 'void-run guard').toBe(true)
    const { hasDeleteTombstone } = await import('./bridge')
    expect(hasDeleteTombstone('object', 'o-e')).toBe(false)
  }, 40_000)

  it('deleted here over a delete already listed, whose lift arrives after the write: all stay deleted', async () => {
    const w = workspace({ summary: true })
    await open(w)
    w.meta.change((d: any) => {
      d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id, BC.id); d.deletedDiagramIds = [ELSEWHERE]
    })
    const lifted = A.change(A.clone(w.meta.doc() as any), (d: any) => {
      removeAll(d.deletedObjectIds, 'o-b'); removeAll(d.deletedConnectionIds, AB.id); removeAll(d.deletedConnectionIds, BC.id); removeAll(d.deletedDiagramIds, ELSEWHERE)
    })
    expect(objectShown('o-b'), 'void-run guard: not redrawn yet').toBe(true)
    store().deleteObject('o-b')
    store().deleteDiagram(ELSEWHERE)
    await settleWrites()
    // Nothing is written here after the lift: the tab may be closed by then.
    w.meta.update((d: any) => A.merge(d, lifted as any))
    expect([dead(w), deadLines(w), ids(read(w.meta).deletedDiagramIds)]).toEqual([['o-b'], [AB.id, BC.id], [ELSEWHERE]])
  }, 40_000)

  it('an answer asked for before the workspace was left says nothing about the next one', async () => {
    const first = workspace({ summary: true })
    await open(first)
    let answer!: (render: unknown) => void
    reads.fetchDiagramRender.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    void (window as any).__projectActive()
    await settleWrites()
    const kept = render(first, D)
    const { stopBridge } = await import('./bridge')
    stopBridge()
    const release = answer
    const w = workspace({ summary: true })
    await open(w)
    colleagueDeletes(w)
    await rereads()
    foldsAway(w)
    await rereads()
    release(kept)
    await settleWrites()
    offlineWith(kept)
    await rereads()
    expect(objectShown('o-b')).toBe(false)
  }, 60_000)

  it('folded away, then offline with no copy kept: the local index does not bring it back', async () => {
    const w = workspace({ summary: true })
    await open(w)
    const old = render(w, D)
    colleagueDeletes(w)
    await rereads()
    foldsAway(w)
    await rereads()
    const offlineIndex = await import('../modelQuery/offlineIndex')
    const local = await import('../modelQuery/diagramRenderLocal')
    vi.spyOn(offlineIndex, 'isIndexReady').mockReturnValue(true)
    const built = vi.spyOn(local, 'buildLocalDiagramRender').mockImplementation(async () => copy(old) as any)
    reads.fetchDiagramRender.mockImplementation(async () => { throw new TypeError('Failed to fetch') })
    reads.readCachedDiagramRender.mockResolvedValue(undefined)
    await rereads()
    expect(built, 'void-run guard').toHaveBeenCalled()
    expect([objectShown('o-a'), objectShown('o-b'), inStore(AB.id)]).toEqual([true, false, false])
  }, 60_000)

  it('the undo of a new end gives back the end out of the window', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().updateConnection(CE.id, { toId: 'o-b' })
    await rereads()
    expect(read(w.connectionHead).connections[CE.id]?.toId, 'void-run guard: moved').toBe('o-b')
    undoHistory.undo()
    await rereads()
    expect([store().connections.find((c) => c.id === CE.id)?.toId, read(w.connectionHead).connections[CE.id].toId, said])
      .toEqual(['o-e', 'o-e', []])
  }, 40_000)

  it('a history with only a redo left is not empty', async () => {
    const w = workspace({ summary: true })
    await open(w)
    expect(undoHistory.isEmpty()).toBe(true)
    store().deleteConnection(AB.id)
    expect(undoHistory.isEmpty()).toBe(false)
    undoHistory.undo()
    expect([undoHistory.getSnapshot().canUndo, undoHistory.isEmpty()]).toEqual([false, false])
  }, 40_000)

  it('a server late on the delete does not prove it back: folded away since, then offline', async () => {
    const w = workspace({ summary: true })
    await open(w)
    const old = render(w, D)
    reads.fetchDiagramRender.mockImplementation(async (id: string) => (id === D ? copy(old) : render(w, id)))
    colleagueDeletes(w)
    await rereads()
    offlineWith(old)
    foldsAway(w)
    await rereads()
    expect([objectShown('o-a'), objectShown('o-b'), inStore(AB.id)]).toEqual([true, false, false])
  }, 60_000)

  it('a line undone here while its write head cannot be read: still shown, its write waiting', async () => {
    const w = workspace({ summary: true })
    await open(w)
    const kept = render(w, D)
    const unread = generateAutomergeUrl()
    w.meta.change((d: any) => { d.editsConnectionShardUrl = unread; d.editsConnectionShardUrls.push(unread) })
    await rereads()
    store().deleteConnection(AB.id)
    await rereads()
    expect(deadLines(w), 'void-run guard: the delete is written').toEqual([AB.id])
    offlineWith(kept)
    undoHistory.undo()
    await rereads()
    expect(deadLines(w)).toEqual([])
    expect(read(w.connectionHead).connections[AB.id], 'void-run guard: not written').toBeUndefined()
    expect(inStore(AB.id)).toBe(true)
  }, 60_000)

  it('off the diagram, kept for the undo, deleted from a list, the page read before the write: not shown', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().updateObject('o-b', { description: 'typed here' })
    await rereads()
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    expect(objectShown('o-b'), 'void-run guard: kept for the undo').toBe(true)
    store().deleteObject('o-b')
    await (window as any).__projectActive()
    expect(dead(w), 'void-run guard: not written yet').toEqual([])
    expect(objectShown('o-b')).toBe(false)
  }, 40_000)

  for (const late of ['the server is late on the delete', 'the answer is the base version\'s'] as const) {
    it(`off the diagram here, deleted by a colleague, ${late}, then folded away: the undo does not bring it back`, async () => {
      const w = workspace({ summary: true })
      await open(w)
      const old = copy(store().objects.find((o) => o.id === 'o-b'))
      const answers = (proved: boolean) => reads.fetchDurabilityWitness.mockImplementation(async (_journal: unknown, objects: string[], connections: string[]) => {
        const said = witness(w, objects, connections, proved)
        if (objects.includes('o-b')) said.objects.set('o-b', copy(old))
        return said
      })
      store().removeObjectsFromDiagram(['o-b'])
      await rereads()
      if (late.startsWith('the server')) answers(true)
      colleagueDeletes(w)
      await rereads()
      if (late.startsWith('the server')) reads.fetchDurabilityWitness.mockImplementation(async () => { throw new TypeError('Failed to fetch') })
      else {
        const { serverModelQuery } = await import('../modelQuery/server')
        reads.fetchDurabilityWitness.mockImplementation(async () => ({ ...witness(w, [], [], false) }))
        vi.spyOn(serverModelQuery, 'lookupMany').mockImplementation(async (asked: any) => new Map([...asked].filter((id) => id === 'o-b').map((id) => [id, copy(old)])) as any)
        vi.spyOn(serverModelQuery, 'connectionsMany').mockResolvedValue(new Map() as any)
      }
      foldsAway(w)
      await rereads()
      undoHistory.undo()
      await rereads()
      expect([objectShown('o-b'), read(w.objectHead).objects['o-b'], said.length > 0]).toEqual([false, undefined, true])
    }, 60_000)
  }

  it('a deleted object opened for editing in the middle of an edit of another: the delete stays', async () => {
    const w = workspace({ summary: true })
    const { seedObjectForEdit } = await import('./bridge')
    const list: { stale?: any } = {}
    let seeded = false
    // Subscribed before the bridge: it hears of the edit first.
    const stop = useModelStore.subscribe((s) => {
      if (!list.stale || seeded || s.objects.find((o) => o.id === 'o-a')?.description !== 'elsewhere') return
      seeded = true
      seedObjectForEdit(list.stale)
    })
    await open(w)
    const copyOfB = copy(store().objects.find((o) => o.id === 'o-b'))
    colleagueDeletes(w)
    await rereads()
    list.stale = copyOfB
    store().updateObject('o-a', { description: 'elsewhere' })
    stop()
    expect([seeded, objectShown('o-b')], 'void-run guard: opened').toEqual([true, true])
    await rereads()
    expect(read(w.objectHead).objects['o-a'].description, 'void-run guard: the tab writes').toBe('elsewhere')
    expect([dead(w), read(w.objectHead).objects['o-b']]).toEqual([['o-b'], undefined])
  }, 40_000)

  it('kept for the undo, its overlay entry folded into the base by the compaction: an edit elsewhere does not write it', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().updateObject('o-b', { description: 'typed here' })
    store().updateConnection(AB.id, { label: 'typed here' })
    await rereads()
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    expect(objectShown('o-b') && inStore(AB.id), 'void-run guard: kept for the undo').toBe(true)
    reads.fetchDurabilityWitness.mockImplementation(async () => { throw new TypeError('Failed to fetch') })
    const folded = [copy(read(w.objectHead).objects['o-b']), copy(read(w.connectionHead).connections[AB.id])]
    w.objectBase.change((d: any) => { d.objects['o-b'] = folded[0] })
    w.connectionBase.change((d: any) => { d.connections[AB.id] = folded[1] })
    w.objectHead.change((d: any) => { delete d.objects['o-b'] })
    w.connectionHead.change((d: any) => { delete d.connections[AB.id] })
    await rereads()
    await rereads()
    store().updateObject('o-a', { description: 'elsewhere' })
    await rereads()
    expect([Object.keys(read(w.objectHead).objects), Object.keys(read(w.connectionHead).connections)]).toEqual([['o-a'], []])
    undoHistory.undo() // the edit elsewhere
    undoHistory.undo() // the removal
    await rereads()
    expect([said, store().objects.find((o) => o.id === 'o-b')?.description, store().connections.find((c) => c.id === AB.id)?.label])
      .toEqual([[], 'typed here', 'typed here'])
  }, 60_000)

  it('selected out of the window, then drawn by the open diagram: letting go of it writes nothing', async () => {
    const { seedObjectForEdit, seedConnectionForEdit } = await import('./bridge')
    const w = workspace({ summary: true })
    await open(w)
    await goTo(w, ELSEWHERE)
    useModelStore.setState({ selectedItems: [{ type: 'object', id: 'o-c' }, { type: 'connection', id: BC.id }] } as any)
    seedObjectForEdit(object('o-c', 600) as any)
    seedConnectionForEdit({ ...BC } as any)
    await settleWrites()
    w.objectBase.change((d: any) => { d.objects['o-c'].name = 'renamed elsewhere' })
    w.connectionBase.change((d: any) => { d.connections[BC.id].label = 'renamed elsewhere' })
    w.other.change((d: any) => { d.objectIds.push('o-b', 'o-c'); d.connectionIds.push(BC.id) })
    await rereads()
    expect(store().objects.find((o) => o.id === 'o-c')?.name, 'void-run guard: drawn').toBe('renamed elsewhere')
    useModelStore.setState({ selectedItems: [] } as any)
    await settleWrites()
    store().updateObject('o-a', { description: 'elsewhere' })
    await rereads()
    expect([Object.keys(read(w.objectHead).objects), Object.keys(read(w.connectionHead).connections)]).toEqual([['o-a'], []])
  }, 60_000)

  /** Put back by a colleague (an overlay entry, the list lifted), then folded into the base. */
  const putBackThenFolded = async (w: Workspace, family: 'objects' | 'connections', value: any, read_ = true) => {
    const [head, base, list] = family === 'objects'
      ? [w.objectHead, w.objectBase, 'deletedObjectIds'] : [w.connectionHead, w.connectionBase, 'deletedConnectionIds']
    head.change((d: any) => { d[family][value.id] = copy(value) })
    w.meta.change((d: any) => { removeAll(d[list], value.id) })
    if (read_) await rereads()
    base.change((d: any) => { d[family][value.id] = copy(value) })
    head.change((d: any) => { delete d[family][value.id] })
    await rereads()
  }

  it('taken off the diagram here, its line deleted, put back and folded by others: the undo draws the line again', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().removeObjectsFromDiagram(['o-b'])
    await rereads()
    w.meta.change((d: any) => { d.deletedConnectionIds.push(AB.id) })
    await rereads()
    await putBackThenFolded(w, 'connections', AB)
    undoHistory.undo()
    await rereads()
    expect([said, objectShown('o-b'), inStore(AB.id), inStore(BC.id)]).toEqual([[], true, true, true])
  }, 60_000)

  it('an end out of the window deleted, put back, then folded into the base: the undo of the line is not refused', async () => {
    const w = workspace({ summary: true })
    await open(w)
    store().deleteConnection(CE.id)
    await rereads()
    w.meta.change((d: any) => { d.deletedObjectIds.push('o-e') })
    await rereads()
    await putBackThenFolded(w, 'objects', object('o-e', 900))
    undoHistory.undo()
    await rereads()
    expect([said, deadLines(w), inStore(CE.id)]).toEqual([[], [], true])
  }, 60_000)

  it('put back while the journal still holds the delete made here, then the epoch rolls: not deleted again', async () => {
    const w = workspace({ summary: true })
    w.meta.change((d: any) => { d.modelEpoch = 1 })
    vi.spyOn(durableSyncModule, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
      documents.map(({ documentId }) => ({ documentId, durable: true, forwarded: true, targetHeads: [] })) as any)
    await open(w)
    vi.spyOn(repo, 'flush').mockRejectedValue(new Error('disk busy'))
    reads.fetchDurabilityWitness.mockImplementation(async () => { throw new TypeError('Failed to fetch') })
    store().deleteObject('o-b')
    await rereads()
    colleaguePutsBack(w)
    await rereads()
    expect([dead(w), objectShown('o-b')], 'void-run guard: put back').toEqual([[], true])
    const owed = () => pendingEntityIntents.pending(workspaceRefKey(REF)).filter(({ op }) => op === 'delete').map(({ id }) => id).sort()
    expect(owed(), 'void-run guard: still in the journal').toContain('o-b')
    const meta = repo.create<any>({ ...copy(read(w.meta)), modelEpoch: 2, epochPredecessorRef: new A.ImmutableString(w.meta.url) })
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(meta as any)
    w.root.change((d: any) => { d.modelMetaUrl = meta.url })
    const { epochHopProbe } = await import('./bridge')
    await vi.waitFor(async () => expect((await epochHopProbe()).bootedMetaUrl, 'void-run guard: hopped').toBe(meta.url), { timeout: 15_000 })
    store().updateObject('o-a', { description: 'after the hop' })
    await rereads()
    expect(read(w.objectHead).objects['o-a']?.description, 'void-run guard: the tab writes').toBe('after the hop')
    expect([ids(read(meta).deletedObjectIds), ids(read(meta).deletedConnectionIds), objectShown('o-b')]).toEqual([[], [], true])
  }, 60_000)

  for (const what of ['an object and its lines', 'a line'] as const) {
    it(`${what} deleted here and folded away, a swap to a new epoch that failed, then undone here: shown again, nothing refused`, async () => {
      const w = workspace({ summary: true })
      w.meta.change((d: any) => { d.modelEpoch = 1 })
      vi.spyOn(durableSyncModule, 'acknowledgeDurableDocumentHeads').mockImplementation(async (documents) =>
        documents.map(({ documentId }) => ({ documentId, durable: true, forwarded: true, targetHeads: [] })) as any)
      await open(w)
      const answer = reads.fetchDiagramRender.getMockImplementation()!
      reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
      reads.fetchDurabilityWitness.mockRejectedValue(new TypeError('Failed to fetch'))
      const isObject = what !== 'a line'
      if (isObject) store().deleteObject('o-b'); else store().deleteConnection(AB.id)
      await settleWrites()
      expect([dead(w), deadLines(w)], 'void-run guard: the delete is written').toEqual(isObject ? [['o-b'], [AB.id, BC.id]] : [[], [AB.id]])
      w.objectBase.change((d: any) => { if (isObject) delete d.objects['o-b'] })
      w.connectionBase.change((d: any) => { delete d.connections[AB.id]; if (isObject) delete d.connections[BC.id] })
      w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b'); for (const line of [AB.id, BC.id]) removeAll(d.deletedConnectionIds, line) })

      const meta = repo.create<any>({ ...copy(read(w.meta)), modelEpoch: 2, epochPredecessorRef: new A.ImmutableString(w.meta.url) })
      const share = repoModule.activeDocumentShare
      const pin = share.pin.bind(share)
      let failed = 0
      vi.spyOn(share, 'pin').mockImplementation(((documentId: any, role: any) => {
        if (documentId === meta.documentId && role === 'model-shard') { failed += 1; throw new Error('the swap fails') }
        return pin(documentId, role)
      }) as any)
      vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(meta as any)
      w.root.change((d: any) => { d.modelMetaUrl = meta.url })
      await vi.waitFor(() => expect(failed, 'void-run guard: the swap failed').toBeGreaterThan(0), { timeout: 10_000 })
      const { epochHopProbe } = await import('./bridge')
      expect((await epochHopProbe()).bootedMetaUrl, 'void-run guard: still on the old epoch').toBe(w.meta.url)

      reads.fetchDiagramRender.mockImplementation(answer)
      await rereads()
      undoHistory.undo()
      await rereads()
      expect(said).toEqual([])
      expect([objectShown('o-b'), inStore(AB.id)]).toEqual([true, true])
    }, 60_000)
  }

  for (const summary of [true, false]) {
    it(`created here, the tab killed before the write, reopened with the server silent: written (${summary ? 'summary' : 'ordinary'})`, async () => {
      const w = workspace({ summary })
      await open(w)
      const { stopBridge, startBridge } = await import('./bridge')
      const killed = [w.meta, w.doc, w.objectHead, w.connectionHead].map((handle) => vi.spyOn(handle as any, 'change').mockImplementation(() => undefined))
      const { position, size } = at(1500)
      const id = store().addObject({ type: 'system', name: 'Created here', description: '', position, size } as any)
      const line = { id: 'k-new', fromId: 'o-a', toId: 'o-c', label: 'created here' }
      useModelStore.setState((state) => ({ connections: [...state.connections, line as any] }))
      const journal = copy(pendingEntityIntents.serialize(workspaceRefKey(REF)))
      stopBridge()
      for (const spy of killed) spy.mockRestore()
      const written = () => [read(w.objectHead).objects[id]?.name, read(w.connectionHead).connections['k-new']?.label]
      expect(written(), 'void-run guard: never written').toEqual([undefined, undefined])
      pendingEntityIntents.__forgetInMemoryForTest(workspaceRefKey(REF))
      __setWorkspaceKvBaseForTest(createMemoryKvStore())
      pendingEntityIntents.hydrate(workspaceRefKey(REF), journal)
      reads.fetchDurabilityWitness.mockRejectedValue(new TypeError('Failed to fetch'))
      store().setCurrentDiagram(null as any)
      useModelStore.setState({ objects: [], connections: [], groups: [], diagrams: [] })
      await startBridge(REF)
      await goTo(w, D)
      await rereads()
      expect(written()).toEqual(['Created here', 'created here'])
    }, 60_000)
  }

  for (const summary of [true, false]) {
    it(`deleted by a colleague, still on screen, then edited here itself: what was typed is written, the delete stays listed (${summary ? 'summary' : 'ordinary'})`, async () => {
      const w = workspace({ summary })
      await open(w)
      store().updateObject('o-b', { description: 'typed before' })
      store().updateConnection(AB.id, { label: 'typed before' })
      await rereads()
      reads.fetchDiagramRender.mockImplementation(() => new Promise(() => {}))
      w.objectHead.change((d: any) => { delete d.objects['o-b'] })
      w.connectionHead.change((d: any) => { delete d.connections[AB.id] })
      w.meta.change((d: any) => { d.deletedObjectIds.push('o-b'); d.deletedConnectionIds.push(AB.id) })
      expect(objectShown('o-b') && inStore(AB.id), 'void-run guard: not redrawn yet').toBe(true)
      store().updateObject('o-b', { description: 'typed after' })
      store().updateConnection(AB.id, { label: 'typed after' })
      await settleWrites()
      expect([read(w.objectHead).objects['o-b']?.description, read(w.connectionHead).connections[AB.id]?.label]).toEqual(['typed after', 'typed after'])
      expect([dead(w), deadLines(w)]).toEqual([['o-b'], [AB.id]])
    }, 60_000)
  }

  for (const summary of [true, false]) for (const what of ['an object', 'a line'] as const) {
    it(`${what} deleted here and folded away, a text a closed tab left on it replayed, a colleague's edit, then folded: the undo of the delete does not write the old copy over it (${summary ? 'summary' : 'ordinary'})`, async () => {
      // The replay puts back whole only what the server says is absent, so it must be asked.
      localStorage.setItem('maplespire:serverReadModel', 'true')
      const w = workspace({ summary })
      await open(w)
      const isObject = what === 'an object'
      const [family, field, id] = isObject ? ['objects', 'description', 'o-b'] as const : ['connections', 'label', AB.id] as const
      const [base, head] = isObject ? [w.objectBase, w.objectHead] : [w.connectionBase, w.connectionHead]
      const shown = copy((store()[family] as any[]).find((x) => x.id === id))
      if (isObject) store().deleteObject(id); else store().deleteConnection(id)
      await rereads()
      const lines = isObject ? [AB.id, BC.id] : [AB.id]
      expect([dead(w), deadLines(w).sort()], 'void-run guard: the delete is written').toEqual([isObject ? ['o-b'] : [], lines])
      if (isObject) w.objectBase.change((d: any) => { delete d.objects['o-b'] })
      w.connectionBase.change((d: any) => { for (const line of lines) delete d.connections[line] })
      w.meta.change((d: any) => { removeAll(d.deletedObjectIds, 'o-b'); for (const line of lines) removeAll(d.deletedConnectionIds, line) })
      await rereads()

      // What the closed tab left; a new write head is what makes this one replay it.
      pendingEntityIntents.recordTyped(workspaceRefKey(REF), isObject ? 'object' : 'connection', id, { ...shown, [field]: 'typed elsewhere' }, shown)
      const objectHead = repo.create<any>({ objects: {}, writeHeadVersion: 1 })
      const connectionHead = repo.create<any>({ connections: {}, writeHeadVersion: 1 })
      w.meta.change((d: any) => {
        d.editsObjectShardUrl = objectHead.url; d.editsObjectShardUrls = [objectHead.url]
        d.editsConnectionShardUrl = connectionHead.url; d.editsConnectionShardUrls = [connectionHead.url]
      })
      expect(read(head)[family][id], 'void-run guard: not in the old head').toBeUndefined()
      w.objectHead = objectHead
      w.connectionHead = connectionHead
      const newHead = isObject ? objectHead : connectionHead
      await vi.waitFor(() => expect(read(newHead)[family][id]?.[field], 'void-run guard: replayed whole').toBe('typed elsewhere'), { timeout: 10_000 })
      // The documents still sync, the server answers no more: read again, X would be known alive from it.
      reads.fetchDurabilityWitness.mockImplementation(async () => { throw new TypeError('Failed to fetch') })
      // The journal alone would give back the text typed, not what a colleague changed since.
      const other = isObject ? 'name' : 'description'
      newHead.change((d: any) => { d[family][id][other] = 'by a colleague' })
      await rereads()
      const entry = copy(read(newHead)[family][id])
      base.change((d: any) => { d[family][id] = entry })
      newHead.change((d: any) => { delete d[family][id] })
      await rereads()
      expect([dead(w), deadLines(w).includes(id)], 'void-run guard: listed nowhere').toEqual([[], false])

      undoHistory.undo()
      await rereads()
      for (const value of [read(newHead)[family][id] ?? read(base)[family][id], (store()[family] as any[]).find((x) => x.id === id)]) {
        expect([value?.[field], value?.[other]]).toEqual(['typed elsewhere', 'by a colleague'])
      }
    }, 60_000)
  }
})
