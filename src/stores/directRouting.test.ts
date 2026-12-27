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

import { change, from } from '@automerge/automerge'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __lowerSyncForTest, useModelStore } from './modelStore'
import { useUIStore } from './uiStore'
import { filterAndMergeDiagramData } from '../lib/viewLayouts'
import { applyPlacementSnapshotToDiagramDoc, pendingPlacementIntents } from '../lib/automerge/placementIntents'
import { gatherRoutes, spreadRoutes } from '../lib/automerge/routeFields'
import type { DiagramDoc } from '../lib/automerge/types'
import { currentWorkspaceRef, workspaceRefKey } from '../lib/automerge/workspace'
import { diffModel } from '../lib/history/modelDiff'
import type { C4Object, Connection, Diagram } from '../types'

// Defect of 2026-12-24: a DIRECT connection drawn on several diagrams had one
// route, on the shared connection, so the last diagram laid out re-routed it on
// all the others. The waypoints are world coordinates: they mean nothing on a
// diagram that places the two ends elsewhere.

function obj(id: string, over: Partial<C4Object> = {}): C4Object {
  return {
    id, type: 'app', name: id, position: { x: 0, y: 0 }, size: { width: 160, height: 90 },
    tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {}, ...over,
  } as C4Object
}
function conn(id: string, fromId: string, toId: string, over: Partial<Connection> = {}): Connection {
  return { id, fromId, toId, type: 'solid', kind: 'direct', ...over }
}
function diagram(id: string, over: Partial<Diagram> = {}): Diagram {
  return { id, name: id, type: 'context', objectIds: ['A', 'B'], connectionIds: ['c'], groupIds: [], ...over }
}

const SHARED: Partial<Connection> = {
  waypoints: [{ x: 50, y: 60 }], fromAnchor: 1, toAnchor: 7, lockedToAnchors: true, shape: 'curved', labelPosition: 0.25,
}

const state = () => useModelStore.getState()
const byId = (id: string) => state().diagrams.find((d) => d.id === id)!
const shared = () => state().connections.find((c) => c.id === 'c')!
const workspaceKey = () => workspaceRefKey(currentWorkspaceRef())
const journal = (diagramId: string) => pendingPlacementIntents.snapshot(workspaceKey(), diagramId)

function drawn(diagramId: string, space: '2d' | '3d' = '2d'): Connection {
  const s = state()
  return filterAndMergeDiagramData(byId(diagramId), s.objects, s.connections, s.groups, space)
    .filteredConnections.find((c) => c.id === 'c')!
}

function seed(over: Partial<Connection> = SHARED, d1: Partial<Diagram> = {}): void {
  useModelStore.setState({
    objects: [obj('A'), obj('B')],
    connections: [conn('c', 'A', 'B', { label: 'reads', ...over })],
    groups: [],
    diagrams: [diagram('d1', d1), diagram('d2')],
    domains: [],
    currentDiagramId: 'd1',
    selectedItems: [],
  })
}

const LAYOUT = { id: 'c', fromAnchor: 4, toAnchor: 10, lockedToAnchors: true, waypoints: [{ x: 330, y: -40 }] }

beforeEach(() => {
  useUIStore.setState({ canvasViewMode: '2d' })
  seed()
})

afterEach(() => {
  pendingPlacementIntents.clearWorkspace(workspaceKey())
  __lowerSyncForTest.reset()
  __lowerSyncForTest.setClock(null)
  useUIStore.setState({ canvasViewMode: '2d' })
})

