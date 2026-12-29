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
 * The geometry changed just after the default version changed, while
 * the tab is still bound to the old one. `bridgeHoldWindowDiagram.test.ts` has
 * the place of a shape; here are its size, a frame, the route of a line, and
 * shapes a colleague moved in the new version meanwhile. A
 * neighbouring loss found on the way is not addressed, and says so in its title.
 *
 * One scenario per answer of the old version runs the gestures and notes what
 * the new version holds. Its guards and witnesses fail THERE; each `it.fails`
 * below only compares one noted value, and is itself red when the scenario did
 * not run. The fix turns it red, and it becomes `it`.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getHeads } from '@automerge/automerge'
import * as repoModule from './repo'
import { repo } from './repo'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import { routeField } from './routeFields'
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
import { createMemoryKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { __resetDurabilityNamespacesForTest } from './durabilityNamespace'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useEpochOverridesStore } from '../../stores/epochOverridesStore'
import { apiFetch } from '../api/http'
import { pendingEntityIntents } from './entityIntents'
import { diagramMemberIntents } from './diagramMemberIntents'
import { pendingPlacementIntents } from './placementIntents'

vi.mock('../api/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/http')>(),
  apiFetch: vi.fn(async () => { throw new TypeError('Failed to fetch') }),
  // V2's durability witness: the shapes and lines asked for are in its model.
  workspaceApiFetch: vi.fn(async (input: string, init?: RequestInit) => {
    if (!input.includes('/api/model/durability-witness') || !witness.on) throw new TypeError('Failed to fetch')
    const asked = JSON.parse(String(init?.body ?? '{}')) as { objects?: string[]; connections?: string[] }
    const held = (ids: string[] | undefined, all: Record<string, unknown>) => Object.fromEntries((ids ?? []).filter((id) => id in all).map((id) => [id, all[id]]))
    return new Response(JSON.stringify({
      landscapeId: 'default', versionId: 'V2', absenceProvable: true, batches: {}, incident: {},
      objects: held(asked.objects, witness.objects), connections: held(asked.connections, witness.connections),
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }),
}))
const witness = vi.hoisted(() => ({ on: false, objects: {} as Record<string, unknown>, connections: {} as Record<string, unknown> }))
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
const D = 'dg-shared'
const box = (x: number, width = 200, height = 100) => ({ position: { x, y: 40 }, size: { width, height } })
const object = (id: string, x: number) => ({
  id, type: 'system', name: `Name of ${id}`, description: '', ...box(x), tagAssignments: {}, tagOrder: [],
})
/** One line per part of a route, so that no edit carries another. */
const LINE_IDS = ['k-bends', 'k-curve', 'k-ends'] as const
const line = (id: string) => ({ id, fromId: 'o-a', toId: 'o-b', label: `Label of ${id}` })
const OBJECTS = { 'o-a': object('o-a', 0), 'o-b': object('o-b', 300), 'o-c': object('o-c', 600) }
const LINES = Object.fromEntries(LINE_IDS.map((id) => [id, line(id)]))

/** What both versions draw before the window: V2 was copied from V1. */
const BEFORE = {
  size: box(0).size,
  frame: box(1200, 400, 300),
  bends: [{ x: 210, y: 90 }],
  curve: 'curved',
  ends: { fromAnchor: 1, toAnchor: 3, lockedToAnchors: false },
}
/** What the user makes of it in the window. */
const MINE = {
  size: { width: 320, height: 180 },
  frame: { position: { x: 1300, y: 140 }, size: { width: 640, height: 480 } },
  bends: [{ x: 250, y: 10 }, { x: 280, y: 200 }],
  curve: 'straight',
  ends: { fromAnchor: 2, toAnchor: 3, lockedToAnchors: true },
}
type Drawn = typeof BEFORE
const ENDS = ['fromAnchor', 'toAnchor', 'lockedToAnchors'] as const

