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
 * Under boot-from-server, what the user puts on, or takes off, an
 * EXISTING diagram offline must follow the default version when it moves.
 *
 * The real bridge, two versions on one Repo. V2 is a value copy of V1 under
 * fresh documents, as `forkRoot` makes it. Marie works on V1 with the server
 * unreachable; the default is then V2, and her tab gets there either live
 * (`follow`) or by a reload (`reload`).
 *
 * Every case first checks that her gesture reached her store AND V1's
 * DiagramDoc: without that, a loss in V2 would say nothing about the carry.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { undoHistory } from '../history/undoHistory'
import { useUIStore } from '../../stores/uiStore'
import { save, type Doc } from '@automerge/automerge'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { itInParts } from '../../testing/splitSuite.testkit'
import * as repoModule from './repo'
import { repo } from './repo'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import type { DiagramDoc, ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  noteWorkspaceBinding,
  rememberResolvedWorkspace,
  resolvedWorkspaceFor,
} from './workspaceBinding'
import { createMemoryKvStore, workspaceKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { __resetDurabilityNamespacesForTest } from './durabilityNamespace'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useEpochOverridesStore } from '../../stores/epochOverridesStore'

// Too slow for one file: its tests run in 3, this one and its `.part` siblings
// (src/testing/splitSuite.testkit.ts).
const it = itInParts(3, import.meta.url)

vi.mock('../api/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/http')>(),
  apiFetch: vi.fn(async () => { throw new TypeError('Failed to fetch') }),
  // The read model: silent (offline) until a case puts a version behind it.
  workspaceApiFetch: vi.fn(async (input: string, init?: RequestInit) => {
    const answer = reads.model(input, init)
    if (answer === undefined) throw new TypeError('Failed to fetch')
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } })
  }),
}))
const reads = vi.hoisted(() => ({
  model: (_input: string, _init?: RequestInit): unknown => undefined,
  /** The server's registry answers 503 for one diagram, and does not list D. */
  registryDown: false,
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

const TAB_JOURNALS = ['pending-diagram-member-intents:v1']
const REF: WorkspaceRef = { landscapeId: 'default', versionId: 'current' }
const D = 'dg-shared'
const ELSEWHERE = 'dg-elsewhere'
const box = (x: number) => ({ position: { x, y: 40 }, size: { width: 200, height: 100 } })
const object = (id: string, x: number) => ({
  id, type: 'system', name: `Name of ${id}`, description: '', ...box(x), tagAssignments: {}, tagOrder: [],
})
const LINK = { id: 'k-ab', fromId: 'o-a', toId: 'o-b', label: 'a to b' }

const GROUP_LINK = { id: 'k-ga', fromId: 'g-1', fromType: 'group', toId: 'o-a', label: 'group to a' }
const group = (id: string) => ({ id, name: `Name of ${id}`, objectIds: [], ...box(1200) })

interface GraphOptions {
  /** The version lists D (default). */
  withDiagram?: boolean
  /** A summary workspace: the registry belongs to the server. */
  summary?: boolean
  /** D's document is this one's, whole history included (`versionCopyFork`). */
  historyOf?: { doc: { doc(): unknown } }
  /** g-1, linked to a, is on D; g-2 is in the model only. */
  groups?: boolean
}

/** What the fork copied: D draws a, b and the link between them. c and d are
 * in the model and on no diagram. */
function versionGraph({ withDiagram = true, summary = false, historyOf, groups = false }: GraphOptions = {}) {
  const objectBase = repo.create<Record<string, unknown>>({
    objects: { 'o-a': object('o-a', 0), 'o-b': object('o-b', 300), 'o-c': object('o-c', 600), 'o-d': object('o-d', 900) },
  })
  const links = groups ? [LINK, GROUP_LINK] : [LINK]
  const connectionBase = repo.create<Record<string, unknown>>({ connections: Object.fromEntries(links.map((link) => [link.id, { ...link }])) })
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
    groups: groups ? { 'g-1': group('g-1'), 'g-2': group('g-2') } : {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
    deletedObjectIds: [], deletedConnectionIds: [],
  } as unknown as ModelMeta)
  const drawn = () => ({
    objectIds: ['o-a', 'o-b'], connectionIds: links.map((link) => link.id), groupIds: groups ? ['g-1'] : [],
    layouts: { 'o-a': box(0), 'o-b': box(300), ...(groups ? { 'g-1': box(1200) } : {}) },
  })
  const doc = historyOf
    ? repo.import<DiagramDoc>(save(historyOf.doc.doc() as Doc<DiagramDoc>))
    : repo.create<DiagramDoc>({ id: D, name: 'Shared', type: 'context', ...drawn(), comments: {}, flows: {} } as unknown as DiagramDoc)
  const other = repo.create<DiagramDoc>({
    id: ELSEWHERE, name: 'Elsewhere', type: 'context', objectIds: ['o-a'], connectionIds: [], groupIds: [],
    layouts: { 'o-a': box(0) }, comments: {}, flows: {},
  } as unknown as DiagramDoc)
  const diagrams = {
    ...(withDiagram ? { [D]: { id: D, name: 'Shared', type: 'context', docUrl: doc.url, ...drawn() } } : {}),
    [ELSEWHERE]: { id: ELSEWHERE, name: 'Elsewhere', type: 'context', docUrl: other.url, objectIds: ['o-a'], connectionIds: [], groupIds: [], layouts: { 'o-a': box(0) } },
  }
  const shard = repo.create<RegistryShard>({ diagrams } as unknown as RegistryShard)
  const writeHead = repo.create<RegistryShard>({ diagrams: {} } as RegistryShard)
  const root = repo.create<RootDoc>({
    modelUrl: '', modelMetaUrl: meta.url, shardUrls: [shard.url],
    ...(summary ? { registryWriteUrl: writeHead.url, registrySummaryOnly: true } : {}),
  } as unknown as RootDoc)
  return { root, meta, shard, objectBase, connectionBase, objectHead, connectionHead, doc, other, summary, links }
}
type Graph = ReturnType<typeof versionGraph>

const read = (handle: { doc(): unknown }) => handle.doc() as any
const store = () => useModelStore.getState()
const shown = () => store().diagrams.find((diagram) => diagram.id === D)!
const members = (handle: { doc(): unknown }) => ({
  objects: [...read(handle).objectIds].map(String), connections: [...read(handle).connectionIds].map(String),
})

const entry = (graph: Graph) => read(graph.shard).diagrams[D]

/** Paul's own work in the new version, in the DiagramDoc and its mirror. */
function paulDraws(graph: Graph, lists: { objectIds: string[]; connectionIds: string[] }): void {
  const set = (target: any) => {
    for (const list of ['objectIds', 'connectionIds'] as const) {
      for (let i = target[list].length - 1; i >= 0; i -= 1) if (!lists[list].includes(String(target[list][i]))) target[list].splice(i, 1)
      for (const id of lists[list]) if (![...target[list]].map(String).includes(id)) target[list].push(id)
    }
  }
  graph.doc.change((doc) => { set(doc) })
  graph.shard.change((doc) => { set((doc as any).diagrams[D]) })
}

function serve(graph: Graph, versionId: string): void {
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId }, { from: 'root-fetch', rootUrl: graph.root.url })
    return graph.root as any
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(graph.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue((graph.summary ? [] : [graph.shard]) as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
  // A summary registry is read from the server, one diagram at a time.
  reads.fetchDiagramMeta.mockImplementation(async (id: string) => {
    if (reads.registryDown && id === D) throw new Error('HTTP 503')
    const meta = graph.summary ? read(graph.shard).diagrams[id] : undefined
    if (!meta) return undefined
    const { docUrl: _docUrl, ...diagram } = JSON.parse(JSON.stringify(meta))
    return { meta: JSON.parse(JSON.stringify(meta)), diagram, comments: [], flows: [] }
  })
  if (graph.summary) reads.fetchDiagramListPage.mockImplementation(async () => ({ items: JSON.parse(JSON.stringify(Object.values(read(graph.shard).diagrams).filter((d: any) => !reads.registryDown || d.id !== D))), nextCursor: null, total: 2 }))
}

/** The read model of `graph` answers the durability witness from now on: what
 * its documents hold, absence proved. Silent (offline) without a graph. */
function readModel(graph: Graph | null, versionId = 'V2'): void {
  reads.model = (input, init) => {
    if (!graph || !input.includes('/api/model/durability-witness')) return undefined
    const asked = JSON.parse(String(init?.body ?? '{}')) as { objects: string[]; connections: string[]; batches?: string[]; incidentOf?: string[] }
    const gone = (list: 'deletedObjectIds' | 'deletedConnectionIds') => new Set([...(read(graph.meta)[list] ?? [])].map(String))
    const all = (base: any, head: any, family: string, deleted: Set<string>) => Object.fromEntries(
      Object.entries({ ...read(base)[family], ...read(head)[family] }).filter(([id]) => !deleted.has(id)))
    const objects = all(graph.objectBase, graph.objectHead, 'objects', gone('deletedObjectIds'))
    const connections = all(graph.connectionBase, graph.connectionHead, 'connections', gone('deletedConnectionIds'))
    const pick = (from: Record<string, unknown>, ids: string[]) => Object.fromEntries(ids.filter((id) => id in from).map((id) => [id, from[id]]))
    return JSON.parse(JSON.stringify({
      landscapeId: 'default', versionId, absenceProvable: true,
      objects: pick(objects, asked.objects), connections: pick(connections, asked.connections), batches: {},
      incident: Object.fromEntries((asked.incidentOf ?? []).map((id) => [id, Object.values(connections).filter((c: any) => c.fromId === id || c.toId === id)])),
    }))
  }
}

async function pause(...delays: number[]): Promise<void> {
  for (const ms of delays) await new Promise((resolve) => setTimeout(resolve, ms))
}
const settleWrites = () => pause(300, 0, 0, 100, 0, 0)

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

/** Marie's tab on V1, D open, its shapes and `o-c` / `o-d` in the store: what
 * a render and the drop of an off-window object put there. */
async function openOnV1(graph: Graph): Promise<void> {
  serve(graph, 'V1')
  readModel(null)
  const { startBridge, isBootFromServerActive, getActiveDiagramHandle, seedObjectForEdit, seedConnectionForEdit } = await import('./bridge')
  await startBridge(REF)
  expect(isBootFromServerActive(), 'void-run guard: boot-from-server').toBe(true)
  store().setCurrentDiagram(D)
  await vi.waitFor(() => expect(getActiveDiagramHandle()?.documentId).toBe(graph.doc.documentId), { timeout: 5_000 })
  for (const [id, x] of [['o-a', 0], ['o-b', 300], ['o-c', 600], ['o-d', 900]] as const) seedObjectForEdit(object(id, x) as any)
  for (const link of graph.links) seedConnectionForEdit({ ...link } as any)
  await settleWrites()
}

type Way = 'follow' | 'reload'

/** Moves each per-tab journal of this page under another tab's key. */
async function forgetTab(): Promise<void> {
  const { entityIntentTabId } = await import('./entityIntents')
  const kv = workspaceKvStore('default/V1')
  for (const prefix of TAB_JOURNALS) {
    const own = await kv.get<unknown[]>(`${prefix}:tab:${entityIntentTabId}`)
    if (!own?.length) continue
    await kv.set(`${prefix}:tab:closed-tab`, own)
    await kv.del(`${prefix}:tab:${entityIntentTabId}`)
    await kv.set(`${prefix}:tabs`, ['closed-tab'])
  }
  await forgetMemory()
}

/** What the page held in memory is gone: only the disk is left. */
async function forgetMemory(): Promise<void> {
  const { pendingEntityIntents } = await import('./entityIntents')
  const { diagramMemberIntents } = await import('./diagramMemberIntents')
  for (const journal of [pendingEntityIntents, diagramMemberIntents]) journal.__forgetInMemoryForTest(workspaceRefKey(REF))
}

/** The default moves to V2 and Marie's tab gets there. */
async function moveTo(graph: Graph, way: Way, open: string | null = D, answering = true): Promise<void> {
  readModel(answering ? graph : null)
  const { startBridge, stopBridge } = await import('./bridge')
  if (way === 'reload') {
    stopBridge()
    await settleWrites()
    resetStores()
    await forgetMemory()
    serve(graph, 'V2')
    await startBridge(REF)
  } else {
    vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V2' as any)
    serve(graph, 'V2')
    noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
  }
  // Without the address bar a live follow opens the first diagram of the list.
  const { getActiveDiagramHandle } = await import('./bridge')
  await vi.waitFor(() => {
    expect(resolvedWorkspaceFor(REF)?.versionId, 'the tab is on V2').toBe('V2')
    expect([graph.doc.documentId, graph.other.documentId]).toContain(getActiveDiagramHandle()?.documentId)
  }, { timeout: 10_000 })
  if (!open) return
  store().setCurrentDiagram(open)
  await vi.waitFor(() => expect(getActiveDiagramHandle()?.documentId, `${open} is open on V2`)
    .toBe((open === D ? graph.doc : graph.other).documentId), { timeout: 10_000 })
}

/** This tab is closed; what it left on the disk is another tab's from now on,
 * and its memory is gone. */
async function closeTab(): Promise<void> {
  const { stopBridge } = await import('./bridge')
  stopBridge()
  await settleWrites()
  resetStores()
  await forgetTab()
}

/** The carry and its replays are asynchronous: poll, then let late writes land. */
async function eventually(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 6_000 })
  await settleWrites()
  check()
}