describe('a direct connection is routed per diagram', () => {
  it('laying out one diagram leaves the route of every other diagram, and the shared connection, alone', () => {
    const d2Before = drawn('d2')
    const sharedBefore = shared()

    state().applyDiagramLayout('d1', {}, [LAYOUT])

    expect(drawn('d1')).toMatchObject({ fromAnchor: 4, toAnchor: 10, lockedToAnchors: true, waypoints: [{ x: 330, y: -40 }] })
    expect(drawn('d2')).toEqual(d2Before)
    expect(shared()).toBe(sharedBefore)
  })

  it('two diagrams laid out one after the other each keep their own route', () => {
    state().applyDiagramLayout('d1', {}, [LAYOUT])
    state().applyDiagramLayout('d2', {}, [{ id: 'c', fromAnchor: 0, toAnchor: 6, lockedToAnchors: true }])

    expect(drawn('d1')).toMatchObject({ fromAnchor: 4, waypoints: [{ x: 330, y: -40 }] })
    expect(drawn('d2')).toMatchObject({ fromAnchor: 0, toAnchor: 6 })
    expect(drawn('d2').waypoints).toBeUndefined()
  })

  it('a diagram without a route of its own draws the shared one, as before', () => {
    expect(drawn('d1')).toMatchObject(SHARED)
    expect(drawn('d1')).toBe(drawn('d1'))
  })

  it.each([
    ['a waypoint drag', () => state().updatePlacementsBatch({ connections: [{ id: 'c', data: { waypoints: [{ x: 9, y: 9 }] } }] })],
    ['the properties panel', () => state().updateConnection('c', { shape: 'straight' })],
    ['the anchor lock', () => state().toggleConnectionLock('c')],
    ['the label handle', () => state().updateConnectionsBatch([{ id: 'c', data: { labelPosition: 0.8 } }])],
  ])('%s writes the open diagram only', (_name, edit) => {
    const d2Before = drawn('d2')
    const sharedBefore = shared()
    const d1Before = drawn('d1')

    edit()

    expect(drawn('d1')).not.toEqual(d1Before)
    expect(drawn('d2')).toEqual(d2Before)
    expect(shared()).toBe(sharedBefore)
  })

  it('a first edit of one field keeps the other fields as they were drawn', () => {
    state().updateConnection('c', { labelPosition: 0.8 })
    expect(drawn('d1')).toMatchObject({ ...SHARED, labelPosition: 0.8 })
  })

  it('a non-routing edit (the label text) still belongs to the shared connection', () => {
    state().updateConnection('c', { label: 'writes', shape: 'straight' })
    expect(shared().label).toBe('writes')
    expect(shared().shape).toBe('curved')
    expect(drawn('d2').label).toBe('writes')
  })

  // A line pulled in by an inline expansion is on screen and not on the open
  // diagram: its route fell through to the shared connection, and moved the
  // line on every diagram without a route of its own (architect lens, 2026-12-24).
  it.each(['2d', '3d'] as const)('a line the open diagram does not draw is not re-routed for the others (%s)', (space) => {
    useUIStore.setState({ canvasViewMode: space })
    useModelStore.setState({ diagrams: [diagram('d1', { connectionIds: [] }), diagram('d2')] })
    const d2Before = drawn('d2')
    const sharedBefore = shared()

    state().updateConnection('c', { labelPosition: 0.8, labelOffset: 4 })
    state().updateConnection('c', { waypoints: [{ x: 1, y: 2 }], shape: 'straight' })
    state().toggleConnectionLock('c')

    expect(shared()).toBe(sharedBefore)
    expect(drawn('d2')).toEqual(d2Before)
    expect(byId('d1').lowerRouting).toBeUndefined()
  })

  it('its label text and its ends are still edited from there', () => {
    useModelStore.setState({
      objects: [...state().objects, obj('Z')],
      diagrams: [diagram('d1', { connectionIds: [] }), diagram('d2')],
    })
    state().updateConnection('c', { label: 'writes', toId: 'Z', toAnchor: 3 })
    expect(shared()).toMatchObject({ label: 'writes', toId: 'Z', toAnchor: 7 })
  })

  // QA lens 2026-12-24 (mutants S9, S10 survived): a replayed edit of an older
  // version is the shared connection's, whatever is open and in 2D or 3D.
  it.each(['2d', '3d'] as const)('an edit declared shared reaches the shared connection only, as written (%s open)', (mode) => {
    useUIStore.setState({ canvasViewMode: mode })
    state().updateConnectionsBatch([{ id: 'c', data: { waypoints: [{ x: 1, y: 2 }], toAnchor: 3 } }], { shared: true })
    expect(shared()).toMatchObject({ waypoints: [{ x: 1, y: 2 }], toAnchor: 3 })
    expect(shared().waypoints3d).toBeUndefined()
    expect(shared().toAnchor3d).toBeUndefined()
    expect(byId('d1').lowerRouting?.c).toBeUndefined()
    expect(byId('d1').layouts3d).toBeUndefined()
    expect(journal('d1')).toBeUndefined()
  })

  it('without an open diagram the edit goes to the shared connection', () => {
    useModelStore.setState({ currentDiagramId: null })
    state().updateConnection('c', { shape: 'straight' })
    expect(shared().shape).toBe('straight')
  })

  it('re-pointing an end changes the model for everyone, and the anchors here only', () => {
    useModelStore.setState({ objects: [...state().objects, obj('Z')] })
    state().updateConnection('c', { toId: 'Z', toAnchor: 3 })
    expect(shared()).toMatchObject({ toId: 'Z', toAnchor: 7 })
    expect(drawn('d1')).toMatchObject({ toId: 'Z', toAnchor: 3 })
  })

  it('journals the route on the diagram, never on the model connection', () => {
    state().applyDiagramLayout('d1', {}, [LAYOUT])
    expect(journal('d1')?.connections).toEqual([])
    expect(journal('d1')?.lowerRoutes).toEqual([
      expect.objectContaining({ pair: 'c', space: '2d', routing: expect.objectContaining({ fromAnchor: 4 }) }),
    ])
    expect(journal('d2')).toBeUndefined()
  })
})