function versionGraph() {
  const objectBase = repo.create<Record<string, unknown>>({
    objects: structuredClone(OBJECTS),
  })
  const connectionBase = repo.create<Record<string, unknown>>({
    connections: structuredClone(LINES),
  })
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
    groups: {
      'g-1': {
        id: 'g-1', name: 'Frame', description: '', objectIds: ['o-c'], autoSize: true, ...BEFORE.frame, tagAssignments: {}, tagOrder: [],
      },
    },
    domains: {}, tagSnapshots: {}, decisionRecords: {},
    deletedObjectIds: [], deletedConnectionIds: [],
  } as unknown as ModelMeta)
  const drawn = () => ({
    objectIds: ['o-a', 'o-b', 'o-c'], connectionIds: [...LINE_IDS], groupIds: ['g-1'],
    layouts: { 'o-a': box(0), 'o-b': box(300), 'o-c': box(600), 'g-1': structuredClone(BEFORE.frame) },
  })
  const doc = repo.create<DiagramDoc>({
    id: D, name: 'Shared', type: 'context', ...drawn(), comments: {}, flows: {},
    skinId: 'old-skin', sceneDecor: { packId: 'canadiana', background: 'city' },
    [routeField('k-bends')]: { waypoints: structuredClone(BEFORE.bends) },
    [routeField('k-curve')]: { shape: BEFORE.curve },
    [routeField('k-ends')]: { ...BEFORE.ends },
  } as unknown as DiagramDoc)
  const shard = repo.create<RegistryShard>({
    diagrams: { [D]: { id: D, name: 'Shared', type: 'context', docUrl: doc.url, ...drawn() } },
  } as unknown as RegistryShard)
  const root = repo.create<RootDoc>({ modelUrl: '', modelMetaUrl: meta.url, shardUrls: [shard.url] } as unknown as RootDoc)
  return { root, meta, shard, objectHead, connectionHead, doc }
}
type Graph = ReturnType<typeof versionGraph>

const plain = <T,>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))
const read = (handle: { doc(): unknown }) => plain(handle.doc()) as any
const store = () => useModelStore.getState()
const placeIn = (graph: Graph, id: string) => read(graph.doc).layouts[id].position

/** The geometry a version holds, in the shape of `BEFORE` and `MINE`. */
function drawnIn(graph: Graph): Drawn {
  const doc = read(graph.doc)
  const ends = doc[routeField('k-ends')]
  return {
    size: doc.layouts['o-a'].size,
    frame: doc.layouts['g-1'],
    bends: doc[routeField('k-bends')].waypoints,
    curve: doc[routeField('k-curve')].shape,
    ends: Object.fromEntries(ENDS.map((field) => [field, ends[field]])) as Drawn['ends'],
  }
}