describe('a diagram’s members changed offline follow the default version (boot-from-server)', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    setActiveWorkspaceRef(REF)
    await forgetMemory()
    reads.registryDown = false
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    resetStores()
    useEpochOverridesStore.setState({ rows: [] } as any)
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
    repoModule.activeDocumentShare.beginSession('rc21: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    __resetDurabilityNamespacesForTest()
    localStorage.clear()
    vi.restoreAllMocks()
  })

  for (const way of ['follow', 'reload'] as Way[]) {
    describe(way, () => {
      it('an object and a connection CREATED offline are on the diagram, at their place', async () => {
        const v1 = versionGraph()
        const v2 = versionGraph()
        await openOnV1(v1)
        const n = store().addObject({ type: 'system', name: 'Made offline', description: '', ...box(450) } as any)
        const link = store().addConnection({ fromId: n, toId: 'o-a', label: 'made offline' } as any)
        await vi.waitFor(() => expect(members(v1.doc)).toEqual({ objects: ['o-a', 'o-b', n], connections: [LINK.id, link] }), { timeout: 5_000 })
        expect(shown().objectIds, 'positive control: on her diagram').toContain(n)

        await moveTo(v2, way)
        await vi.waitFor(() => expect(read(v2.objectHead).objects[n]?.name, 'positive control: the entity itself is carried').toBe('Made offline'), { timeout: 10_000 })
        await vi.waitFor(() => expect(read(v2.connectionHead).connections[link]?.label).toBe('made offline'), { timeout: 10_000 })
        await eventually(() => {
          expect(members(v2.doc), 'V2’s diagram').toEqual({ objects: ['o-a', 'o-b', n], connections: [LINK.id, link] })
          expect(read(v2.doc).layouts[n]?.position, 'at its place').toEqual(box(450).position)
        })
      })

      it('an EXISTING object ADDED offline is on the diagram, at its place', async () => {
        const v1 = versionGraph()
        const v2 = versionGraph()
        await openOnV1(v1)
        // The canvas drop: move first, then add (`CanvasView`).
        store().moveObject('o-c', { x: 620, y: 80 })
        store().addObjectToDiagram('o-c')
        await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })
        expect(shown().objectIds, 'positive control: on her diagram').toContain('o-c')

        await moveTo(v2, way)
        await eventually(() => {
          expect(members(v2.doc).objects, 'V2’s diagram').toEqual(['o-a', 'o-b', 'o-c'])
          expect(read(v2.doc).layouts['o-c']?.position, 'at its place').toEqual({ x: 620, y: 80 })
          expect(shown().objectIds, 'on the canvas').toEqual(['o-a', 'o-b', 'o-c'])
        })
      })

      it('an EXISTING object TAKEN OFF offline is off the diagram, with the connection it took along', async () => {
        const v1 = versionGraph()
        const v2 = versionGraph()
        await openOnV1(v1)
        store().removeObjectsFromDiagram(['o-b'])
        await vi.waitFor(() => expect(members(v1.doc)).toEqual({ objects: ['o-a'], connections: [] }), { timeout: 5_000 })
        expect(shown().objectIds, 'positive control: off her diagram').not.toContain('o-b')

        await moveTo(v2, way)
        await eventually(() => {
          expect(members(v2.doc), 'V2’s diagram').toEqual({ objects: ['o-a'], connections: [] })
          expect([shown().objectIds, shown().connectionIds], 'on the canvas').toEqual([['o-a'], []])
        })
        // Taken off a diagram, not deleted from the model.
        expect([...read(v2.meta).deletedObjectIds], 'the model keeps it').toEqual([])
      })

      it('a CONNECTION alone taken off offline is off the diagram, its ends stay', async () => {
        const v1 = versionGraph()
        const v2 = versionGraph()
        await openOnV1(v1)
        store().removeConnectionFromDiagram(LINK.id)
        await vi.waitFor(() => expect(members(v1.doc).connections).toEqual([]), { timeout: 5_000 })

        await moveTo(v2, way)
        await eventually(() => {
          expect(members(v2.doc), 'V2’s diagram').toEqual({ objects: ['o-a', 'o-b'], connections: [] })
        })
      })

      it('a colleague’s members stay as they left them, and nothing is listed twice', async () => {
        const v1 = versionGraph()
        const v2 = versionGraph()
        // In V2, Paul drew c himself and took b off, with its link.
        paulDraws(v2, { objectIds: ['o-a', 'o-c'], connectionIds: [] })
        await openOnV1(v1)
        store().addObjectToDiagram('o-c')
        store().addObjectToDiagram('o-d')
        await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b', 'o-c', 'o-d']), { timeout: 5_000 })

        await moveTo(v2, way)
        await eventually(() => {
          expect(members(v2.doc), 'V2’s diagram').toEqual({ objects: ['o-a', 'o-c', 'o-d'], connections: [] })
        })
      })

      it('the registry entry that mirrors the diagram’s lists follows too', async () => {
        const v1 = versionGraph()
        const v2 = versionGraph()
        await openOnV1(v1)
        store().addObjectToDiagram('o-c')
        await vi.waitFor(() => expect(entry(v1).objectIds.map(String), 'positive control: V1’s entry').toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })

        await moveTo(v2, way)
        await eventually(() => {
          expect(entry(v2).objectIds.map(String), 'V2’s entry').toEqual(['o-a', 'o-b', 'o-c'])
        })
      })

      it('a diagram that is NOT open when the default moves is brought up to date all the same', async () => {
        const v1 = versionGraph()
        const v2 = versionGraph()
        await openOnV1(v1)
        store().addObjectToDiagram('o-c')
        store().removeObjectsFromDiagram(['o-b'])
        await vi.waitFor(() => expect(members(v1.doc)).toEqual({ objects: ['o-a', 'o-c'], connections: [] }), { timeout: 5_000 })

        await moveTo(v2, way, ELSEWHERE)
        await eventually(() => {
          expect(members(v2.doc), 'V2’s diagram').toEqual({ objects: ['o-a', 'o-c'], connections: [] })
        })
        expect(members(v2.other).objects, 'the other diagram is untouched').toEqual(['o-a'])
      })

      it('a tab closed as soon as it reaches V2 finishes the carry at its next start', async () => {
        const v1 = versionGraph()
        const v2 = versionGraph()
        await openOnV1(v1)
        store().addObjectToDiagram('o-c')
        store().removeObjectsFromDiagram(['o-b'])
        await vi.waitFor(() => expect(members(v1.doc)).toEqual({ objects: ['o-a', 'o-c'], connections: [] }), { timeout: 5_000 })

        await moveTo(v2, way, null)
        await moveTo(v2, 'reload')
        await eventually(() => {
          expect(members(v2.doc), 'V2’s diagram').toEqual({ objects: ['o-a', 'o-c'], connections: [] })
        })
      })

      it('a diagram V2 does not have is named in the review, and not made again', async () => {
        const v1 = versionGraph()
        const v2 = versionGraph({ withDiagram: false })
        await openOnV1(v1)
        store().addObjectToDiagram('o-c')
        await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })

        await moveTo(v2, way, null)
        await eventually(() => {
          expect(JSON.stringify(useEpochOverridesStore.getState().rows), 'a row names the diagram').toContain('Shared')
        })
        expect(Object.keys(read(v2.shard).diagrams), 'the diagram is not made again').toEqual([ELSEWHERE])
      })

      it('groups: one put on, one taken off with the connection that ends on it', async () => {
        const v1 = versionGraph({ groups: true })
        const v2 = versionGraph({ groups: true })
        await openOnV1(v1)
        store().addGroupToDiagram('g-2')
        store().removeGroupFromDiagram('g-1')
        const drawn = (graph: Graph) => ({ ...members(graph.doc), groups: [...read(graph.doc).groupIds].map(String) })
        const wanted = { objects: ['o-a', 'o-b'], connections: [LINK.id], groups: ['g-2'] }
        await vi.waitFor(() => expect(drawn(v1)).toEqual(wanted), { timeout: 5_000 })

        await moveTo(v2, way)
        await eventually(() => { expect(drawn(v2), 'V2’s diagram').toEqual(wanted) })
      })

      describe('a summary workspace: the version is a copy with the whole history', () => {
        /** c was on D once, and taken off long before the copy. */
        const pair = (withDiagram = true) => {
          const v1 = versionGraph({ summary: true })
          v1.doc.change((doc: any) => { doc.objectIds.push('o-c') })
          v1.doc.change((doc: any) => { doc.objectIds.splice(2, 1) })
          return { v1, v2: versionGraph({ summary: true, historyOf: v1, withDiagram }) }
        }

        it('an object put on, one taken off with its connection, and nothing written in the registry', async () => {
          const { v1, v2 } = pair()
          await openOnV1(v1)
          store().addObjectToDiagram('o-c')
          store().removeObjectsFromDiagram(['o-b'])
          await vi.waitFor(() => expect(members(v1.doc)).toEqual({ objects: ['o-a', 'o-c'], connections: [] }), { timeout: 5_000 })
          const registry = JSON.stringify(read(v2.shard))

          await moveTo(v2, way)
          await eventually(() => {
            expect(members(v2.doc), 'V2’s diagram').toEqual({ objects: ['o-a', 'o-c'], connections: [] })
          })
          expect(JSON.stringify(read(v2.shard)), 'the server’s registry').toBe(registry)
        })

        it('what a colleague took off after the copy stays off', async () => {
          const { v1, v2 } = pair()
          v2.doc.change((doc: any) => { doc.objectIds.splice(1, 1); doc.connectionIds.splice(0, 1) })
          await openOnV1(v1)
          store().addObjectToDiagram('o-c')
          await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })

          await moveTo(v2, way)
          await eventually(() => {
            expect(members(v2.doc), 'V2’s diagram').toEqual({ objects: ['o-a', 'o-c'], connections: [] })
          })
        })

        it('a diagram the server no longer has is named in the review', async () => {
          const { v1, v2 } = pair(false)
          await openOnV1(v1)
          store().addObjectToDiagram('o-c')
          await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })

          await moveTo(v2, way, null)
          await eventually(() => {
            expect(JSON.stringify(useEpochOverridesStore.getState().rows), 'a row names the diagram').toContain('Shared')
          })
        })
      })

      it('two tabs: what the closed one did is finished by the next', async () => {
        const v1 = versionGraph()
        const v2 = versionGraph()
        await openOnV1(v1)
        store().addObjectToDiagram('o-c')
        await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })
        await closeTab()
        await openOnV1(v1)
        store().removeObjectsFromDiagram(['o-b'])
        await vi.waitFor(() => expect(members(v1.doc)).toEqual({ objects: ['o-a', 'o-c'], connections: [] }), { timeout: 5_000 })

        await moveTo(v2, way)
        await eventually(() => {
          expect(members(v2.doc), 'V2’s diagram').toEqual({ objects: ['o-a', 'o-c'], connections: [] })
        })
      })
    })
  }

  /** Paul draws c → b in V2: in the model, and on D when `onD`. */
  const PAUL = { id: 'k-cb', fromId: 'o-c', toId: 'o-b', label: 'Paul’s' }
  function paulConnects(graph: Graph, { onD = true } = {}): void {
    graph.connectionHead.change((doc: any) => { doc.connections[PAUL.id] = { ...PAUL } })
    if (onD) paulDraws(graph, { objectIds: ['o-a', 'o-b', 'o-c'], connectionIds: [LINK.id, PAUL.id] })
  }
  const review = () => useEpochOverridesStore.getState()
  const kept = { objects: ['o-a', 'o-b', 'o-c'], connections: [LINK.id, PAUL.id] }
  const pendingMembers = async () => (await import('./diagramMemberIntents')).diagramMemberIntents.pendingCount(workspaceRefKey(REF))
  /** Marie takes b off D on V1; the default moves to `v2`. */
  async function takeOffThenMove(v2: Graph, open: string = D, answering = true): Promise<void> {
    const v1 = versionGraph()
    await openOnV1(v1)
    store().removeObjectsFromDiagram(['o-b'])
    await vi.waitFor(() => expect(members(v1.doc)).toEqual({ objects: ['o-a'], connections: [] }), { timeout: 5_000 })
    await moveTo(v2, 'follow', open, answering)
  }

  describe('choice A: Paul connected on this diagram what Marie took off', () => {
    it('it stays with its connections, and the removal is offered, checked, naming them', async () => {
      const v2 = versionGraph()
      paulConnects(v2)
      await takeOffThenMove(v2)
      await eventually(() => {
        expect(review().rows.map((row) => [row.reason, row.entityId])).toEqual([['diagram-member', 'o-b']])
      })
      expect(members(v2.doc)).toEqual(kept)
      expect(await pendingMembers(), 'the row holds it now, the badge does not').toBe(0)
      const [row] = review().rows
      expect([...review().checked]).toEqual([row!.id])
      expect((row!.lateValue as any).connections.map((c: any) => [c.id, c.fromId, c.toId])).toEqual([[PAUL.id, 'o-c', 'o-b'], [LINK.id, 'o-a', 'o-b']])
    })

    for (const open of [D, ELSEWHERE]) {
      it(`re-applied with ${open === D ? 'the diagram open' : 'ANOTHER diagram open'}: off the diagram with its connections, still in the model, no new row`, async () => {
        const v2 = versionGraph()
        paulConnects(v2)
        await takeOffThenMove(v2, open)
        await vi.waitFor(() => expect(review().rows).toHaveLength(1), { timeout: 6_000 })
        const { reapplyChecked } = await import('./epochOverridesController')
        const click = Date.now()
        expect((await reapplyChecked())?.reapplied).toHaveLength(1)
        const { lastGestures, memberKey } = await import('./diagramMemberIntents')
        const told = (await lastGestures(workspaceRefKey(REF)))[memberKey({ diagramId: D, list: 'objectIds', id: 'o-b' })]
        expect([told?.present, (told?.recordedAt ?? 0) >= click], 'the other tabs are told of the click').toEqual([false, true])
        await eventually(() => {
          expect(members(v2.doc)).toEqual({ objects: ['o-a', 'o-c'], connections: [] })
          expect(entry(v2).objectIds.map(String), 'the registry’s copy').toEqual(['o-a', 'o-c'])
        })
        expect(review().rows).toEqual([])
        expect([[...read(v2.meta).deletedObjectIds], [...read(v2.meta).deletedConnectionIds]], 'the model keeps them').toEqual([[], []])
        if (open === D) expect(shown().objectIds, 'on the canvas').toEqual(['o-a', 'o-c'])
      })
    }

    it('re-applied after one more connection was drawn: asked again, naming it, then done', async () => {
      const v2 = versionGraph()
      paulConnects(v2)
      await takeOffThenMove(v2)
      await vi.waitFor(() => expect(review().rows).toHaveLength(1), { timeout: 6_000 })
      const { heldConnectionsShown, reapplyChecked } = await import('./epochOverridesController')
      expect(heldConnectionsShown(review().rows[0]!).map((c) => c.id)).toEqual([LINK.id, PAUL.id])
      v2.connectionHead.change((doc: any) => { doc.connections['k-ba'] = { id: 'k-ba', fromId: 'o-b', toId: 'o-a' } })
      v2.doc.change((doc: any) => { doc.connectionIds.push('k-ba') })
      expect((await reapplyChecked())?.reapplied).toEqual([])
      await settleWrites()
      expect(members(v2.doc).objects, 'nothing done').toEqual(kept.objects)
      expect(review().checked.size, 'still checked: the next click asks for it').toBe(1)
      expect(heldConnectionsShown(review().rows[0]!).map((c) => c.id)).toEqual([LINK.id, 'k-ba', PAUL.id].sort())
      expect((await reapplyChecked())?.reapplied).toHaveLength(1)
      await eventually(() => { expect(members(v2.doc)).toEqual({ objects: ['o-a', 'o-c'], connections: [] }) })
    })

    it('discarded: the diagram stays as it is, for good', async () => {
      const v2 = versionGraph()
      paulConnects(v2)
      await takeOffThenMove(v2)
      await vi.waitFor(() => expect(review().rows).toHaveLength(1), { timeout: 6_000 })
      await (await import('./epochOverridesController')).dismissAll()
      await settleWrites()
      expect(review().rows).toEqual([])
      await moveTo(v2, 'reload')
      await settleWrites()
      expect([members(v2.doc), review().rows]).toEqual([kept, []])
    })

    it('a connection of his elsewhere in the model holds nothing', async () => {
      const v2 = versionGraph()
      paulConnects(v2, { onD: false })
      await takeOffThenMove(v2)
      await eventually(() => { expect(members(v2.doc)).toEqual({ objects: ['o-a'], connections: [] }) })
      expect(review().rows).toEqual([])
    })

    it('a server that cannot say what touches it: it waits, counted by the badge, then is decided', async () => {
      const v2 = versionGraph()
      paulConnects(v2)
      await takeOffThenMove(v2, D, false)
      await settleWrites()
      expect([members(v2.doc), review().rows, await pendingMembers()]).toEqual([kept, [], 2])
      readModel(v2)
      await eventually(() => { expect(review().rows.map((row) => row.entityId)).toEqual(['o-b']) })
      expect([members(v2.doc), await pendingMembers()]).toEqual([kept, 0])
    }, 20_000)
  })

  it('an object a colleague took off in V2 and Marie had put on: offered; re-applied, it is back at its place', async () => {
    const v1 = versionGraph({ summary: true })
    const v2 = versionGraph({ summary: true, historyOf: v1 })
    // Paul put c on and off again after the copy.
    v2.doc.change((doc: any) => { doc.objectIds.push('o-c') })
    v2.doc.change((doc: any) => { doc.objectIds.splice(2, 1) })
    await openOnV1(v1)
    store().moveObject('o-c', { x: 620, y: 80 })
    store().addObjectToDiagram('o-c')
    await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })
    await moveTo(v2, 'follow')
    await eventually(() => { expect(review().rows.map((row) => (row.lateValue as any).why)).toEqual(['taken-off']) })
    expect(members(v2.doc).objects).toEqual(['o-a', 'o-b'])
    await (await import('./epochOverridesController')).reapplyChecked()
    await eventually(() => {
      expect(members(v2.doc).objects).toEqual(['o-a', 'o-b', 'o-c'])
      expect(read(v2.doc).layouts['o-c']?.position).toEqual({ x: 620, y: 80 })
      expect(shown().objectIds).toEqual(['o-a', 'o-b', 'o-c'])
    })
  })

  it('a server that fails (503) proves no diagram missing: it waits, then the diagram is brought up to date', async () => {
    const v1 = versionGraph({ summary: true })
    const v2 = versionGraph({ summary: true, historyOf: v1 })
    await openOnV1(v1)
    store().addObjectToDiagram('o-c')
    await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })
    reads.registryDown = true
    await moveTo(v2, 'follow', null)
    await settleWrites()
    expect([review().rows, await pendingMembers(), members(v2.doc).objects]).toEqual([[], 1, ['o-a', 'o-b']])
    reads.registryDown = false
    await eventually(() => { expect(members(v2.doc).objects).toEqual(['o-a', 'o-b', 'o-c']) })
  })

  it.together((it) => {
  describe('the same version, reopened', () => {
    for (const [title, gesture, colleague, end] of [
      ['put on, then taken off by a colleague: stays off', () => store().addObjectToDiagram('o-c'), { objectIds: ['o-a', 'o-b'], connectionIds: [LINK.id] }, { objects: ['o-a', 'o-b'], connections: [LINK.id] }],
      ['taken off, then put back by a colleague: stays on', () => store().removeObjectsFromDiagram(['o-b']), { objectIds: ['o-a', 'o-b'], connectionIds: [] }, { objects: ['o-a', 'o-b'], connections: [] }],
    ] as const) {
      it(title, async () => {
        const v1 = versionGraph()
        await openOnV1(v1)
        const before = JSON.stringify(members(v1.doc))
        gesture()
        await vi.waitFor(() => expect(JSON.stringify(members(v1.doc)), 'positive control: written').not.toBe(before), { timeout: 5_000 })
        await settleWrites()
        await closeTab()
        paulDraws(v1, { objectIds: [...colleague.objectIds], connectionIds: [...colleague.connectionIds] })
        await openOnV1(v1)
        await settleWrites()
        expect(members(v1.doc)).toEqual(end)
        expect(review().rows).toEqual([])
      })
    }
  })
  })

  it('a diagram that is not open takes what is put on and off it: its document and the registry’s copy', async () => {
    const v1 = versionGraph()
    await openOnV1(v1)
    readModel(v1, 'V1')
    store().addObjectToDiagram('o-c', ELSEWHERE)
    store().removeObjectFromDiagram('o-a', ELSEWHERE)
    await eventually(() => {
      expect([members(v1.other).objects, read(v1.shard).diagrams[ELSEWHERE].objectIds.map(String)]).toEqual([['o-c'], ['o-c']])
    })
  })

  it('put on yesterday’s diagram what was taken off before: the last gesture is carried', async () => {
    const v1 = versionGraph()
    const v2 = versionGraph()
    await openOnV1(v1)
    store().removeObjectsFromDiagram(['o-b'])
    await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a']), { timeout: 5_000 })
    store().addObjectToDiagram('o-b')
    await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b']), { timeout: 5_000 })
    await moveTo(v2, 'follow')
    await settleWrites()
    expect(members(v2.doc).objects).toEqual(['o-a', 'o-b'])
    expect([await pendingMembers(), review().rows]).toEqual([0, []])
  })

  it('two OPEN tabs: the other one put it back later, and is done with it; this one’s older removal does not win', async () => {
    const v1 = versionGraph()
    const v2 = versionGraph()
    await openOnV1(v1)
    store().removeObjectsFromDiagram(['o-b'])
    await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a']), { timeout: 5_000 })
    // The other tab: its own journal, the same browser. Its record is gone
    // (confirmed, released) before this tab replays.
    const { DiagramMemberIntents, noteLastGestures } = await import('./diagramMemberIntents')
    const other = new DiagramMemberIntents('another-open-tab')
    const back = (list: 'objectIds' | 'connectionIds', id: string) => other.record(workspaceRefKey(REF),
      { diagramId: D, diagramName: 'Shared', list, id, entityName: id, present: true }, Date.now())
    await noteLastGestures(workspaceRefKey(REF), [back('objectIds', 'o-b'), back('connectionIds', LINK.id)])

    await moveTo(v2, 'follow')
    await vi.waitFor(async () => { expect(await pendingMembers()).toBe(0) }, { timeout: 6_000 })
    await settleWrites()
    expect([members(v2.doc), review().rows]).toEqual([{ objects: ['o-a', 'o-b'], connections: [LINK.id] }, []])
    expect(shown().objectIds, 'on her canvas too').toEqual(['o-a', 'o-b'])
  })

  it('two OPEN tabs, opposite gestures at the same instant: the object is kept, and its removal is offered', async () => {
    const v1 = versionGraph()
    const v2 = versionGraph()
    await openOnV1(v1)
    store().removeObjectsFromDiagram(['o-b'])
    await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a']), { timeout: 5_000 })
    const { diagramMemberIntents, DiagramMemberIntents, noteLastGestures } = await import('./diagramMemberIntents')
    const other = new DiagramMemberIntents('another-open-tab')
    await noteLastGestures(workspaceRefKey(REF), diagramMemberIntents.serialize(workspaceRefKey(REF)).map((mine) =>
      other.record(workspaceRefKey(REF), { diagramId: D, diagramName: 'Shared', list: mine.list, id: mine.id, entityName: mine.id, present: true }, mine.recordedAt)))

    await moveTo(v2, 'follow')
    await eventually(() => { expect(review().rows.map((row) => row.entityId).sort()).toEqual([LINK.id, 'o-b']) })
    expect(members(v2.doc)).toEqual({ objects: ['o-a', 'o-b'], connections: [LINK.id] })
    expect(review().rows.map((row) => row.lateValue)).toEqual([
      expect.objectContaining({ why: 'contested', present: false }), expect.objectContaining({ why: 'contested', present: false }),
    ])
  })

  it('the same instant, a copy whose history holds the removal: the object is kept all the same', async () => {
    const v1 = versionGraph({ summary: true })
    await openOnV1(v1)
    store().removeObjectsFromDiagram(['o-b'])
    await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a']), { timeout: 5_000 })
    await settleWrites()
    const v2 = versionGraph({ summary: true, historyOf: v1 })
    const { diagramMemberIntents, DiagramMemberIntents, noteLastGestures } = await import('./diagramMemberIntents')
    const other = new DiagramMemberIntents('another-open-tab')
    await noteLastGestures(workspaceRefKey(REF), diagramMemberIntents.serialize(workspaceRefKey(REF)).map((mine) =>
      other.record(workspaceRefKey(REF), { diagramId: D, diagramName: 'Shared', list: mine.list, id: mine.id, entityName: mine.id, present: true }, mine.recordedAt)))
    await moveTo(v2, 'follow')
    await eventually(() => { expect(members(v2.doc).objects).toEqual(['o-a', 'o-b']) })
  })

  for (const open of [D, ELSEWHERE]) {
    it(`a closed tab left an older removal it never wrote; another tab put the object back since (${open} open)`, async () => {
      const { diagramMemberIntents, DiagramMemberIntents, noteLastGestures } = await import('./diagramMemberIntents')
      const v1 = versionGraph()
      const key = workspaceRefKey(REF)
      const at = Date.now() - 60_000
      const b = { diagramId: D, diagramName: 'Shared', list: 'objectIds' as const, id: 'o-b', entityName: 'b' }
      const left = new DiagramMemberIntents('closed-tab').record(key, { ...b, present: false, writtenInWorkspace: 'default/V1' }, at)
      await noteLastGestures(key, [left, new DiagramMemberIntents('another-open-tab').record(key, { ...b, present: true }, at + 5_000)])
      diagramMemberIntents.hydrate(key, [left])
      serve(v1, 'V1')
      readModel(v1, 'V1')
      const { startBridge } = await import('./bridge')
      await startBridge(REF)
      store().setCurrentDiagram(open)
      await vi.waitFor(async () => { expect(await pendingMembers()).toBe(0) }, { timeout: 6_000 })
      await settleWrites()
      expect([members(v1.doc).objects, review().rows]).toEqual([['o-a', 'o-b'], []])
    })
  }

  it('a gesture on the canvas is told to the other tabs', async () => {
    const v1 = versionGraph()
    await openOnV1(v1)
    store().removeObjectsFromDiagram(['o-b'])
    const { lastGestures, memberKey } = await import('./diagramMemberIntents')
    await vi.waitFor(async () => {
      expect((await lastGestures(workspaceRefKey(REF)))[memberKey({ diagramId: D, list: 'objectIds', id: 'o-b' })]?.present).toBe(false)
    })
  })

  it('the session stops while a source document is awaited: the next one is not withheld from the session that follows', async () => {
    const v1 = versionGraph({ summary: true })
    const v2 = versionGraph({ summary: true, historyOf: v1 })
    await openOnV1(v1)
    store().addObjectToDiagram('o-c')
    store().addObjectToDiagram('o-d')
    await vi.waitFor(() => expect(members(v1.doc).objects).toContain('o-d'), { timeout: 5_000 })
    const { stopBridge } = await import('./bridge')
    stopBridge()
    await settleWrites()
    const { generateAutomergeUrl, parseAutomergeUrl } = await import('@automerge/automerge-repo')
    const { entityIntentTabId } = await import('./entityIntents')
    const { diagramMemberIntents } = await import('./diagramMemberIntents')
    // o-c was made on an older version's document, which nobody can read.
    const lost = parseAutomergeUrl(generateAutomergeUrl()).documentId
    const kv = workspaceKvStore('default/V1')
    await kv.del('pending-durable-heads:v1')
    await kv.set(`${TAB_JOURNALS[0]}:tab:${entityIntentTabId}`, diagramMemberIntents.serialize(workspaceRefKey(REF))
      .map((record) => ({ ...record, expressedIn: {}, ...(record.id === 'o-c' ? { sourceDocId: lost } : {}) }))
      .sort((a, b) => a.id.localeCompare(b.id)))
    const { activeDocumentShare } = repoModule
    const withheld = vi.spyOn(activeDocumentShare, 'withhold')
    const moving = moveTo(v2, 'reload').catch(() => undefined)
    await vi.waitFor(() => expect(withheld.mock.calls.flatMap(([ids]) => [...ids])).toContain(lost), { timeout: 15_000 })
    stopBridge()
    await moving
    await pause(6_000)
    expect(activeDocumentShare.isWithheld(v1.doc.documentId)).toBe(false)
  }, 60_000)

  it('a diagram a colleague deletes while the gesture waits is named in the review; nothing keeps saving', async () => {
    const v1 = versionGraph()
    await openOnV1(v1)
    readModel(v1, 'V1')
    v1.shard.change((doc: any) => { delete doc.diagrams[ELSEWHERE] })
    store().addObjectToDiagram('o-c', ELSEWHERE)
    expect(await pendingMembers(), 'positive control: journaled').toBe(1)
    await eventually(() => { expect(review().rows.map((row) => row.reason)).toEqual(['diagram-missing']) })
    expect(await pendingMembers()).toBe(0)
  })

  it('the default goes back: the diagram the gesture was made on is on the wire again', async () => {
    const v1 = versionGraph({ summary: true })
    const v2 = versionGraph({ summary: true, historyOf: v1 })
    await openOnV1(v1)
    store().addObjectToDiagram('o-c')
    await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })
    // V1 confirmed the document (the gesture itself was held): in no ledger any
    // more, so only the replay withholds it.
    const { stopBridge } = await import('./bridge')
    stopBridge()
    await settleWrites()
    await workspaceKvStore('default/V1').del('pending-durable-heads:v1')
    const { activeDocumentShare } = repoModule
    const withheld = vi.spyOn(activeDocumentShare, 'withhold')
    await moveTo(v2, 'reload')
    await eventually(() => { expect(members(v2.doc).objects).toEqual(['o-a', 'o-b', 'o-c']) })
    expect(withheld.mock.calls.flatMap(([ids]) => [...ids]), 'positive control: kept off V2’s socket').toContain(v1.doc.documentId)
    expect(activeDocumentShare.isWithheld(v1.doc.documentId)).toBe(true)
    stopBridge()
    expect(activeDocumentShare.isWithheld(v1.doc.documentId)).toBe(false)
  })

  it('a connection Marie DELETED from the model is not taken for a colleague’s', async () => {
    // As shipped: a delete is replayed only over documents the server vouches for.
    localStorage.setItem('maplespire:serverReadModel', 'true')
    const v1 = versionGraph()
    const v2 = versionGraph()
    await openOnV1(v1)
    store().deleteConnection(LINK.id)
    store().removeObjectsFromDiagram(['o-b'])
    await vi.waitFor(() => expect(members(v1.doc)).toEqual({ objects: ['o-a'], connections: [] }), { timeout: 5_000 })
    await moveTo(v2, 'follow')
    await eventually(() => { expect(members(v2.doc).objects).toEqual(['o-a']) })
    expect(review().rows).toEqual([])
  })

  it('put on and taken off before anything is written: nothing stays pending', async () => {
    const v1 = versionGraph()
    await openOnV1(v1)
    readModel(v1, 'V1')
    store().addObjectToDiagram('o-c')
    store().removeObjectsFromDiagram(['o-c'])
    expect(await pendingMembers(), 'positive control: journaled').toBe(1)
    await vi.waitFor(async () => { expect(await pendingMembers()).toBe(0) }, { timeout: 5_000 })
    expect(members(v1.doc).objects).toEqual(['o-a', 'o-b'])
  })

  it('an object DELETED is not journaled as taken off, nor its connections', async () => {
    const v1 = versionGraph()
    await openOnV1(v1)
    store().deleteObject('o-b')
    await settleWrites()
    const { diagramMemberIntents } = await import('./diagramMemberIntents')
    expect(diagramMemberIntents.pendingCount(workspaceRefKey(REF)) + diagramMemberIntents.sentCount(workspaceRefKey(REF))).toBe(0)
  })

  // What surviving mutants broke.
  const jr = async () => (await import('./diagramMemberIntents')).diagramMemberIntents
  const KEY2 = workspaceRefKey(REF)
  const rowsNow = () => review().rows.map((row) => [row.reason, row.entityId])
  const undoReady = () => useUIStore.setState({ currentView: 'diagram', currentFlowId: null } as any)

  const createFailing = () => {
    const inner = createMemoryKvStore() as any
    const state: any = { fail: false, refused: 0 }
    state.store = new Proxy(inner, { get(t, p) {
      const v = t[p]
      if (typeof v !== 'function') return v
      return (...a: any[]) => {
        if (state.fail && p === 'update' && /overrid/i.test(String(a[0]))) { state.refused += 1; return Promise.reject(new Error('disk full')) }
        return v.apply(t, a)
      }
    } })
    return state
  }
  const paulConnects2 = (g: Graph) => {
    g.connectionHead.change((doc: any) => { doc.connections['k-cb'] = { id: 'k-cb', fromId: 'o-c', toId: 'o-b' } })
    paulDraws(g, { objectIds: ['o-a', 'o-b', 'o-c'], connectionIds: [LINK.id, 'k-cb'] })
  }


  describe('gaps left by surviving mutants', () => {
    it('undo of a removal, then redo', async () => {
      const v1 = versionGraph(); const v2 = versionGraph()
      await openOnV1(v1)
      undoReady()
      await pause(20)
      store().removeObjectsFromDiagram(['o-b'])
      await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a']), { timeout: 5_000 })
      expect(undoHistory.undo(), 'undo ran').toBe(true)
      await vi.waitFor(() => expect(members(v1.doc)).toEqual({ objects: ['o-a', 'o-b'], connections: [LINK.id] }), { timeout: 5_000 })
      await moveTo(v2, 'follow')
      await settleWrites()
      expect(members(v2.doc)).toEqual({ objects: ['o-a', 'o-b'], connections: [LINK.id] })
      expect(rowsNow()).toEqual([])
    }, 40_000)

    it('undo then redo, the removal is carried', async () => {
      const v1 = versionGraph(); const v2 = versionGraph()
      await openOnV1(v1)
      undoReady()
      await pause(20)
      store().removeObjectsFromDiagram(['o-b'])
      await pause(20)
      expect(undoHistory.undo()).toBe(true)
      await pause(20)
      expect(undoHistory.redo()).toBe(true)
      await vi.waitFor(() => expect(members(v1.doc)).toEqual({ objects: ['o-a'], connections: [] }), { timeout: 5_000 })
      await moveTo(v2, 'follow')
      await eventually(() => expect(members(v2.doc)).toEqual({ objects: ['o-a'], connections: [] }))
      expect(rowsNow()).toEqual([])
    }, 40_000)

    it('off the diagram, deleted, delete undone: in the model, off the diagram', async () => {
      const v1 = versionGraph(); const v2 = versionGraph()
      await openOnV1(v1)
      undoReady()
      await pause(20)
      store().removeObjectsFromDiagram(['o-b'])
      await settleWrites()
      store().deleteObject('o-b')
      await settleWrites()
      expect(undoHistory.undo()).toBe(true)
      expect(store().objects.some((o) => o.id === 'o-b'), 'restored').toBe(true)
      await settleWrites()
      await moveTo(v2, 'follow')
      await settleWrites()
      await pause(2500)
      expect(members(v2.doc)).toEqual({ objects: ['o-a'], connections: [] })
      expect([...read(v2.meta).deletedObjectIds]).toEqual([])
    }, 40_000)

    it('carried to V2, written there, closed before SENT, a colleague takes it off, reopened on V2', async () => {
      const v1 = versionGraph(); const v2 = versionGraph()
      await openOnV1(v1)
      store().addObjectToDiagram('o-c')
      await vi.waitFor(() => expect(members(v1.doc).objects).toContain('o-c'), { timeout: 5_000 })
      await settleWrites()
      const flush = vi.spyOn(repo, 'flush').mockImplementation(() => new Promise(() => undefined))
      await moveTo(v2, 'follow')
      await vi.waitFor(() => expect(members(v2.doc).objects).toContain('o-c'), { timeout: 6_000 })
      await pause(50)
      const { stopBridge } = await import('./bridge')
      stopBridge(); resetStores(); await forgetMemory(); flush.mockRestore()
      paulDraws(v2, { objectIds: ['o-a', 'o-b'], connectionIds: [LINK.id] })
      await moveTo(v2, 'reload')
      await settleWrites(); await pause(2500)
      expect(members(v2.doc).objects).toEqual(['o-a', 'o-b'])
    }, 40_000)

    it('the entity arrives after its diagram: written as soon as it is there', async () => {
      const v1 = versionGraph(); const v2 = versionGraph()
      v2.objectBase.change((doc: any) => { delete doc.objects['o-c'] })
      await openOnV1(v1)
      store().addObjectToDiagram('o-c')
      await vi.waitFor(() => expect(members(v1.doc).objects).toContain('o-c'), { timeout: 5_000 })
      await moveTo(v2, 'follow', D, false)
      await pause(7_000)
      expect(await (await jr()).pendingCount(KEY2)).toBe(1)
      const at = Date.now()
      v2.objectHead.change((doc: any) => { doc.objects['o-c'] = object('o-c', 600) })
      await vi.waitFor(() => expect(members(v2.doc).objects).toContain('o-c'), { timeout: 20_000 })
      expect(Date.now() - at).toBeLessThan(1_500)
    }, 40_000)

    it('deleting an object leaves the connections of a neighbour diagram this window does not hold', async () => {
      const far = { objectIds: ['o-a', 'o-d'], connectionIds: ['k-far'] }
      const v1 = versionGraph(); const v2 = versionGraph()
      for (const g of [v1, v2]) {
        g.connectionBase.change((doc: any) => { doc.connections['k-far'] = { id: 'k-far', fromId: 'o-a', toId: 'o-d' } })
        g.other.change((doc: any) => { doc.objectIds = [...far.objectIds]; doc.connectionIds = [...far.connectionIds] })
        g.shard.change((doc: any) => { doc.diagrams[ELSEWHERE].objectIds = [...far.objectIds]; doc.diagrams[ELSEWHERE].connectionIds = [...far.connectionIds] })
      }
      await openOnV1(v1)
      expect(store().connections.some((c) => c.id === 'k-far'), 'positive control: off this window').toBe(false)
      expect(store().diagrams.find((d) => d.id === ELSEWHERE)!.connectionIds, 'positive control: listed').toEqual(['k-far'])
      store().deleteObject('o-c')
      expect(store().diagrams.find((d) => d.id === ELSEWHERE)!.connectionIds, 'the store keeps it too').toEqual(['k-far'])
      await settleWrites()
      await moveTo(v2, 'follow')
      await settleWrites(); await pause(2500)
      expect(members(v2.other)).toEqual({ objects: far.objectIds, connections: far.connectionIds })
      expect(members(v1.other).connections).toEqual(far.connectionIds)
    }, 40_000)

    it('a connection this window does not hold leaves a list, whatever the reason: not a gesture to carry', async () => {
      const v1 = versionGraph()
      await openOnV1(v1)
      const journal = await jr()
      const list = (connectionIds: string[]) => useModelStore.setState((s) => ({
        diagrams: s.diagrams.map((d) => (d.id === ELSEWHERE ? { ...d, connectionIds } : d)),
      }))
      list(['k-far'])
      list([])
      expect(journal.pendingCount(KEY2)).toBe(0)
      store().addObjectToDiagram('o-c')
      expect(journal.pendingCount(KEY2), 'positive control: a gesture is journaled').toBe(1)
    }, 40_000)

    it('put on, then deleted from the model: no row about it', async () => {
      const v1 = versionGraph(); const v2 = versionGraph()
      await openOnV1(v1)
      store().addObjectToDiagram('o-c')
      await settleWrites()
      store().deleteObject('o-c')
      await settleWrites()
      await moveTo(v2, 'follow')
      await settleWrites(); await pause(2500)
      expect(rowsNow()).toEqual([])
      expect(members(v2.doc).objects).toEqual(['o-a', 'o-b'])
    }, 40_000)

    it('absence the server cannot prove deletes nothing', async () => {
      const v1 = versionGraph(); const v2 = versionGraph()
      v2.objectBase.change((doc: any) => { delete doc.objects['o-c'] })
      await openOnV1(v1)
      store().addObjectToDiagram('o-c')
      await vi.waitFor(() => expect(members(v1.doc).objects).toContain('o-c'), { timeout: 5_000 })
      await moveTo(v2, 'follow', null)
      const proved = reads.model
      reads.model = (i: string, n?: RequestInit) => { const r = proved(i, n) as any; return r ? { ...r, absenceProvable: false } : r }
      const journal = await jr()
      journal.__forgetInMemoryForTest(KEY2)
      const { firstChangeOf } = await import('./diagramMemberHistory')
      journal.hydrate(KEY2, [{ diagramId: D, diagramName: 'Shared', list: 'objectIds', id: 'o-c', entityName: 'c', present: true, base: false, sourceDocId: v1.doc.documentId, sourceFirstChange: firstChangeOf(v1.doc.doc()), workspaceKey: KEY2, carried: true, revision: 1, recordedAt: 5, by: 'x', owner: 'x' }])
      useEpochOverridesStore.setState({ rows: [] } as any)
      store().setCurrentDiagram(D)
      await settleWrites(); await pause(1500)
      expect(rowsNow()).toEqual([])
      expect(journal.pendingCount(KEY2)).toBe(1)
    }, 40_000)

    it('a history copy that already holds her gesture, undone there by a colleague: no row, his gesture stands', async () => {
      const v1 = versionGraph({ summary: true })
      await openOnV1(v1)
      store().addObjectToDiagram('o-c')
      await vi.waitFor(() => expect(members(v1.doc).objects).toContain('o-c'), { timeout: 5_000 })
      await settleWrites()
      const v2 = versionGraph({ summary: true, historyOf: v1 })
      v2.doc.change((doc: any) => { doc.objectIds.splice(2, 1) })
      await moveTo(v2, 'follow')
      await settleWrites(); await pause(2500)
      expect(members(v2.doc).objects).toEqual(['o-a', 'o-b'])
      expect(rowsNow()).toEqual([])
    }, 40_000)

    it('the row could not be recorded: the gesture stays pending, and is offered once it can', async () => {
      const v1 = versionGraph(); const v2 = versionGraph()
      paulConnects2(v2)
      await openOnV1(v1)
      store().removeObjectsFromDiagram(['o-b'])
      await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a']), { timeout: 5_000 })
      const base = createFailing()
      __setWorkspaceKvBaseForTest(base.store as any)
      base.fail = true
      await moveTo(v2, 'follow')
      await pause(1500)
      const during = [rowsNow(), await (await jr()).pendingCount(KEY2)]
      base.fail = false
      await pause(8000)
      expect(base.refused, 'positive control').toBeGreaterThan(0)
      expect(during).toEqual([[], 2])
      expect(rowsNow().length).toBe(1)
    }, 40_000)

    it('the badge: connected, everything else confirmed, one gesture waits', async () => {
      const v1 = versionGraph()
      await openOnV1(v1)
      const { apiFetch } = await import('../api/http')
      vi.mocked(apiFetch).mockImplementation(async (_i: any, init?: any) => {
        const { documents } = JSON.parse(String(init?.body ?? '{}'))
        if (!documents) throw new TypeError('Failed to fetch')
        return new Response(JSON.stringify({ documents: documents.map(({ documentId }: any) => ({ documentId, durable: true })) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      })
      const journal = await jr()
      try {
        store().addObjectToDiagram('o-c')
        await vi.waitFor(() => expect(useAutomergeStatus.getState().status, 'positive control: Synced').toBe('ready'), { timeout: 10_000 })
        await vi.waitFor(() => expect(journal.serialize(KEY2), 'released').toEqual([]), { timeout: 10_000 })
        journal.hydrate(KEY2, [{ diagramId: D, diagramName: '', list: 'objectIds', id: 'z', entityName: '', present: true, base: false, carried: true, sourceFirstChange: 'other', workspaceKey: KEY2, revision: 1, recordedAt: 1, by: 'x', owner: 'x' }])
        store().updateObject('o-a', { description: 'another round' } as any)
        const seen = new Set<string>()
        for (let i = 0; i < 60; i += 1) { await pause(50); seen.add(useAutomergeStatus.getState().status) }
        expect(useAutomergeStatus.getState().status).not.toBe('ready')
      } finally { vi.mocked(apiFetch).mockImplementation(async () => { throw new TypeError('Failed to fetch') }) }
    }, 40_000)

    it('she deleted the diagram herself, and the copy was made after: no question about it', async () => {
      const v1 = versionGraph(); const v2 = versionGraph({ withDiagram: false })
      await openOnV1(v1)
      store().addObjectToDiagram('o-c')
      await settleWrites()
      store().deleteDiagram(D)
      await settleWrites()
      await moveTo(v2, 'follow', null)
      await settleWrites(); await pause(2500)
      expect(rowsNow()).toEqual([])
      expect((await jr()).pendingCount(KEY2)).toBe(0)
    }, 40_000)
  })

  // What a pass could not finish is taken up again by itself: nothing else
  // moves in these cases (another gesture would hide a retry that is missing).
  describe('an unfinished pass is taken up again', () => {
    const stages = async () => (await jr()).serialize(KEY2).map((record) => [record.id, record.sent ? 'sent' : 'pending'])

    it('the registry cannot be read for a while: the gesture is not done with, then the registry’s copy follows', async () => {
      const v1 = versionGraph()
      await openOnV1(v1)
      const unreadable = vi.spyOn(v1.shard, 'doc').mockReturnValue(undefined as any)
      store().addObjectToDiagram('o-c')
      await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })
      // Past the retry the gesture itself armed (2 s): the next is the pass's own.
      await pause(3_000)
      expect(await stages()).toEqual([['o-c', 'pending']])
      unreadable.mockRestore()
      expect([...entry(v1).objectIds].map(String), 'positive control: not in the registry yet').toEqual(['o-a', 'o-b'])
      await vi.waitFor(() => expect([...entry(v1).objectIds].map(String)).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 6_000 })
      await vi.waitFor(async () => expect(await stages()).toEqual([['o-c', 'sent']]), { timeout: 2_000 })
    }, 40_000)

    it('the connection comes back: brought up to date at once, not at the next retry', async () => {
      const v1 = versionGraph({ summary: true })
      const v2 = versionGraph({ summary: true, historyOf: v1 })
      await openOnV1(v1)
      store().addObjectToDiagram('o-c')
      await vi.waitFor(() => expect(members(v1.doc).objects).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })
      reads.registryDown = true
      await moveTo(v2, 'follow', null)
      // Retries at about 2, 6 and 14 s: this is between the last two.
      await pause(8_000)
      expect([await stages(), members(v2.doc).objects]).toEqual([[['o-c', 'pending']], ['o-a', 'o-b']])
      reads.registryDown = false
      repo.networkSubsystem.emit('peer-disconnected', { peerId: 'server' as any })
      await pause(300)
      expect(members(v2.doc).objects, 'positive control: no retry was due').toEqual(['o-a', 'o-b'])
      repo.networkSubsystem.emit('message', { type: 'sync', senderId: 'server', targetId: repo.peerId, documentId: 'none', data: new Uint8Array() } as any)
      await vi.waitFor(() => expect(members(v2.doc).objects).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 1_500 })
    }, 40_000)

    it('the local save fails: the gesture is not sent, and the save is tried again', async () => {
      const v1 = versionGraph()
      await openOnV1(v1)
      // The retry after a failed save waits a minute: a second here.
      const real = globalThis.setTimeout
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: any, ms?: number, ...args: any[]) =>
        real(run, ms === 60_000 ? 1_000 : ms, ...args)) as any)
      const flush = repo.flush.bind(repo)
      // Every save of the diagram is refused until the retry the gesture itself
      // armed (2 s) has gone by: the next one is the failed save's own.
      let failing = true
      let refused = 0
      vi.spyOn(repo, 'flush').mockImplementation(async (ids?: any) => {
        if (failing && ids?.includes(v1.doc.documentId)) {
          refused += 1
          throw new Error('disk full')
        }
        return flush(ids)
      })
      store().addObjectToDiagram('o-c')
      await pause(3_000)
      expect(refused, 'positive control: saves were refused').toBeGreaterThan(1)
      failing = false
      expect(await stages()).toEqual([['o-c', 'pending']])
      await vi.waitFor(async () => expect(await stages()).toEqual([['o-c', 'sent']]), { timeout: 4_000 })
    }, 40_000)
  })
})
