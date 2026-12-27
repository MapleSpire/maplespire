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
 * Laying out one diagram used to change the lines of the others: the route of a
 * DIRECT connection was written on the connection, which every diagram showing
 * it draws, with bends that are coordinates of the first diagram only.
 *
 * Two diagrams share `cX` here. Driven through the REAL bridge on a sharded
 * classic workspace (real Automerge documents, resolvers spied), as
 * `bridgeLowerRouting.test.ts` does for derived connections.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import * as repoModule from './repo'
import { DEFAULT_WORKSPACE_REF } from './workspace'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { filterAndMergeDiagramData } from '../viewLayouts'
import { diffModel } from '../history/modelDiff'
import { undoHistory } from '../history/undoHistory'
import { gatherRoutes } from './routeFields'
import type { Connection } from '../../types'

vi.mock('../modelQuery/kvStore', () => ({
  workspaceKvStore: () => ({
    get: async () => undefined,
    set: async () => undefined,
    del: async () => undefined,
    update: async () => undefined,
  }),
}))

const SIZE = { width: 200, height: 100 }
const at = (x: number, y = 0) => ({ position: { x, y }, size: SIZE })
/** What the shared connection carries, as documents of the previous versions do. */
const OLD_ROUTE = { shape: 'curved', fromAnchor: 1, toAnchor: 5, lockedToAnchors: true, waypoints: [{ x: 300, y: 50 }] }

function workspace({ oldRoute = true, withMap = true } = {}) {
  const repo = repoModule.repo
  const entity = (id: string) => ({
    id, type: 'system', name: id, position: { x: 0, y: 0 }, size: SIZE,
    tagAssignments: {}, tagOrder: [], properties: {}, scope: 'internal', status: 'live',
  })
  const diagram = (name: string, layouts: Record<string, unknown>) => repo.create<any>({
    name, type: 'context', objectIds: ['S', 'X'], connectionIds: ['cX'], groupIds: [], layouts,
    ...(withMap ? { lowerRouting: {} } : {}), comments: {}, flows: {}, checkpoints: [],
  })
  const d1 = diagram('One', { S: at(0), X: at(600) })
  const d2 = diagram('Two', { S: at(0), X: at(0, 900) })
  const stub = (id: string, name: string, docUrl: string) => ({
    id, name, type: 'context', docUrl, objectIds: ['S', 'X'], connectionIds: ['cX'], groupIds: [],
  })
  const shard = repo.create<any>({ diagrams: { d1: stub('d1', 'One', d1.url), d2: stub('d2', 'Two', d2.url) } })
  const objectShard = repo.create<any>({ objects: { S: entity('S'), X: entity('X') } })
  const connectionShard = repo.create<any>({
    connections: { cX: { id: 'cX', fromId: 'X', toId: 'S', type: 'solid', ...(oldRoute ? OLD_ROUTE : { shape: 'curved' }) } },
  })
  const modelMeta = repo.create<any>({
    objectShardUrls: [objectShard.url], connectionShardUrls: [connectionShard.url],
    groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
  })
  const root = repo.create<any>({ shardUrls: [shard.url], modelMetaUrl: modelMeta.url })
  return { root, shard, objectShard, connectionShard, modelMeta, d1, d2 }
}

type Workspace = ReturnType<typeof workspace>

const state = () => useModelStore.getState()
const plain = (value: unknown) => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
/** Every route the document holds; those of direct connections are fields of it. */
const routes = (handle: { doc(): any }) => plain(gatherRoutes(handle.doc()).lowerRouting) ?? {}
const heads = (handle: { doc(): any }) => A.getHeads(handle.doc())

/** cX as the canvas draws it on the open diagram. */
function drawn(): Connection {
  const s = state()
  const diagram = s.diagrams.find((d) => d.id === s.currentDiagramId)
  return filterAndMergeDiagramData(diagram, s.objects, s.connections, s.groups).filteredConnections.find((c) => c.id === 'cX')!
}