function serve(graph: Graph, versionId: string): void {
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId }, { from: 'root-fetch', rootUrl: graph.root.url })
    return graph.root as any
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(graph.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([graph.shard] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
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

/** The user's tab on V1, D open, its shapes and lines in the store. */
async function openOnV1(graph: Graph): Promise<void> {
  serve(graph, 'V1')
  const { startBridge, isBootFromServerActive, getActiveDiagramHandle, seedObjectForEdit, seedConnectionForEdit } = await import('./bridge')
  await startBridge(REF)
  expect(isBootFromServerActive(), 'void-run guard: boot-from-server').toBe(true)
  store().setCurrentDiagram(D)
  await vi.waitFor(() => expect(getActiveDiagramHandle()?.documentId).toBe(graph.doc.documentId), { timeout: 5_000 })
  for (const shape of Object.values(OBJECTS)) seedObjectForEdit(structuredClone(shape) as any)
  for (const held of Object.values(LINES)) seedConnectionForEdit(structuredClone(held) as any)
  await settleWrites()
}

/** The default is V2 now and the user's tab follows. */
async function follow(graph: Graph): Promise<void> {
  vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V2' as any)
  serve(graph, 'V2')
  witness.on = true
  noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
  await vi.waitFor(() => expect(resolvedWorkspaceFor(REF)?.versionId, 'the tab is on V2').toBe('V2'), { timeout: 10_000 })
}

/** The server's answers, as in `bridgeHoldWindowDiagram.test.ts`: `round` and
 * `byName` say whether V1 confirms what it is asked, in the tab's own rounds,
 * and when the carry asks V1 by name. */
interface Answer { round: boolean; byName: boolean }
/** What V1 confirmed in the tab's own rounds: `<document>@<heads>`. */
const confirmed = new Set<string>()
const headsOf = (documentId: string, heads: readonly string[]) => `${documentId}@${[...heads].sort().join()}`
function serverSays(answer: Answer): void {
  vi.mocked(apiFetch).mockImplementation(async (input, init) => {
    if (!String(input).includes('/api/automerge/durable-heads')) throw new TypeError('Failed to fetch')
    const ownRound = new URL(String(input), 'http://test').searchParams.get('default') === '1'
    const { documents } = JSON.parse(String(init?.body)) as { documents: Array<{ documentId: string; heads: string[] }> }
    if (ownRound && answer.round) for (const { documentId, heads } of documents) confirmed.add(headsOf(documentId, heads))
    return new Response(JSON.stringify({
      documents: documents.map(({ documentId }) => ({ documentId, durable: ownRound ? answer.round : answer.byName })),
      ...(ownRound ? { defaultVersionId: 'V2' } : {}),
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
}

/** The carry and its replays are asynchronous: poll, then let late writes land. */
async function eventually(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 6_000 })
  await settleWrites()
  check()
}

/** The server has named V2 the default, the tab is still on V1. */
async function openWindow(): Promise<void> {
  serverSays({ round: false, byName: false })
  store().updateObject('o-c', { description: 'opens the window' } as any)
  await vi.waitFor(() => expect(pendingEntityIntents.holdingFor(KEY), 'void-run guard: the hold is on').toBe('default/V1'), { timeout: 8_000 })
}

/** The placements are written in V1, and V1 answered (or did not) before the
 * follow. Read from what V1 was asked, not from the journal: a journal that
 * keeps a confirmed record must not fail this. */
async function placementsAnswered(graph: Graph, answer: Answer): Promise<void> {
  await vi.waitFor(() => expect(pendingPlacementIntents.pendingCount(KEY), 'the placements are written').toBe(0), { timeout: 5_000 })
  if (answer.round) {
    await vi.waitFor(() => expect([...confirmed], 'V1 confirmed the diagram as it is now').toContain(headsOf(graph.doc.documentId, getHeads(graph.doc.doc()!))), { timeout: 8_000 })
    await settleWrites()
  } else {
    expect(pendingPlacementIntents.sentCount(KEY), 'V1 has not confirmed them').toBeGreaterThan(0)
  }
}

/** `it.fails` for a loss (`lost`: the label of the loss), `it` for a witness. Without a noted value the first
 * one does not throw, which makes an `it.fails` red. */
function verdict<T>(lost: string | false, title: string, noted: () => T | null, check: (value: T) => void): void {
  ;(lost ? it.fails : it)(`${lost ? `${lost} (todo): ` : ''}${title}`, () => {
    const value = noted()
    if (value === null) {
      if (lost) return
      throw new Error('the scenario did not run')
    }
    check(value)
  })
}

const ANSWERS = [
  ['V1 never confirms it (witness: the ordinary carry)', { round: false, byName: false }],
  ['V1 confirms it in the tab’s own round, during the window', { round: true, byName: true }],
  ['V1 confirms it only when the follow asks V1 by name', { round: false, byName: true }],
] as const

describe('the geometry of a diagram (boot-from-server)', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    localStorage.setItem('maplespire:serverReadModel', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    setActiveWorkspaceRef(REF)
    Object.assign(witness, { on: false, objects: OBJECTS, connections: LINES })
    for (const journal of [pendingEntityIntents, diagramMemberIntents]) journal.__forgetInMemoryForTest(KEY)
    // The placement journal has no such reset: a scenario that failed would
    // leave its records to the next one.
    pendingPlacementIntents.acknowledge(KEY, D, Number.MAX_SAFE_INTEGER)
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    reads.fetchDiagramMeta.mockResolvedValue(undefined)
    confirmed.clear()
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
    repoModule.activeDocumentShare.beginSession('rc22a: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    __resetDurabilityNamespacesForTest()
    localStorage.clear()
    vi.restoreAllMocks()
    vi.mocked(apiFetch).mockImplementation(async () => { throw new TypeError('Failed to fetch') })
  })

  describe('changed in the window after the default changed', () => {
    for (const [title, answer] of ANSWERS) {
      describe(title, () => {
        let drawn: Drawn | null = null

        it('what the entity journal holds, made in one write, is in V2: the frame’s members, its fixed size, a line’s label', async () => {
          const v1 = versionGraph()
          const v2 = versionGraph()
          await openOnV1(v1)
          await openWindow()

          serverSays(answer)
          // As the canvas sends a resize: a frame's freezes its size.
          store().updatePlacementsBatch({ objects: [{ id: 'o-a', position: box(0).position, size: MINE.size }] })
          store().updatePlacementsBatch({ groups: [{ id: 'g-1', ...structuredClone(MINE.frame), autoSize: false }] })
          store().addObjectToGroup('o-b', 'g-1')
          store().updateConnection('k-bends', { waypoints: structuredClone(MINE.bends) })
          store().updateConnection('k-curve', { shape: 'straight' })
          store().updateConnection('k-curve', { label: 'Renamed in the window' })
          // As the canvas sends it: an end dragged to another side of its shape.
          store().updateConnection('k-ends', { fromId: 'o-a', fromAnchor: MINE.ends.fromAnchor, lockedToAnchors: true })
          const entities = (graph: Graph) => {
            const { objectIds, autoSize } = read(graph.meta).groups['g-1']
            return { members: objectIds, autoSize, label: read(graph.connectionHead).connections['k-curve']?.label }
          }
          const wanted = { members: ['o-c', 'o-b'], autoSize: false, label: 'Renamed in the window' }
          await vi.waitFor(() => expect([drawnIn(v1), entities(v1)], 'positive control: V1 has all of it').toEqual([MINE, wanted]), { timeout: 5_000 })
          await placementsAnswered(v1, answer)
          expect(drawnIn(v2), 'void-run guard: V2 is still the copy').toEqual(BEFORE)

          await follow(v2)
          await eventually(() => expect(entities(v2), 'witness: V2').toEqual(wanted))
          const found = drawnIn(v2)
          for (const field of Object.keys(BEFORE) as Array<keyof Drawn>) {
            expect([BEFORE[field], MINE[field]], `V2’s ${field} is the copy’s or the user’s, nothing else`).toContainEqual(found[field])
          }
          drawn = found
        }, 30_000)

        const lost = answer.byName && 'known loss'
        for (const [field, what] of [
          ['size', 'the size of a shape'],
          ['frame', 'the place and size of a frame'],
          ['bends', 'the bends of a line'],
          ['curve', 'the curve of a line'],
          ['ends', 'the sides a line is attached to'],
        ] as const) {
          verdict(lost, `V2 has ${what}`, () => drawn, (value) => {
            expect(value[field], `V2 lost ${what}: ${JSON.stringify(MINE[field])}`).toEqual(MINE[field])
          })
        }
      })
    }
  })

  /** Another journal, the entity one: a second edit of a frame replaces the
   * record of the first, whose change then reads as already there. */
  describe('two edits of one frame in the window, a write apart', () => {
    for (const [title, answer] of ANSWERS) {
      describe(title, () => {
        let members: string[] | null = null

        it('the second edit, the fixed size, is in V2 (witness)', async () => {
          const v1 = versionGraph()
          const v2 = versionGraph()
          const frame = (graph: Graph) => read(graph.meta).groups['g-1']
          await openOnV1(v1)
          await openWindow()

          serverSays(answer)
          store().addObjectToGroup('o-b', 'g-1')
          await vi.waitFor(() => expect(frame(v1).objectIds, 'positive control: V1 has the member').toEqual(['o-c', 'o-b']), { timeout: 5_000 })
          await settleWrites()
          store().updateGroup('g-1', { autoSize: false })
          await vi.waitFor(() => expect(frame(v1).autoSize, 'positive control: V1 has the fixed size').toBe(false), { timeout: 5_000 })
          expect(frame(v1).objectIds, 'positive control: V1 still has the member').toEqual(['o-c', 'o-b'])
          await settleWrites()

          await follow(v2)
          await eventually(() => expect(frame(v2).autoSize).toBe(false))
          const found = frame(v2).objectIds
          expect([['o-c'], ['o-c', 'o-b']], 'V2’s members are the copy’s or the user’s').toContainEqual(found)
          members = found
        }, 30_000)

        verdict(!answer.round && 'known loss', 'the first edit, the member put in the frame, is in V2', () => members, (value) => {
          expect(value, 'V2 lost the member o-b of the frame').toEqual(['o-c', 'o-b'])
        })
      })
    }
  })

  describe('a colleague moved the same shapes in the new version', () => {
    const MOVED = { 'o-b': { x: 777, y: 333 }, 'o-c': { x: 888, y: 444 } }
    const COLLEAGUE = { 'o-b': { x: 900, y: 60 }, 'o-c': { x: 950, y: 70 } }
    const SHAPES = ['o-b', 'o-c'] as const
    const places = (graph: Graph) => ({ 'o-b': placeIn(graph, 'o-b'), 'o-c': placeIn(graph, 'o-c') })

    for (const [title, answer] of ANSWERS) {
      describe(title, () => {
        let after: { place: unknown; offered: string[] } | null = null

        it('a name both changed: the colleague’s stays and mine is offered (witness: the review works here)', async () => {
          const v1 = versionGraph()
          const v2 = versionGraph()
          await openOnV1(v1)
          await openWindow()

          serverSays(answer)
          store().updatePlacementsBatch({ objects: SHAPES.map((id) => ({ id, position: { ...MOVED[id] } })) })
          store().updateObject('o-a', { name: 'My name' } as any)
          v2.doc.change((doc: any) => { for (const id of SHAPES) doc.layouts[id] = { position: { ...COLLEAGUE[id] }, size: box(0).size } })
          v2.objectHead.change((doc: any) => { doc.objects['o-a'] = { ...object('o-a', 0), name: 'Their name' } })
          await vi.waitFor(() => expect(places(v1), 'positive control: V1 has the moves').toEqual(MOVED), { timeout: 5_000 })
          await vi.waitFor(() => expect(read(v1.objectHead).objects['o-a']?.name).toBe('My name'), { timeout: 5_000 })
          await placementsAnswered(v1, answer)

          await follow(v2)
          const rows = () => useEpochOverridesStore.getState().rows
          const names = () => rows().filter((row) => row.entityId === 'o-a').map((row) => [row.lateValue, row.currentValueAtForward])
          await eventually(() => {
            expect(names(), 'witness: the name is offered').toEqual([['My name', 'Their name']])
            expect(read(v2.objectHead).objects['o-a'].name).toBe('Their name')
          })
          const place = places(v2)
          expect([MOVED, COLLEAGUE], 'V2’s places are one person’s').toContainEqual(place)
          after = { place, offered: rows().filter((row) => row.entityId !== 'o-a').map((row) => JSON.stringify(row)) }
        }, 30_000)

        verdict(false, 'the colleague’s places stay in V2', () => after, ({ place }) => {
          expect(place, `V2 lost the colleague’s places: ${JSON.stringify(COLLEAGUE)}`).toEqual(COLLEAGUE)
        })
        // one row for the diagram, which holds both places. The review offers
        // those the carry puts back; what V1 confirmed is not carried.
        verdict(answer.byName && 'known loss', 'my places are offered in « Edits to review », in one row', () => after, ({ offered }) => {
          expect(offered, `rows offering my places back: ${JSON.stringify(MOVED)}`).toHaveLength(1)
          for (const id of SHAPES) for (const at of Object.values(MOVED[id])) expect(offered[0]).toContain(String(at))
        })
      })
    }
  })

  /** Another door, same version: a refresh asked for before the gesture lands
   * before its write. The placement is laid over it, and written from its
   * journal; the view fields are laid over it from the record the write reads
   * (`withLocalDiagramSettings`, `bridgeDiagramSettingsRace.test.ts`). */
  describe('a refresh of the diagram lands between the gesture and its write', () => {
    const LOOK = { skinId: 'studio', sceneDecor: { packId: 'canadiana', background: 'workbench' } }
    let look: unknown = null

    it('a shape moved at the same moment keeps its place (witness)', async () => {
      const v1 = versionGraph()
      await openOnV1(v1)
      let answerRender: (render: unknown) => void = () => undefined
      reads.fetchDiagramRender.mockImplementation(() => new Promise((resolve) => { answerRender = resolve }))
      const refresh = (window as any).__projectActive() as Promise<void>
      await vi.waitFor(() => expect(reads.fetchDiagramRender).toHaveBeenCalled())

      store().moveObject('o-b', { x: 777, y: 333 })
      store().updateDiagram(D, { skinId: LOOK.skinId })
      store().setDiagramSceneDecor(D, { ...LOOK.sceneDecor } as any)
      expect(placeIn(v1, 'o-b'), 'void-run guard: nothing is written yet').toEqual(box(300).position)
      answerRender({
        projectionGeneration: 1, objects: Object.values(structuredClone(OBJECTS)),
        connections: Object.values(structuredClone(LINES)), groups: [],
      })
      await refresh
      expect(placeIn(v1, 'o-b'), 'void-run guard: the refresh came before the write').toEqual(box(300).position)
      expect(store().diagrams.find((diagram) => diagram.id === D)?.layouts?.['o-b']?.position, 'on screen').toEqual({ x: 777, y: 333 })

      await eventually(() => expect(placeIn(v1, 'o-b')).toEqual({ x: 777, y: 333 }))
      const { skinId, sceneDecor } = read(v1.doc)
      look = { skinId, sceneDecor }
    }, 30_000)

    verdict(false, 'the theme and the 3D decor chosen at the same moment are kept', () => look, (value) => {
      expect(value, 'the document lost the theme and the decor').toEqual(LOOK)
    })
  })
})