describe('2D and 3D', () => {
  const FORKED = { layouts3d: { A: { position: { x: 0, y: 0 }, size: { width: 1, height: 1 } } } }

  it('a 3D edit leaves this diagram\'s 2D route, and every other diagram, alone', () => {
    const before = drawn('d1')
    const d2Before = drawn('d2', '3d')
    useUIStore.setState({ canvasViewMode: '3d' })
    state().updateConnection('c', { waypoints: [{ x: 1, y: 2 }] })

    expect(drawn('d1', '3d').waypoints).toEqual([{ x: 1, y: 2 }])
    expect(drawn('d1').waypoints).toEqual(before.waypoints)
    expect(drawn('d2', '3d')).toEqual(d2Before)
  })

  it('on a diagram already forked, a first 2D edit does not move the line on the 3D board', () => {
    seed(SHARED, FORKED)
    const board = drawn('d1', '3d')
    state().updateConnection('c', { waypoints: [{ x: 9, y: 9 }], shape: 'straight' })
    expect(drawn('d1', '3d')).toMatchObject({ waypoints: board.waypoints, shape: board.shape, fromAnchor: board.fromAnchor })
    expect(drawn('d1').waypoints).toEqual([{ x: 9, y: 9 }])
  })

  // QA lens, 2026-12-25 (random gestures of one person against the older version).
  it('a line the layout drew without bends stays so on the board when it is bent in 2D', () => {
    state().applyDiagramLayout('d1', {}, [{ ...LAYOUT, waypoints: [] }])
    useUIStore.setState({ canvasViewMode: '3d' })
    state().moveObject('A', { x: 10, y: 10 })
    useUIStore.setState({ canvasViewMode: '2d' })
    expect(drawn('d1', '3d').waypoints ?? [], 'VOID: bends to start with').toEqual([])
    state().updateConnection('c', { waypoints: [{ x: 9, y: 9 }] })
    expect(drawn('d1').waypoints).toEqual([{ x: 9, y: 9 }])
    expect(drawn('d1', '3d').waypoints).toEqual([])
  })

  it('on a diagram not forked, the board keeps mirroring the 2D route', () => {
    state().updateConnection('c', { waypoints: [{ x: 9, y: 9 }] })
    expect(drawn('d1', '3d').waypoints).toEqual([{ x: 9, y: 9 }])
  })

  it('a first 3D edit elsewhere (a shape moved) writes no route', () => {
    useUIStore.setState({ canvasViewMode: '3d' })
    state().moveObject('A', { x: 10, y: 10 })
    expect(byId('d1').lowerRouting?.c).toBeUndefined()
    expect(shared().waypoints3d).toBeUndefined()
  })

  it('"Align 3D with 2D" on one diagram leaves the board of the others alone', () => {
    seed({ ...SHARED, waypoints3d: [{ x: 7, y: 7 }] }, FORKED)
    const d2Board = drawn('d2', '3d')
    state().resetDiagram3dLayout('d1')
    expect(drawn('d1', '3d').waypoints).toEqual(drawn('d1').waypoints)
    expect(drawn('d2', '3d')).toEqual(d2Board)
    expect(shared().waypoints3d).toEqual([{ x: 7, y: 7 }])
  })
})