function spyResolvers(ws: Workspace): void {
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([ws.shard] as any)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.modelMeta as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockImplementation(async (urls: readonly string[]) =>
    urls.map((url) => (url === ws.objectShard.url ? ws.objectShard : ws.connectionShard)) as any)
  vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(async (url: string) => (url === ws.d1.url ? ws.d1 : ws.d2) as any)
  vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
  vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
}

function resetStores(): void {
  useUIStore.setState({ canvasViewMode: '2d' })
  useModelStore.setState({
    objects: [], connections: [], groups: [], diagrams: [], comments: [], flows: [], currentDiagramId: null,
  })
  useAutomergeStatus.setState({
    status: 'connecting', ready: false, visualReady: false, editReady: false,
    projectedWorkspace: null, error: null, bootFallbackActive: false,
  })
}

async function start(): Promise<void> {
  const { startBridge } = await import('./bridge')
  await startBridge(DEFAULT_WORKSPACE_REF)
  expect(useAutomergeStatus.getState().status).not.toBe('error')
  expect(state().currentDiagramId).toBe('d1')
  expect(state().connections.map((c) => c.id)).toEqual(['cX'])
}

async function open(id: string, ws: Workspace): Promise<void> {
  const { getActiveDiagramHandle } = await import('./bridge')
  state().setCurrentDiagram(id)
  const url = id === 'd1' ? ws.d1.url : ws.d2.url
  await vi.waitFor(() => {
    expect(getActiveDiagramHandle()?.url).toBe(url)
    expect(state().diagrams.find((d) => d.id === id)?.layouts?.X).toBeDefined()
  }, { timeout: 3_000 })
}

async function reload(): Promise<void> {
  const { stopBridge } = await import('./bridge')
  stopBridge()
  resetStores()
  await start()
}

const LAID_OUT = { fromAnchor: 0, toAnchor: 6, lockedToAnchors: true, waypoints: [{ x: 420, y: -70 }] }

describe('the route of a direct connection belongs to each diagram (real bridge)', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    resetStores()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    // No server acknowledges a record here: a SENT one would reach the next test.
    const { pendingPlacementIntents } = await import('./placementIntents')
    const journal = pendingPlacementIntents as unknown as Record<'byWorkspace' | 'sentByWorkspace', Map<string, unknown>>
    journal.byWorkspace.clear()
    journal.sentByWorkspace.clear()
    vi.restoreAllMocks()
  })

  it('laying out d1 changes d1 only: neither the connection nor d2, on screen and in the documents', async () => {
    const ws = workspace()
    spyResolvers(ws)
    await start()
    const before = { model: heads(ws.connectionShard), d2: heads(ws.d2) }

    state().applyDiagramLayout('d1', { S: at(0), X: at(700) }, [{ id: 'cX', ...LAID_OUT }])
    await vi.waitFor(() => expect(routes(ws.d1).cX).toBeDefined(), { timeout: 3_000 })

    expect(routes(ws.d1)).toEqual({ cX: { shape: 'curved', ...LAID_OUT } })
    expect(drawn()).toMatchObject(LAID_OUT)
    await open('d2', ws)
    expect(drawn()).toMatchObject(OLD_ROUTE)
    expect(heads(ws.d2)).toEqual(before.d2)
    expect(heads(ws.connectionShard)).toEqual(before.model)
    // …and d1 is as it was left.
    await open('d1', ws)
    expect(drawn()).toMatchObject(LAID_OUT)
  })

  it('a reload draws each diagram with its own route', async () => {
    const ws = workspace()
    spyResolvers(ws)
    await start()
    state().applyDiagramLayout('d1', {}, [{ id: 'cX', ...LAID_OUT }])
    await vi.waitFor(() => expect(routes(ws.d1).cX).toBeDefined(), { timeout: 3_000 })
    await open('d2', ws)
    state().updateConnection('cX', { fromAnchor: 9 })
    await vi.waitFor(() => expect(routes(ws.d2).cX).toBeDefined(), { timeout: 3_000 })

    await reload()
    expect(drawn()).toMatchObject(LAID_OUT)
    await open('d2', ws)
    // The edited anchor, and everything else as the old document drew it.
    expect(drawn()).toMatchObject({ ...OLD_ROUTE, fromAnchor: 9 })
  })

  it('a duplicated diagram is a document of its own, with each direct route in its field', async () => {
    const ws = workspace()
    spyResolvers(ws)
    await start()
    state().applyDiagramLayout('d1', {}, [{ id: 'cX', ...LAID_OUT }])
    await vi.waitFor(() => expect(routes(ws.d1).cX).toBeDefined(), { timeout: 3_000 })
    const source = heads(ws.d1)
    const id = state().duplicateDiagram(state().diagrams.find((d) => d.id === 'd1')!, [], 'Copy')
    await vi.waitFor(() => expect((ws.shard.doc() as any).diagrams[id]?.docUrl).toBeTruthy(), { timeout: 5_000 })
    const url = (ws.shard.doc() as any).diagrams[id].docUrl
    expect([ws.d1.url, ws.d2.url]).not.toContain(url)
    const copy = plain((await repoModule.repo.find<any>(url)).doc())
    expect(copy['route:cX']).toEqual({ shape: 'curved', ...LAID_OUT })
    expect(copy.lowerRouting).toEqual({})
    expect(heads(ws.d1)).toEqual(source)
  })

  it('an old document, whose connection carries the route, draws as before and is not rewritten', async () => {
    const ws = workspace({ withMap: false })
    spyResolvers(ws)
    const before = [ws.d1, ws.d2, ws.connectionShard].map(heads)
    await start()
    expect(drawn()).toMatchObject(OLD_ROUTE)
    await open('d2', ws)
    expect(drawn()).toMatchObject(OLD_ROUTE)
    expect([ws.d1, ws.d2, ws.connectionShard].map(heads)).toEqual(before)
  })

  it('a label edit is the connection\'s: every diagram shows it, whatever routes they have', async () => {
    const ws = workspace()
    spyResolvers(ws)
    await start()
    state().updateConnection('cX', { label: 'reads', fromAnchor: 3 })
    await vi.waitFor(() => expect(plain(ws.connectionShard.doc()!.connections.cX).label).toBe('reads'), { timeout: 3_000 })
    expect(plain(ws.connectionShard.doc()!.connections.cX)).toMatchObject(OLD_ROUTE)
    expect(drawn()).toMatchObject({ label: 'reads', fromAnchor: 3 })
    await open('d2', ws)
    expect(drawn()).toMatchObject({ label: 'reads', ...OLD_ROUTE })
  })

  it('a rename and a move put no route in a diagram', async () => {
    const ws = workspace({ withMap: false })
    spyResolvers(ws)
    await start()
    state().updateDiagram('d1', { name: 'Renamed' })
    await vi.waitFor(() => expect(plain(ws.d1.doc()!.name)).toBe('Renamed'), { timeout: 5_000 })
    state().applyDiagramLayout('d1', { S: at(50) }, [])
    await vi.waitFor(() => expect(plain(ws.d1.doc()!.layouts.S.position.x)).toBe(50), { timeout: 5_000 })
    expect(routes(ws.d1)).toEqual({})
    // CONTROL: an anchor does, in this diagram only.
    state().updateConnection('cX', { fromAnchor: 9 })
    await vi.waitFor(() => expect(routes(ws.d1).cX).toBeDefined(), { timeout: 3_000 })
    expect(routes(ws.d2)).toEqual({})
  })

  /** An old document this client has open and has just routed `cX` in, and a
   * colleague who routed another line of it before the two met. `write` is her
   * next change, received here at once. */
  async function joined() {
    const ws = workspace({ withMap: false })
    let hers = A.load<any>(A.save(ws.d1.doc()!))
    spyResolvers(ws)
    await start()
    state().updateConnection('cX', { fromAnchor: 9 })
    await vi.waitFor(() => expect(routes(ws.d1)?.cX).toBeDefined(), { timeout: 3_000 })
    const write = (edit: (d: any) => void) => {
      hers = A.change(hers, edit)
      ws.d1.update((doc: any) => A.merge(doc, A.clone(hers)))
    }
    write((d) => { d['route:hers'] = { fromAnchor: 2 } })
    const shown = () => plain(state().diagrams.find((d) => d.id === 'd1')?.lowerRouting)
    const both = { cX: { ...OLD_ROUTE, fromAnchor: 9 }, hers: { fromAnchor: 2 } }
    await vi.waitFor(() => expect(shown()).toEqual(both), { timeout: 3_000 })
    expect(routes(ws.d1)).toEqual(both)
    const rename = async (name: string) => {
      state().updateDiagram('d1', { name })
      await vi.waitFor(() => expect(plain(ws.d1.doc()!.name)).toBe(name), { timeout: 5_000 })
    }
    return { ws, both, shown, write, rename, receiveMine: () => { hers = A.merge(hers, A.clone(ws.d1.doc() as any)) } }
  }

  it('two people who each write the first route of an old document keep both, and the next one written keeps hers', async () => {
    const { ws, both } = await joined()
    state().updateConnection('cX', { toAnchor: 8 })
    await vi.waitFor(() => expect(routes(ws.d1).cX?.toAnchor).toBe(8), { timeout: 3_000 })
    expect(routes(ws.d1)).toEqual({ ...both, cX: { ...both.cX, toAnchor: 8 } })
  })

  // The QA lens of 2026-12-24 saw each of these fail while routes lived in a map.
  it.each([
    ['adds a route', (d: any) => { d['route:late'] = { fromAnchor: 4 } }, { hers: { fromAnchor: 2 }, late: { fromAnchor: 4 } }],
    ['routes hers in 3D', (d: any) => { d['route3d:hers'] = { fromAnchor3d: 7 } }, { hers: { fromAnchor: 2, fromAnchor3d: 7 } }],
    ['deletes her route', (d: any) => { delete d['route:hers'] }, {}],
    ['draws her route again', (d: any) => { d['route:hers'] = { fromAnchor: 8 } }, { hers: { fromAnchor: 8 } }],
  ] as const)('a colleague %s: it is drawn here, and an unrelated write of mine leaves it so', async (_what, edit, left) => {
    const { ws, both, shown, write, rename } = await joined()
    write(edit)
    const expected = { cX: both.cX, ...left }
    await vi.waitFor(() => expect(shown()).toEqual(expected), { timeout: 3_000 })
    await rename('Renamed')
    expect(routes(ws.d1)).toEqual(expected)
    expect(shown()).toEqual(expected)
  })

  it.each([
    ['deletes', undefined],
    ['draws again', 9],
  ] as const)('my rename does not undo what she %s before she has received it', async (_what, anchor) => {
    const { ws, both, rename, receiveMine, write } = await joined()
    receiveMine()
    await rename('Renamed')
    write((d) => {
      if (anchor === undefined) delete d['route:hers']
      else d['route:hers'] = { fromAnchor: anchor }
    })
    await rename('Renamed again')
    expect(routes(ws.d1)).toEqual({ cX: both.cX, ...(anchor ? { hers: { fromAnchor: anchor } } : {}) })
  })

  // QA lens of 2026-12-24, its blocking defect: the first 3D edit of a line gives
  // every route its 3D copy, which counted as a change of all of them.
  it.each([['deletes', undefined], ['draws again', 7]] as const)('my first 3D edit of a line does not undo a 2D route she %s meanwhile', async (_what, anchor) => {
    const { ws, shown, receiveMine, write } = await joined()
    receiveMine()
    useUIStore.setState({ canvasViewMode: '3d' })
    state().updateConnection('cX', { toAnchor: 4 })
    await vi.waitFor(() => expect(routes(ws.d1).cX?.toAnchor3d).toBe(4), { timeout: 5_000 })
    expect(shown()?.cX?.fromAnchor3d, 'VOID: the board was not forked').toBe(9)
    expect(routes(ws.d1).hers, 'its copy for the board is no edit').toEqual({ fromAnchor: 2 })
    write((d) => {
      if (anchor === undefined) delete d['route:hers']
      else d['route:hers'] = { fromAnchor: anchor }
    })
    expect(routes(ws.d1).cX.toAnchor3d).toBe(4)
    expect(routes(ws.d1).hers?.fromAnchor).toBe(anchor)
  })

  // QA lens of 2026-12-24: the rename makes it a write of the whole diagram, where
  // the copy of what the board showed looked like an edit of the 3D route too.
  it.each([['has a 2D route', true], ['has none', false]] as const)('my 2D edit on an arranged board, saved with a rename, leaves the 3D route she gives the line meanwhile (it %s)', async (_what, routed) => {
    const ws = workspace({ withMap: false })
    ws.d1.change((d: any) => {
      d.layouts3d = { S: at(0), X: at(600) }
      if (routed) d['route:cX'] = { ...OLD_ROUTE }
    })
    const hers = A.change(A.load<any>(A.save(ws.d1.doc()!)), (d) => { d['route3d:cX'] = { fromAnchor3d: 7 } })
    spyResolvers(ws)
    await start()
    state().updateConnection('cX', { fromAnchor: 9 })
    state().updateDiagram('d1', { name: 'Renamed' })
    await vi.waitFor(() => expect(plain(ws.d1.doc()!.name)).toBe('Renamed'), { timeout: 5_000 })
    expect(routes(ws.d1).cX, 'the board does not move').toMatchObject({ ...OLD_ROUTE, fromAnchor: 9, fromAnchor3d: 1, waypoints3d: OLD_ROUTE.waypoints })
    expect(ws.d1.doc(), 'nothing of mine is where hers will be').not.toHaveProperty(['route3d:cX'])
    ws.d1.update((doc: any) => A.merge(doc, hers))
    expect(routes(ws.d1).cX).toEqual({ ...OLD_ROUTE, fromAnchor: 9, fromAnchor3d: 7 })
    await vi.waitFor(() => expect(plain(state().diagrams.find((d) => d.id === 'd1')?.lowerRouting?.cX)?.fromAnchor3d).toBe(7), { timeout: 3_000 })
  })

  it('my first 3D edit, of a line without a route, leaves the 2D route she gives it meanwhile', async () => {
    const ws = workspace({ withMap: false })
    const hers = A.change(A.load<any>(A.save(ws.d1.doc()!)), (d) => { d['route:cX'] = { fromAnchor: 7 } })
    spyResolvers(ws)
    await start()
    useUIStore.setState({ canvasViewMode: '3d' })
    state().updateConnection('cX', { toAnchor: 4 })
    await vi.waitFor(() => expect(routes(ws.d1).cX?.toAnchor3d).toBe(4), { timeout: 5_000 })
    expect(routes(ws.d1).cX, '2D does not move').toMatchObject(OLD_ROUTE)
    expect(ws.d1.doc(), 'nothing of mine is where hers will be').not.toHaveProperty(['route:cX'])
    ws.d1.update((doc: any) => A.merge(doc, hers))
    const kept = routes(ws.d1).cX
    expect(kept).toMatchObject({ fromAnchor: 7, toAnchor3d: 4, fromAnchor3d: 1, waypoints3d: OLD_ROUTE.waypoints })
    expect(kept.toAnchor, 'hers whole').toBeUndefined()
  })

  it('one line both route while apart: one of the two routes, whole, and the same on both sides', async () => {
    const { ws, both, shown, receiveMine, write } = await joined()
    receiveMine()
    state().updateConnection('cX', { toAnchor: 8 })
    await vi.waitFor(() => expect(routes(ws.d1).cX?.toAnchor).toBe(8), { timeout: 3_000 })
    const [mine, hers] = [{ ...both.cX, toAnchor: 8 }, { shape: 'straight', fromAnchor: 3 }]
    write((d) => { d['route:cX'] = hers })
    const kept = routes(ws.d1).cX
    expect([mine, hers]).toContainEqual(kept)
    await vi.waitFor(() => expect(shown()?.cX).toEqual(kept), { timeout: 3_000 })
    // A change of the other space, by her, is beside it and not instead of it.
    write((d) => { d['route3d:cX'] = { fromAnchor3d: 4 } })
    await vi.waitFor(() => expect(shown()?.cX).toEqual({ ...kept, fromAnchor3d: 4 }), { timeout: 3_000 })
  })

  it('a connection both had routed, then deleted here, leaves no route behind', async () => {
    const { ws, write } = await joined()
    write((d) => { d['route:cX'] = { fromAnchor: 3 }; d['route3d:cX'] = { fromAnchor3d: 3 } })
    state().deleteConnection('cX')
    await vi.waitFor(() => expect(plain(ws.d1.doc()!.connectionIds)).toEqual([]), { timeout: 5_000 })
    expect(routes(ws.d1)).toEqual({ hers: { fromAnchor: 2 } })
  })

  // QA lens, 2026-12-24: the route was still owed when the line went, came back
  // on the store, and the next whole write stored it.
  it.each(['2d', '3d'] as const)('a line routed (%s) then deleted in one save: no later write brings its route back, undoing the deletion does', async (space) => {
    const ws = workspace({ withMap: false })
    if (space === '3d') ws.d1.change((d: any) => { d.layouts3d = { S: at(0), X: at(600) } })
    spyResolvers(ws)
    await start()
    useUIStore.setState({ canvasViewMode: space })
    state().updateConnection('cX', { fromAnchor: 9 })
    const routed = state()
    const route = plain(routed.diagrams.find((d) => d.id === 'd1')!.lowerRouting!.cX)
    expect(route, 'VOID: not routed').toMatchObject(space === '3d' ? { fromAnchor3d: 9 } : { fromAnchor: 9 })
    state().deleteConnection('cX')
    const deletion = diffModel(routed, state())
    await vi.waitFor(() => expect(plain(ws.d1.doc()!.connectionIds)).toEqual([]), { timeout: 5_000 })
    expect(routes(ws.d1)).toEqual({})
    // The projection that follows the save is what laid it back.
    await new Promise((done) => setTimeout(done, 700))
    state().updateDiagram('d1', { description: 'later' })
    await vi.waitFor(() => expect(plain(ws.d1.doc()!.description)).toBe('later'), { timeout: 5_000 })
    expect(routes(ws.d1)).toEqual({})

    state().applyHistoryDiff(deletion, 'undo', [])
    const shown = () => plain(state().diagrams.find((d) => d.id === 'd1')?.lowerRouting?.cX)
    expect(shown()).toEqual(route)
    await vi.waitFor(() => expect(plain(ws.d1.doc()!.connectionIds)).toEqual(['cX']), { timeout: 5_000 })
    await vi.waitFor(() => expect(routes(ws.d1)).toEqual({ cX: route }), { timeout: 5_000 })
    await reload()
    expect(shown()).toEqual(route)
  })

  // QA lens, 2026-12-25: the board's copies of the 2D routes are not saved, so the
  // 2D bend found a route that did not say "no bends", and showed on the board.
  it.each([['before', false], ['before and after', true]])('laid out without bends, saved (%s the first 3D move), then bent in 2D: the board keeps it without bends', async (_when, twice) => {
    const ws = workspace()
    spyResolvers(ws)
    await start()
    const written = async (name: string) => {
      state().updateDiagram('d1', { name })
      await vi.waitFor(() => expect(plain(ws.d1.doc()!.name)).toBe(name), { timeout: 5_000 })
      // The projection that follows the save.
      await new Promise((done) => setTimeout(done, 700))
    }
    const bends = (space: '2d' | '3d') => {
      const s = state()
      const c = filterAndMergeDiagramData(s.diagrams.find((d) => d.id === 'd1'), s.objects, s.connections, s.groups, space).filteredConnections.find((one) => one.id === 'cX')!
      return plain((space === '3d' ? c.waypoints3d ?? c.waypoints : c.waypoints) ?? [])
    }
    state().applyDiagramLayout('d1', {}, [{ id: 'cX', ...LAID_OUT, waypoints: [] }])
    await written('laid out')
    useUIStore.setState({ canvasViewMode: '3d' })
    state().moveObject('S', { x: 50, y: 50 })
    if (twice) await written('moved')
    useUIStore.setState({ canvasViewMode: '2d' })
    state().updateConnection('cX', { waypoints: [{ x: 5, y: 9 }] })
    expect([bends('2d'), bends('3d')]).toEqual([[{ x: 5, y: 9 }], []])
    await written('bent')
    expect(routes(ws.d1).cX).toMatchObject({ waypoints: [{ x: 5, y: 9 }], waypoints3d: [] })
    await reload()
    expect([bends('2d'), bends('3d')]).toEqual([[{ x: 5, y: 9 }], []])
  }, 30_000)

  // QA lens, 2026-12-25. The first 3D edit used to change the connections too, whose
  // write took every place of the board along; without it, only the moved shape's was.
  it.each([
    ['moved', () => state().moveObject('S', { x: 50, y: 50 })],
    ['resized', () => state().updatePlacementsBatch({ objects: [{ id: 'S', position: { x: 0, y: 0 }, size: { width: 300, height: 150 } }] })],
    ['moved, its group with it,', () => state().updateGroup('G', { position: { x: 30, y: 30 } })],
  ])('a shape %s in 3D for the first time, saved: a 2D move of another shape leaves the board as it was', async (what, edit) => {
    const ws = workspace()
    if (what.includes('group')) {
      ws.modelMeta.change((d: any) => { d.groups = { G: { id: 'G', name: 'G', objectIds: ['S'], position: { x: 0, y: 0 }, size: SIZE, tagAssignments: {}, tagOrder: [], autoSize: false } } })
      ws.d1.change((d: any) => { d.groupIds = ['G']; d.layouts.G = at(0) })
    }
    spyResolvers(ws)
    await start()
    const place = () => plain(state().diagrams.find((d) => d.id === 'd1')?.layouts3d?.X?.position)
    const written = async (name: string) => {
      state().updateDiagram('d1', { name })
      await vi.waitFor(() => expect(plain(ws.d1.doc()!.name)).toBe(name), { timeout: 5_000 })
      await new Promise((done) => setTimeout(done, 700))
    }
    useUIStore.setState({ canvasViewMode: '3d' })
    edit()
    expect(place(), 'VOID: the board was not forked').toEqual({ x: 600, y: 0 })
    // Alone: a rename would bring the ordinary write.
    await vi.waitFor(() => expect(plain(ws.d1.doc()!.layouts3d?.X?.position)).toEqual({ x: 600, y: 0 }), { timeout: 5_000 })
    await new Promise((done) => setTimeout(done, 700))
    expect(place()).toEqual({ x: 600, y: 0 })
    useUIStore.setState({ canvasViewMode: '2d' })
    state().moveObject('X', { x: 900, y: 9 })
    await written('moved in 2D')
    expect(place()).toEqual({ x: 600, y: 0 })
    await reload()
    expect(place()).toEqual({ x: 600, y: 0 })
    expect(plain(state().diagrams.find((d) => d.id === 'd1')?.layouts?.X?.position)).toEqual({ x: 900, y: 9 })
  }, 30_000)

  // QA lens, 2026-12-25: one person alone. The redo spares the connection, which d2
  // still shows, and the second undo took its shared routing for a later route.
  it.each([
    ['a save after each step', true],
    ['one save at the end', false],
  ])('delete, undo, redo, undo, %s: the line has its two routes again, on screen, in the document and after a reload', async (_when, each) => {
    const ws = workspace()
    ws.d1.change((d: any) => {
      d.layouts3d = { S: at(0), X: at(600) }
      d['route:cX'] = { fromAnchor: 3, waypoints: [{ x: 3, y: 3 }] }
      d['route3d:cX'] = { fromAnchor3d: 7, waypoints3d: [{ x: 7, y: 7 }] }
    })
    const both = plain(routes(ws.d1).cX)
    spyResolvers(ws)
    await start()
    undoHistory.clear()
    useUIStore.setState({ currentView: 'diagram', currentFlowId: null } as any)
    const shown = () => plain(state().diagrams.find((d) => d.id === 'd1')?.lowerRouting?.cX)
    const members = () => plain(ws.d1.doc()!.connectionIds)
    const saved = (ids: string[]) => vi.waitFor(() => expect(members()).toEqual(ids), { timeout: 5_000 })
    const step = async (how: 'undo' | 'redo', ids: string[]) => {
      undoHistory.seal()
      expect(undoHistory[how](), `VOID: nothing to ${how}`).toBe(true)
      if (each) await saved(ids)
    }
    expect(shown(), 'VOID: no route to lose').toEqual(both)

    state().deleteConnection('cX')
    if (each) await saved([])
    await step('undo', ['cX'])
    expect(shown()).toEqual(both)
    await step('redo', [])
    expect(shown()).toBeUndefined()
    await step('undo', ['cX'])
    expect(shown()).toEqual(both)
    // An unrelated write, so the last state is on disk either way.
    state().updateDiagram('d1', { description: 'later' })
    await vi.waitFor(() => expect(plain(ws.d1.doc()!.description)).toBe('later'), { timeout: 5_000 })
    expect(routes(ws.d1)).toEqual({ cX: both })
    expect(routes(ws.d2)).toEqual({})
    await reload()
    expect(shown()).toEqual(both)
  }, 30_000)

  it('laying out an old diagram that is NOT open, routed by a colleague meanwhile, keeps her routes', async () => {
    const ws = workspace({ withMap: false })
    const hers = A.change(A.load<any>(A.save(ws.d2.doc()!)), (d: any) => { d['route:hers'] = { fromAnchor: 2 } })
    spyResolvers(ws)
    await start()
    state().applyDiagramLayout('d2', {}, [{ id: 'cX', ...LAID_OUT }])
    await vi.waitFor(() => expect(routes(ws.d2)?.cX).toBeDefined(), { timeout: 5_000 })
    ws.d2.update((doc: any) => A.merge(doc, A.clone(hers)))
    expect(Object.keys(routes(ws.d2)).sort()).toEqual(['cX', 'hers'])
  })

  // Architect lens, 2026-12-24: the builds already in use give an old document a
  // map on any whole write; it used to hide every route made here meanwhile.
  it('a tab left on an older build, renaming the diagram from an old copy, hides no route', async () => {
    const ws = workspace({ withMap: false })
    const olderTab = A.change(A.load<any>(A.save(ws.d1.doc()!)), (d: any) => { d.name = 'From the old tab'; d.lowerRouting = {} })
    spyResolvers(ws)
    await start()
    state().applyDiagramLayout('d1', {}, [{ id: 'cX', ...LAID_OUT }])
    await vi.waitFor(() => expect(routes(ws.d1).cX).toBeDefined(), { timeout: 3_000 })
    ws.d1.update((doc: any) => A.merge(doc, A.clone(olderTab)))
    expect(plain(ws.d1.doc()!.name), 'VOID: its change did not arrive').toBe('From the old tab')
    expect(drawn()).toMatchObject(LAID_OUT)
    state().updateDiagram('d1', { name: 'Mine' })
    await vi.waitFor(() => expect(plain(ws.d1.doc()!.name)).toBe('Mine'), { timeout: 5_000 })
    expect(routes(ws.d1)).toEqual({ cX: { shape: 'curved', ...LAID_OUT } })
    expect(drawn()).toMatchObject(LAID_OUT)
  })
})