// What the journal puts into the diagram's document, compared with the store:
// the two halves of an entry travel in records of their own (correctness lens,
// 2026-12-24).
describe('the document gets both halves the store shows', () => {
  const placedAt = (x: number) => ({ position: { x, y: 0 }, size: { width: 160, height: 90 } })
  const empty = (over: Partial<DiagramDoc> = {}) => from<DiagramDoc>({
    name: 'd1', type: 'context', objectIds: ['A', 'B'], connectionIds: ['c'], groupIds: [],
    layouts: {}, lowerRouting: {}, comments: {}, flows: {}, checkpoints: [], ...over,
  } as unknown as DiagramDoc)
  const flushed = (doc: ReturnType<typeof empty>) =>
    JSON.parse(JSON.stringify(gatherRoutes(change(doc, (draft) => applyPlacementSnapshotToDiagramDoc(draft, journal('d1')!))).lowerRouting!.c))

  it('after a bend on the board, Ctrl+Z, then a bend in 2D: the board does not move', () => {
    seed(SHARED, { layouts3d: { A: placedAt(0), B: placedAt(400) } })
    const boardBefore = drawn('d1', '3d').waypoints
    useUIStore.setState({ canvasViewMode: '3d' })
    const before = state()
    state().updateConnection('c', { waypoints: [{ x: 70, y: 70 }] })
    state().applyHistoryDiff(diffModel(before, state()), 'undo', [])
    useUIStore.setState({ canvasViewMode: '2d' })
    state().updateConnection('c', { waypoints: [{ x: 200, y: 200 }] })

    expect(drawn('d1', '3d').waypoints).toEqual(boardBefore)
    expect(flushed(empty())).toEqual(byId('d1').lowerRouting!.c)
  })

  // Correctness lens, 2026-12-24: the same, each step saved before the next one.
  it.each([['no route yet', {}], ['a 2D route', { c: SHARED }]])('…and so it is when each step is saved before the next, from %s', (_from, lowerRouting) => {
    seed(SHARED, { layouts3d: { A: placedAt(0), B: placedAt(400) }, lowerRouting: lowerRouting as Diagram['lowerRouting'] })
    let doc = empty(spreadRoutes({ lowerRouting }) as Partial<DiagramDoc>)
    const save = () => {
      doc = change(doc, (draft) => applyPlacementSnapshotToDiagramDoc(draft, journal('d1')!))
      pendingPlacementIntents.markSentWhere(workspaceKey(), 'd1', journal('d1')!.throughRevision, () => true, { workspace: null, carriers: [] })
    }
    const boardBefore = drawn('d1', '3d').waypoints
    useUIStore.setState({ canvasViewMode: '3d' })
    const before = state()
    state().updateConnection('c', { waypoints: [{ x: 70, y: 70 }] })
    const bend = diffModel(before, state())
    save()
    state().applyHistoryDiff(bend, 'undo', [])
    save()
    useUIStore.setState({ canvasViewMode: '2d' })
    for (const x of [150, 200]) state().updateConnection('c', { waypoints: [{ x, y: 200 }] })
    save()
    const stored = JSON.parse(JSON.stringify(gatherRoutes(doc).lowerRouting!.c))
    expect(stored).toEqual(byId('d1').lowerRouting!.c)
    expect(stored).toMatchObject({ waypoints: [{ x: 200, y: 200 }], waypoints3d: boardBefore })
  })

  // QA lens, 2026-12-25: the undo of a 2D bend wrote an empty 3D route as well,
  // which took the place of the one a colleague gave the line meanwhile.
  it.each([['no route', undefined], ['an anchor', { fromAnchor: 1 }], ['a bend', { waypoints: [{ x: 3, y: 3 }] }]])('undoing a 2D edit of a line with %s, on an arranged board, is not an edit of its 3D route', (_what, route) => {
    seed({}, { layouts3d: { A: placedAt(0), B: placedAt(400) }, ...(route ? { lowerRouting: { c: route } } : {}) })
    // What the board draws: a 3D field, or its 2D twin.
    const board = () => { const c = drawn('d1', '3d'); return [c.waypoints3d ?? c.waypoints ?? [], c.fromAnchor3d ?? c.fromAnchor] }
    const [boardBefore, before] = [board(), state()]
    state().updateConnection('c', { waypoints: [{ x: 5, y: 5 }] })
    const step = diffModel(before, state())
    expect([...step.keys()]).toEqual(['r:d1:2d:c'])
    state().applyHistoryDiff(step, 'undo', [])
    expect(journal('d1')!.lowerRoutes.map(({ space }) => space)).toEqual(['2d'])
    expect(board()).toEqual(boardBefore)
    // Hers, which this screen has not received, is still there.
    const doc = change(empty({ 'route3d:c': { fromAnchor3d: 6 } } as never), (draft) => applyPlacementSnapshotToDiagramDoc(draft, journal('d1')!))
    expect(gatherRoutes(doc).lowerRouting!.c).toMatchObject({ fromAnchor3d: 6 })
  })

  it('"Align 3D with 2D" holds through the next 2D edit of a line whose first one is not on a server yet', () => {
    seed(SHARED, { layouts3d: { A: placedAt(0), B: placedAt(400) } })
    state().updateConnection('c', { waypoints: [{ x: 100, y: 100 }] })
    expect(byId('d1').lowerRouting!.c.waypoints3d).toEqual(SHARED.waypoints)
    state().resetDiagram3dLayout('d1')
    state().updateConnection('c', { waypoints: [{ x: 200, y: 200 }] })

    expect(flushed(empty())).toEqual(byId('d1').lowerRouting!.c)
    expect(flushed(empty()).waypoints3d).toBeUndefined()
  })

  it('a route that forks the board takes the full write: the journal holds the line, not the shapes', () => {
    useUIStore.setState({ canvasViewMode: '3d' })
    const revision = state().placementRevision
    state().updateConnection('c', { waypoints: [{ x: 70, y: 70 }] })
    expect(byId('d1').layouts3d).toBeDefined()
    expect(state().placementRevision).toBe(revision)
    state().updateConnection('c', { waypoints: [{ x: 80, y: 80 }] })
    expect(state().placementRevision).toBeGreaterThan(revision)
  })
})

describe('undo', () => {
  function undoOf(edit: () => void, meanwhile?: () => void) {
    const before = state()
    edit()
    const diff = diffModel(before, state())
    meanwhile?.()
    return { diff, outcome: state().applyHistoryDiff(diff, 'undo', []) }
  }

  it('gives a line back the route it was drawn with, and redo brings the new one back', () => {
    const before = drawn('d1')
    const { diff } = undoOf(() => state().applyDiagramLayout('d1', {}, [LAYOUT]))
    expect(drawn('d1')).toEqual(before)
    state().applyHistoryDiff(diff, 'redo', [])
    expect(drawn('d1')).toMatchObject({ fromAnchor: 4, waypoints: [{ x: 330, y: -40 }] })
  })

  it('undoes one line, not the whole map: another line routed since keeps its route', () => {
    useModelStore.setState({
      connections: [...state().connections, conn('k', 'B', 'A')],
      diagrams: [diagram('d1', { connectionIds: ['c', 'k'] }), diagram('d2')],
    })
    const { outcome } = undoOf(
      () => state().updateConnection('c', { shape: 'straight' }),
      () => useModelStore.setState({ diagrams: state().diagrams.map((d) => d.id === 'd1' ? { ...d, lowerRouting: { ...d.lowerRouting, k: { shape: 'curved', fromAnchor: 5 } } } : d) }),
    )
    expect(outcome.skipped).toBe(0)
    expect(drawn('d1').shape).toBe('curved')
    expect(byId('d1').lowerRouting?.k).toEqual({ shape: 'curved', fromAnchor: 5 })
  })

  // Each call writes the whole journal to disk at once: one per line was
  // quadratic (0.3-0.6 s for 500 lines, correctness lens, 2026-12-24).
  it('undoing a layout journals its routes in one go', () => {
    useModelStore.setState({
      connections: [...state().connections, conn('e', 'B', 'A')],
      diagrams: [diagram('d1', { connectionIds: ['c', 'e'] }), diagram('d2')],
    })
    const before = state()
    state().applyDiagramLayout('d1', {}, [LAYOUT, { ...LAYOUT, id: 'e' }])
    const diff = diffModel(before, state())
    const record = vi.spyOn(pendingPlacementIntents, 'record')
    state().applyHistoryDiff(diff, 'undo', [])
    expect(record).toHaveBeenCalledTimes(1)
    expect(journal('d1')!.lowerRoutes.map((route) => route.pair).sort()).toEqual(['c', 'e'])
    record.mockRestore()
  })

  it('a step holding both halves of a line journals both, whatever the order of its lines', () => {
    // An old document: the shared connection carries a 3D half as well, which is
    // what a write of the 2D half alone would carry along.
    const board = { waypoints3d: [{ x: 9, y: 9 }] }
    useModelStore.setState({ connections: [conn('c', 'A', 'B', { ...SHARED, ...board }), conn('e', 'B', 'A')], diagrams: [diagram('d1', { connectionIds: ['c', 'e'] }), diagram('d2')] })
    const drawnNow = { waypoints: SHARED.waypoints, fromAnchor: 1, toAnchor: 7, lockedToAnchors: true, shape: 'curved' as const, labelPosition: 0.25 }
    const route = (space: '2d' | '3d', key: string, before: object, after: object) =>
      ({ type: 'route' as const, diagramId: 'd1', space, key, before, after })
    state().applyHistoryDiff(new Map([
      route('3d', 'e', { waypoints3d: [{ x: 1, y: 1 }] }, {}),
      route('2d', 'c', { waypoints: [{ x: 2, y: 2 }] }, drawnNow),
      route('3d', 'c', { waypoints3d: [{ x: 3, y: 3 }] }, board),
    ].map((change, index) => [String(index), change])) as never, 'undo', [])
    const entry = byId('d1').lowerRouting!.c
    expect(entry).toMatchObject({ waypoints: [{ x: 2, y: 2 }], waypoints3d: [{ x: 3, y: 3 }] })
    const halves = journal('d1')!.lowerRoutes.filter((r) => r.pair === 'c')
    expect(halves.find((r) => r.space === '3d')!.routing).toEqual({ waypoints3d: [{ x: 3, y: 3 }] })
    expect(halves.find((r) => r.space === '2d')!.routing).toEqual({ waypoints: [{ x: 2, y: 2 }] })
  })

  it('a colleague\'s later route of the same line stays', () => {
    const { outcome } = undoOf(
      () => state().updateConnection('c', { shape: 'straight' }),
      () => useModelStore.setState({ diagrams: state().diagrams.map((d) => d.id === 'd1' ? { ...d, lowerRouting: { c: { shape: 'straight', fromAnchor: 9 } } } : d) }),
    )
    expect(outcome.applied.size).toBe(0)
    expect(outcome.skipped).toBe(1)
    expect(drawn('d1')).toMatchObject({ shape: 'straight', fromAnchor: 9 })
  })

  it('is journaled, so a crash after Ctrl+Z does not bring the undone route back', () => {
    undoOf(() => state().applyDiagramLayout('d1', {}, [LAYOUT]))
    const record = journal('d1')?.lowerRoutes.find((r) => r.pair === 'c' && r.space === '2d')
    expect(record?.routing).toEqual(SHARED)
  })

  it('undoing the deletion of a connection brings its route on this diagram back', () => {
    state().applyDiagramLayout('d1', {}, [LAYOUT])
    const before = drawn('d1')
    undoOf(() => state().deleteConnection('c'))
    expect(drawn('d1')).toEqual(before)
    // The deletion forgot what was owed of it: the undo owes it again.
    expect(journal('d1')?.lowerRoutes).toEqual([expect.objectContaining({ pair: 'c', space: '2d' })])
  })

  // QA lens, 2026-12-25: the half she did not touch was skipped, and lost.
  it.each([
    ['3D', { fromAnchor3d: 7 }, { fromAnchor: 1, waypoints: [{ x: 1, y: 1 }] }, '2d'],
    ['2D', { fromAnchor: 7 }, { fromAnchor3d: 2, waypoints3d: [{ x: 2, y: 2 }] }, '3d'],
  ] as const)('undoing the deletion of a line a colleague routes in %s meanwhile gives its other view back', (_view, hers, mine, space) => {
    const both = { fromAnchor: 1, waypoints: [{ x: 1, y: 1 }], fromAnchor3d: 2, waypoints3d: [{ x: 2, y: 2 }] }
    seed({}, { lowerRouting: { c: both }, layouts3d: { A: { position: { x: 0, y: 0 }, size: { width: 160, height: 90 } } } })
    undoOf(() => state().deleteConnection('c'), () => {
      expect(byId('d1').lowerRouting?.c, 'VOID: not deleted').toBeUndefined()
      useModelStore.setState((s) => ({ diagrams: s.diagrams.map((d) => (d.id === 'd1' ? { ...d, lowerRouting: { c: hers } } : d)) }))
    })
    expect(state().connections.some((c) => c.id === 'c')).toBe(true)
    expect(byId('d1').lowerRouting?.c).toEqual({ ...mine, ...hers })
    // Only that view is owed: hers is not mine to write again.
    expect(journal('d1')?.lowerRoutes).toEqual([expect.objectContaining({ pair: 'c', space })])
  })

  it('redone where the diagram has no entry any more, an old document\'s line keeps its 3D route', () => {
    const board = [{ x: 9, y: 9 }]
    seed({ ...SHARED, waypoints3d: board }, { layouts3d: {} })
    const { diff } = undoOf(() => state().updateConnection('c', { fromAnchor: 4 }))
    useModelStore.setState((s) => ({ diagrams: s.diagrams.map((d) => (d.id === 'd1' ? { ...d, lowerRouting: {} } : d)) }))
    expect(drawn('d1', '3d').waypoints, 'VOID: no 3D route').toEqual(board)
    pendingPlacementIntents.clearWorkspace(workspaceKey())
    state().applyHistoryDiff(diff, 'redo', [])
    expect(drawn('d1').fromAnchor).toBe(4)
    expect(drawn('d1', '3d').waypoints).toEqual(board)
    // The document has no entry either: the record says the half this step left alone.
    expect(journal('d1')?.lowerRoutes).toEqual([expect.objectContaining({ pair: 'c', space: '2d', other: { waypoints3d: board } })])
  })

  it('undoing a 2D edit of a line with a route in both views says nothing of the 3D one', () => {
    seed({}, { lowerRouting: { c: { fromAnchor: 1, fromAnchor3d: 2 } }, layouts3d: {} })
    undoOf(() => state().updateConnection('c', { fromAnchor: 4 }))
    const records = journal('d1')!.lowerRoutes.map(({ pair, space, routing, other }) => ({ pair, space, routing, other }))
    expect(records).toEqual([{ pair: 'c', space: '2d', routing: { fromAnchor: 1 }, other: undefined }])
  })

  it('undoing the creation of a line a colleague routed since leaves no route behind', () => {
    let id = ''
    undoOf(() => { id = state().addConnection({ fromId: 'A', toId: 'B', type: 'solid' } as never) }, () => {
      useModelStore.setState((s) => ({ diagrams: s.diagrams.map((d) => (d.id === 'd1' ? { ...d, lowerRouting: { ...d.lowerRouting, [id]: { fromAnchor: 9 } } } : d)) }))
    })
    expect(state().connections.some((c) => c.id === id), 'VOID: not undone').toBe(false)
    expect(byId('d1').lowerRouting?.[id]).toBeUndefined()
  })

  it('undoing the cleared bends of a line a colleague deleted meanwhile writes no route', () => {
    seed({}, { lowerRouting: { c: { waypoints: [{ x: 1, y: 1 }] } } })
    const { outcome } = undoOf(() => state().updateConnection('c', { waypoints: undefined }), () => {
      expect(byId('d1').lowerRouting?.c, 'VOID: the route is not empty').toEqual({})
      pendingPlacementIntents.clearWorkspace(workspaceKey())
      useModelStore.setState((s) => ({
        connections: [], diagrams: s.diagrams.map((d) => ({ ...d, connectionIds: [], lowerRouting: {} })),
      }))
    })
    expect(outcome.applied.size).toBe(0)
    expect(byId('d1').lowerRouting?.c).toBeUndefined()
    expect(journal('d1')?.lowerRoutes ?? []).toEqual([])
  })

  // QA lens, 2026-12-25: a redo spares a line still in use but takes its route, and
  // the next step took the shared connection's routing for somebody's edit.
  it('a line in use, deleted, undone, redone and undone again, has its route in both views', () => {
    const both = { fromAnchor: 1, waypoints: [{ x: 1, y: 1 }], fromAnchor3d: 2, waypoints3d: [{ x: 2, y: 2 }] }
    seed({}, { lowerRouting: { c: both }, layouts3d: { A: { position: { x: 0, y: 0 }, size: { width: 160, height: 90 } } } })
    const { diff } = undoOf(() => state().deleteConnection('c'))
    expect(byId('d1').lowerRouting?.c).toEqual(both)
    const { flows } = state()
    useModelStore.setState({ flows: [{ id: 'f', name: 'f', steps: [{ id: 's', connectionId: 'c' }] }] } as never)
    state().applyHistoryDiff(diff, 'redo', [])
    expect(state().connections.some((c) => c.id === 'c'), 'VOID: removed').toBe(true)
    expect(byId('d1').lowerRouting?.c, 'VOID: the route stayed').toBeUndefined()
    state().applyHistoryDiff(diff, 'undo', [])
    useModelStore.setState({ flows })
    expect(byId('d1').connectionIds).toContain('c')
    expect(byId('d1').lowerRouting?.c).toEqual(both)
  })

  it('a line in use, drawn with its anchors, undone and redone, has them again', () => {
    const before = state()
    const id = state().addConnection({ fromId: 'A', toId: 'B', type: 'solid', fromAnchor: 2, toAnchor: 8 } as never)
    const route = byId('d1').lowerRouting?.[id]
    const creation = diffModel(before, state())
    const { flows } = state()
    useModelStore.setState({ flows: [{ id: 'f', name: 'f', steps: [{ id: 's', connectionId: id }] }] } as never)
    state().applyHistoryDiff(creation, 'undo', [])
    expect(byId('d1').lowerRouting?.[id], 'VOID: the route stayed').toBeUndefined()
    state().applyHistoryDiff(creation, 'redo', [])
    useModelStore.setState({ flows })
    expect(route).toMatchObject({ fromAnchor: 2, toAnchor: 8 })
    expect(byId('d1').lowerRouting?.[id]).toEqual(route)
  })

  // Correctness lens, 2026-12-25: a line in use is not removed, but its route is.
  it('undoing the creation of a connection a flow uses since leaves no route owed either', () => {
    const before = state()
    const id = state().addConnection({ fromId: 'A', toId: 'B', type: 'solid', fromAnchor: 2 } as never)
    const creation = diffModel(before, state())
    const { flows } = state()
    useModelStore.setState({ flows: [{ id: 'f', name: 'f', steps: [{ id: 's', connectionId: id }] }] } as never)
    state().applyHistoryDiff(creation, 'undo', [])
    useModelStore.setState({ flows })
    expect(state().connections.some((c) => c.id === id), 'VOID: removed').toBe(true)
    expect(byId('d1').lowerRouting?.[id]).toBeUndefined()
    expect(journal('d1')?.lowerRoutes ?? []).toEqual([])
  })

  it('undoing the creation of a connection with anchors leaves no route owed', () => {
    let id = ''
    undoOf(() => { id = state().addConnection({ fromId: 'A', toId: 'B', type: 'solid', fromAnchor: 2 } as never) })
    expect(state().connections.some((c) => c.id === id), 'VOID: not undone').toBe(false)
    expect(byId('d1').lowerRouting?.[id]).toBeUndefined()
    expect(journal('d1')?.lowerRoutes ?? []).toEqual([])
  })

  // Correctness lens, 2026-12-24: the creation has no route to take back, the bend had one.
  it('undoing the bend, then the creation, of a connection without anchors leaves none either', () => {
    const before = state()
    const id = state().addConnection({ fromId: 'A', toId: 'B', type: 'solid' } as never)
    const created = state()
    state().updateConnection(id, { waypoints: [{ x: 5, y: 5 }] })
    const [bend, creation] = [diffModel(created, state()), diffModel(before, created)]
    state().applyHistoryDiff(bend, 'undo', [])
    expect(journal('d1')?.lowerRoutes, 'VOID: no route owed').toHaveLength(1)
    state().applyHistoryDiff(creation, 'undo', [])
    expect(state().connections.some((c) => c.id === id), 'VOID: not undone').toBe(false)
    expect(journal('d1')?.lowerRoutes ?? []).toEqual([])
  })
})

describe('connections entering and leaving a diagram', () => {
  it('a new connection keeps its anchors on the diagram it was drawn on', () => {
    const id = state().addConnection({ fromId: 'A', toId: 'B', type: 'solid', fromAnchor: 2, toAnchor: 8, lockedToAnchors: true } as never)
    const stored = state().connections.find((c) => c.id === id)!
    expect(stored.fromAnchor).toBeUndefined()
    expect(byId('d1').lowerRouting?.[id]).toMatchObject({ fromAnchor: 2, toAnchor: 8, lockedToAnchors: true })
  })

  // QA lens 2026-12-24 (mutants S7, S19 survived).
  it('a new connection with anchors is journaled with its whole route, the diagram\'s default shape included', () => {
    useModelStore.setState({ diagrams: [diagram('d1', { defaultConnectionShape: 'straight' }), diagram('d2')] })
    const id = state().addConnection({ fromId: 'A', toId: 'B', type: 'solid', fromAnchor: 2 } as never)
    const route = { shape: 'straight', fromAnchor: 2 }
    expect(byId('d1').lowerRouting?.[id]).toEqual(route)
    expect(journal('d1')?.lowerRoutes).toEqual([expect.objectContaining({ pair: id, routing: route })])
  })

  it.each([
    ['deleteConnection', () => state().deleteConnection('c')],
    ['deleteObject', () => state().deleteObject('A')],
    ['deleteGroup', () => {
      useModelStore.setState({
        groups: [{ id: 'g', name: 'g', kind: 'logical', memberIds: [], position: { x: 0, y: 0 }, size: { width: 9, height: 9 } } as never],
        connections: [conn('c', 'A', 'g', SHARED)],
      })
      state().deleteGroup('g')
    }],
    ['deleteSelectedItems', () => {
      useModelStore.setState({ selectedItems: [{ id: 'c', type: 'connection' }] })
      state().deleteSelectedItems()
    }],
  ])('%s drops the route everywhere, so the id coming back does not resurrect it', (_name, remove) => {
    state().applyDiagramLayout('d1', {}, [LAYOUT])
    state().applyDiagramLayout('d2', {}, [LAYOUT])
    expect(journal('d2')?.lowerRoutes, 'VOID: no route owed').toHaveLength(1)
    remove()
    expect(byId('d1').lowerRouting?.c).toBeUndefined()
    expect(byId('d2').lowerRouting?.c).toBeUndefined()
    // QA 2026-12-24: the record laid the route back on the next projection, and
    // the next full write stored it.
    expect(journal('d1')?.lowerRoutes ?? []).toEqual([])
    expect(journal('d2')?.lowerRoutes ?? []).toEqual([])
  })
})
