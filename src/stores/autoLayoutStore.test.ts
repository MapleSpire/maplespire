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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentWorkspaceRef, setActiveWorkspaceRef } from '../lib/automerge/workspace'
import { undoHistory } from '../lib/history/undoHistory'
import type { LayoutSolution } from '../lib/layout/graph'
import { filterAndMergeDiagramData } from '../lib/viewLayouts'
import type { C4Object, Connection, Diagram, Group } from '../types'
import type { SearchRun } from '../lib/layout/search/search'

// The real model store, undo history and comparison; the layout engine and the
// shared document are stood in for, so each test decides when a result comes and
// what happened meanwhile.

const mock = vi.hoisted(() => ({
  othersEdited: false,
  worth: true,
  pool: { run: async () => null } as object | null,
  optimize: vi.fn(),
  search: vi.fn(),
  /** Where shape A was each time the edits were sent to the document. */
  sent: [] as unknown[],
  /** How many of the next writes the document refuses. */
  refusals: 0,
}))
vi.mock('../lib/automerge/bridge', async (importActual) => ({
  ...(await importActual<typeof import('../lib/automerge/bridge')>()),
  watchOthersEdits: () => () => mock.othersEdited,
  writeEditsNow: () => {
    if (mock.refusals > 0) {
      mock.refusals--
      throw new Error('refused')
    }
    mock.sent.push(drawnAt())
  },
}))
vi.mock('../lib/layout', async (importActual) => ({
  ...(await importActual<typeof import('../lib/layout')>()),
  optimizeDiagram: mock.optimize,
}))
vi.mock('../lib/layout/layoutRunner', () => ({ layoutWorkerPool: async () => mock.pool }))
vi.mock('../lib/layout/search/judge', () => ({ worthSearching: () => mock.worth }))
vi.mock('../lib/layout/search/search', () => ({ SEARCH_ROUNDS: [[], [], []], searchLayout: mock.search }))

const { useModelStore } = await import('./modelStore')
const { useUIStore } = await import('./uiStore')
const { useAutoLayoutStore } = await import('./autoLayoutStore')

const size = { width: 160, height: 90 }
const object = (id: string) => ({
  id, type: 'app', name: id, position: { x: 0, y: 0 }, size,
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
}) as unknown as C4Object
/** Shapes A and B in one row, `x` naming the layout. */
const boxes = (x: number) => ({
  A: { position: { x, y: 0 }, size },
  B: { position: { x: x + 300, y: 0 }, size },
})
const solution = (x: number, waypointX: number) => ({
  layouts: boxes(x),
  connPatches: { c1: { waypoints: [{ x: waypointX, y: 0 }], lockedToAnchors: false } },
}) as unknown as LayoutSolution

const START = 0
const QUICK = 1000
const BETTER = 2000

const model = () => useModelStore.getState()
const drawnAt = (id = 'd1') => model().diagrams.find((d) => d.id === id)?.layouts?.A?.position.x
/** The route diagram d1 draws its line c1 with. */
const bend = () => model().diagrams[0].lowerRouting?.c1?.waypoints
const phase = () => useAutoLayoutStore.getState().phase
const start = () => useAutoLayoutStore.getState().start()

/** A search that answers when the test says so. */
function heldSearch() {
  let finish!: (found: LayoutSolution | null) => void
  let hooks!: SearchRun
  mock.search.mockImplementation((_d: unknown, _c: unknown, _q: unknown, run: SearchRun) => {
    hooks = run
    return new Promise((resolve) => { finish = resolve })
  })
  return {
    finish: (found: LayoutSolution | null = solution(BETTER, 7)) => finish(found),
    keepGoing: () => hooks.keepGoing(),
    round: (done: number) => hooks.onRound?.(done, 3),
  }
}

/** One gesture of the user, as the canvas records it. */
function gesture(act: () => void): void {
  undoHistory.seal()
  undoHistory.endTask()
  act()
}
const drag = (id: string, x: number) => gesture(() => model().moveObject(id, { x, y: 50 }))

/** What a colleague's change looks like once projected: new values, no undo step. */
function projected(change: Partial<ReturnType<typeof model>>): void {
  undoHistory.suppress(() => useModelStore.setState(change))
}

beforeEach(() => {
  mock.othersEdited = false
  mock.refusals = 0
  mock.sent = []
  mock.worth = true
  mock.pool = { run: async () => null }
  mock.optimize.mockReset().mockImplementation(async (input: Diagram) => ({ ...solution(QUICK, 5), input, solution: solution(QUICK, 5) }))
  mock.search.mockReset().mockResolvedValue(solution(BETTER, 7))
  useUIStore.setState({ canvasViewMode: '2d', cameraPreset: 'iso', currentView: 'diagram', fitRequestId: 0, fitKeepsMovedView: false })
  useModelStore.setState({
    objects: [object('A'), object('B'), object('far')],
    connections: [
      { id: 'c1', fromId: 'A', toId: 'B', type: 'solid', shape: 'curved' } as Connection,
      { id: 'low1', fromId: 'B', toId: 'A', type: 'solid', kind: 'lower' } as Connection,
    ],
    groups: [{ id: 'g1', name: 'Group', color: '#888888', objectIds: ['A'], tagAssignments: {}, tagOrder: [] } as unknown as Group],
    diagrams: [
      { id: 'd1', name: 'One', type: 'context', objectIds: ['A', 'B'], connectionIds: ['c1', 'low1'], groupIds: ['g1'], layouts: boxes(START) } as Diagram,
      { id: 'd2', name: 'Two', type: 'context', objectIds: ['A', 'B'], connectionIds: [], groupIds: [], layouts: boxes(START) } as Diagram,
    ],
    currentDiagramId: 'd1',
    selectedItems: [],
    workspaceReadOnly: false,
  })
  undoHistory.clear()
  undoHistory.busyOnCanvas = () => false
  useAutoLayoutStore.getState().stop()
})

afterEach(() => {
  vi.useRealTimers()
  undoHistory.busyOnCanvas = () => false
})

describe('Auto-layout: the quick layout, then the better one', () => {
  it('passes illustrated sizes and each view’s local overrides to layout', async () => {
    const diagram = model().getCurrentDiagram()!
    const objects = model().objects.map(o => ({ ...o, size: { width: 160, height: 100 } }))
    const layouts = boxes(START)
    layouts.A.size = objects[0].size
    useModelStore.setState({ objects, diagrams: [{ ...diagram, skinId: 'c4', layouts }] })
    await start()
    const planned = mock.optimize.mock.calls[0][1].objects as C4Object[]
    expect(planned.map(o => o.size)).toEqual([{ width: 200, height: 150 }, size, objects[2].size])
    expect(objects[0].size).toEqual({ width: 160, height: 100 })
    useUIStore.setState({ canvasViewMode: '3d' })
    const boardSize = { width: 230, height: 140 }
    useModelStore.setState({ diagrams: [{ ...diagram, layouts, layouts3d: { B: { position: layouts.B.position, size: boardSize } } }] })
    await start()
    const board = mock.optimize.mock.calls[1][1].objects as C4Object[]
    expect(board.map(o => o.size)).toEqual([{ width: 200, height: 150 }, boardSize, objects[2].size])
  })

  it('shows the quick layout at once, the better one when it comes, and one undo takes both back', async () => {
    const search = heldSearch()
    const run = start()
    await vi.waitFor(() => expect(phase()).toEqual({ kind: 'searching', step: 1, total: 3 }))
    expect(drawnAt()).toBe(QUICK)
    search.round(1)
    expect(phase()).toEqual({ kind: 'searching', step: 2, total: 3 })
    search.finish()
    await run

    expect(drawnAt()).toBe(BETTER)
    expect(bend()).toEqual([{ x: 7, y: 0 }])
    expect(phase()).toEqual({ kind: 'ended', outcome: 'better' })
    expect(undoHistory.undo()).toBe(true)
    expect(drawnAt()).toBe(START)
    expect(bend()).toBeUndefined()
    expect(undoHistory.undo()).toBe(false)
    expect(undoHistory.redo()).toBe(true)
    expect(drawnAt()).toBe(BETTER)
    expect(bend()).toEqual([{ x: 7, y: 0 }])
  })

  it('an edit made afterwards is its own undo step', async () => {
    await start()
    expect(drawnAt()).toBe(BETTER)
    drag('A', 5)
    undoHistory.undo()
    expect(drawnAt()).toBe(BETTER)
    undoHistory.undo()
    expect(drawnAt()).toBe(START)
  })

  it('a shape a colleague moved afterwards stays theirs when the layout is undone', async () => {
    await start()
    projected({ diagrams: model().diagrams.map((d) => (d.id === 'd1' ? { ...d, layouts: { ...d.layouts, B: { position: { x: 9, y: 9 }, size } } } : d)) })
    undoHistory.undo()
    expect(drawnAt()).toBe(START)
    expect(model().diagrams[0].layouts?.B?.position).toEqual({ x: 9, y: 9 })
  })

  it('still searches when the diagram already had the quick layout, as one undo step', async () => {
    model().applyDiagramLayout('d1', boxes(QUICK), [{ id: 'c1', waypoints: [{ x: 5, y: 0 }], lockedToAnchors: false }])
    undoHistory.clear()
    await start()
    expect(drawnAt()).toBe(BETTER)
    undoHistory.undo()
    expect(drawnAt()).toBe(QUICK)
    expect(undoHistory.undo()).toBe(false)
  })

  it('gives the search the diagram and the solution the quick run started from', async () => {
    const before = model().diagrams[0]
    await start()
    const [diagram, , quick] = mock.search.mock.calls[0]
    expect(diagram).toBe(before)
    expect(quick.layouts).toEqual(boxes(QUICK))
  })

  it('keeps the quick layout when nothing better is found', async () => {
    mock.search.mockResolvedValue(null)
    await start()
    expect(drawnAt()).toBe(QUICK)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'same' })
  })

  it('fits the view at once, then only if the user left it alone', async () => {
    const search = heldSearch()
    const run = start()
    await vi.waitFor(() => expect(phase()?.kind).toBe('searching'))
    expect(useUIStore.getState()).toMatchObject({ fitRequestId: 1, fitKeepsMovedView: false })
    search.finish()
    await run
    expect(useUIStore.getState()).toMatchObject({ fitRequestId: 2, fitKeepsMovedView: true })
  })

  it.each([
    ['a view with nothing to improve', () => { mock.worth = false }],
    ['a browser without layout workers', () => { mock.pool = null }],
    ['a canvas whose edits are not recorded', () => { useUIStore.setState({ currentView: 'objects' as never }) }],
  ])('does not search on %s', async (_name, arrange) => {
    arrange()
    await start()
    expect(drawnAt()).toBe(QUICK)
    expect(mock.search).not.toHaveBeenCalled()
    expect(phase()).toBeNull()
  })

  it('lays out the 3D board in its own layer', async () => {
    useUIStore.setState({ canvasViewMode: '3d' })
    await start()
    expect(drawnAt()).toBe(START)
    expect(model().diagrams[0].layouts3d?.A?.position.x).toBe(BETTER)
  })

  it('keeps the compact label setting for the 3D search', async () => {
    useUIStore.setState({ canvasViewMode: '3d' })
    model().updateDiagram('d1', { detailsOnHover: true })
    const input = model().diagrams[0]
    mock.optimize.mockResolvedValueOnce({ ...solution(QUICK, 5), input, solution: solution(QUICK, 5) })
    await start()
    expect(mock.search.mock.calls[0][0]).toBe(input)
    expect(model().diagrams[0].detailsOnHover).toBe(true)
  })

  it('makes room on the 3D board for what the camera flattens, in the better layout too', async () => {
    useUIStore.setState({ canvasViewMode: '3d' })
    const tall = solution(BETTER, 7)
    mock.search.mockResolvedValue({ ...tall, layouts: { ...tall.layouts, B: { position: { x: 1, y: 1000 }, size } } })
    await start()
    expect(model().diagrams[0].layouts3d?.B?.position.y).toBeGreaterThan(1100)
  })
})

// The search straightens most of the bent lines it finds, and a straight line's 2D
// route holds no bends: the first 3D edit has to copy that too, or the board goes
// on following 2D for this line.
describe('Auto-layout in 2D, then a shape moved on the 3D board', () => {
  const BY_HAND = [{ x: 1, y: 999 }]
  const bendByHand = () => gesture(() => model().updateConnection('c1', { waypoints: BY_HAND }))
  const onBoard = () => {
    const { diagrams, objects, connections, groups } = model()
    return filterAndMergeDiagramData(diagrams[0], objects, connections, groups, '3d').filteredConnections.find((c) => c.id === 'c1')?.waypoints ?? []
  }

  it.each<[string, () => void, () => unknown, unknown]>([
    ['bent in 2D', () => {}, bendByHand, BY_HAND],
    ['bent by a second auto-layout', () => {}, () => {
      mock.search.mockResolvedValue(null)
      return start()
    }, [{ x: 5, y: 0 }]],
    ['given back its 2D bend by two undos', bendByHand, () => [undoHistory.undo(), undoHistory.undo()], BY_HAND],
  ])('a line the better layout straightened stays straight there once %s', async (_how, before, after, bentTo) => {
    before()
    mock.search.mockResolvedValue({ ...solution(BETTER, 0), connPatches: { c1: { lockedToAnchors: false } } })
    await start()
    expect(bend(), 'VOID: the better layout is not straight').toBeUndefined()
    useUIStore.setState({ canvasViewMode: '3d' })
    drag('A', 40)
    useUIStore.setState({ canvasViewMode: '2d' })
    expect(onBoard()).toEqual([])
    await after()
    expect(bend(), 'VOID: not bent in 2D').toEqual(bentTo)
    expect(onBoard()).toEqual([])
  })
})

describe('Auto-layout: what stops the search', () => {
  /** Runs up to the search, lets `meanwhile` happen, then hands a better layout over. */
  async function searchedWhile(meanwhile: () => void) {
    const search = heldSearch()
    const run = start()
    await vi.waitFor(() => expect(phase()?.kind).toBe('searching'))
    expect(search.keepGoing()).toBe(true)
    meanwhile()
    const wentOn = search.keepGoing()
    search.finish()
    await run
    return wentOn
  }

  const diagramWith = (over: Partial<Diagram>) => projected({ diagrams: model().diagrams.map((d) => (d.id === 'd1' ? { ...d, ...over } : d)) })

  it.each<[string, () => void, number | undefined]>([
    ['the user moved a shape', () => drag('A', 5), 5],
    ['the user moved a shape and undid it with the quick layout', () => { drag('A', 5); undoHistory.undo(); undoHistory.undo() }, START],
    ['the user undid the quick layout', () => { undoHistory.undo() }, START],
    ['the user renamed a shape', () => gesture(() => model().updateObject('A', { name: 'Renamed' })), QUICK],
    ['someone else changed the document, nothing shown yet', () => { mock.othersEdited = true }, QUICK],
    ['someone else moved a shape', () => diagramWith({ layouts: { ...boxes(QUICK), A: { position: { x: 9, y: 9 }, size } } }), 9],
    ['someone else rerouted a derived line', () => diagramWith({ lowerRouting: { ...model().diagrams[0].lowerRouting, 'B→A': { waypoints: [{ x: 1, y: 1 }] } } }), QUICK],
    ['someone else rerouted a line of the model on this diagram', () => diagramWith({ lowerRouting: { c1: { waypoints: [{ x: 1, y: 1 }] } } }), QUICK],
    ['someone else took a shape off the diagram', () => diagramWith({ objectIds: ['A'] }), QUICK],
    ['the user chose another line shape for the diagram, which no undo step records', () => model().updateDiagram('d1', { defaultConnectionShape: 'straight' }), QUICK],
    ['the user switched to protocols while searching', () => model().updateDiagram('d1', { detailsOnHover: true }), QUICK],
    ['a colleague changed the visible labels', () => diagramWith({ detailsOnHover: true }), QUICK],
    ['someone else linked two shapes', () => projected({ connections: [...model().connections, { id: 'c2', fromId: 'B', toId: 'A', type: 'solid' } as Connection] }), QUICK],
  ])('%s', async (_name, meanwhile, left) => {
    expect(await searchedWhile(meanwhile)).toBe(false)
    expect(drawnAt()).toBe(left)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'stopped' })
  })

  it('someone else moved a shape on the 3D board, or the user turned the camera: the 3D layout was made for neither', async () => {
    useUIStore.setState({ canvasViewMode: '3d' })
    const at = () => model().diagrams[0].layouts3d?.A?.position.x
    expect(await searchedWhile(() => diagramWith({ layouts3d: { ...boxes(QUICK), A: { position: { x: 9, y: 9 }, size } } }))).toBe(false)
    expect(at()).toBe(9)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'stopped' })

    expect(await searchedWhile(() => useUIStore.setState({ cameraPreset: 'top' as never }))).toBe(false)
    expect(at()).toBe(QUICK)
    expect(phase()).toBeNull()
  })

  const home = currentWorkspaceRef()
  afterEach(() => setActiveWorkspaceRef(home))

  // Nobody edited the diagram: saying so would be a lie.
  it.each<[string, () => void]>([
    ['the user opened another diagram', () => useModelStore.setState({ currentDiagramId: 'd2' })],
    ['the user went to the 3D board', () => useUIStore.setState({ canvasViewMode: '3d' })],
    ['the user went to the model tables', () => useUIStore.setState({ currentView: 'objects' as never })],
    ['the user opened a draft, with the same diagram', () => setActiveWorkspaceRef({ ...home, versionId: 'draft' })],
    ['the workspace became read-only', () => useModelStore.setState({ workspaceReadOnly: true })],
    ['the diagram is gone', () => projected({ diagrams: model().diagrams.filter((d) => d.id !== 'd1') })],
  ])('%s: without a message', async (_name, meanwhile) => {
    expect(await searchedWhile(meanwhile)).toBe(false)
    expect(drawnAt()).not.toBe(BETTER)
    expect(mock.sent).toEqual([QUICK])
    expect(phase()).toBeNull()
  })

  it('the user moved a shape and undid only that: the move can still be redone', async () => {
    expect(await searchedWhile(() => { drag('A', 5); undoHistory.undo() })).toBe(false)
    expect(drawnAt()).toBe(QUICK)
    undoHistory.redo()
    expect(drawnAt()).toBe(5)
  })

  it.each<[string, () => void]>([
    ['the same values projected again', () => projected(structuredClone({ objects: model().objects, connections: model().connections, groups: model().groups, diagrams: model().diagrams }))],
    ['derived lines made again under other ids', () => {
      projected({ connections: [model().connections[0], { ...model().connections[1], id: 'low2' }] })
      diagramWith({ connectionIds: ['c1', 'low2'] })
    }],
    ['the size of a group as the canvas draws it', () => undoHistory.suppress(() => model().updateGroup('g1', { position: { x: 1, y: 2 }, size: { width: 3, height: 4 } }))],
    ['our own layout coming back from the server, stamped on the shapes', () => projected({
      objects: model().objects.map((o) => { const at = model().diagrams[0].layouts?.[o.id]; return at ? { ...o, position: at.position, size: { ...at.size } } : o }),
    })],
    ['a colleague choosing another skin', () => diagramWith({ skinId: 'other' })],
    ['an edit elsewhere in the model', () => projected({ objects: model().objects.map((o) => (o.id === 'far' ? { ...o, name: 'Renamed' } : o)) })],
    ['a click on a shape', () => useModelStore.setState({ selectedItems: [{ type: 'object', id: 'A' }] as never })],
  ])('not by %s', async (_name, meanwhile) => {
    expect(await searchedWhile(meanwhile)).toBe(true)
    expect(drawnAt()).toBe(BETTER)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'better' })
  })

  it('not by the empty map our own write adds to an older document', async () => {
    const straight = { ...solution(QUICK, 5), connPatches: {} }
    mock.optimize.mockResolvedValue({ ...straight, input: model().diagrams[0], solution: straight })
    expect(await searchedWhile(() => {
      expect(model().diagrams[0].lowerRouting ?? {}).toEqual({})
      diagramWith({ lowerRouting: model().diagrams[0].lowerRouting ? undefined : {} })
    })).toBe(true)
    expect(drawnAt()).toBe(BETTER)
  })

  it('not by a derived line that ends on a group, gone or back under another id', async () => {
    const onGroup = { id: 'low9', fromId: 'A', toId: 'g1', type: 'solid', kind: 'lower' } as Connection
    projected({ connections: [...model().connections, onGroup] })
    diagramWith({ connectionIds: ['c1', 'low1', 'low9'] })
    expect(await searchedWhile(() => {
      projected({ connections: model().connections.filter((c) => c.id !== 'low9') })
      diagramWith({ connectionIds: ['c1', 'low1'] })
    })).toBe(true)
    expect(drawnAt()).toBe(BETTER)
  })

  it('the user pressed Stop: the quick layout stays, without a message', async () => {
    const wentOn = await searchedWhile(() => useAutoLayoutStore.getState().stop())
    expect(wentOn).toBe(false)
    expect(drawnAt()).toBe(QUICK)
    expect(phase()).toBeNull()
  })
})

describe('Auto-layout: a result that comes in the middle of a gesture', () => {
  async function resultDuringDrag(release: () => void) {
    let held = false
    undoHistory.busyOnCanvas = () => held
    const search = heldSearch()
    const run = start()
    await vi.waitFor(() => expect(phase()?.kind).toBe('searching'))
    held = true
    search.finish()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(drawnAt()).toBe(QUICK)
    // The canvas writes the move after the pointer is up, in the same event.
    held = false
    release()
    await run
  }

  it('is dropped when the pointer stays down for ten seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let held = false
    undoHistory.busyOnCanvas = () => held
    const search = heldSearch()
    const run = start()
    await vi.waitFor(() => expect(phase()?.kind).toBe('searching'))
    held = true
    search.finish()
    await vi.advanceTimersByTimeAsync(11_000)
    await run
    expect(drawnAt()).toBe(QUICK)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'stopped' })
  })

  it('waits for the release, then gives way to the move', async () => {
    await resultDuringDrag(() => queueMicrotask(() => drag('A', 5)))
    expect(drawnAt()).toBe(5)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'stopped' })
  })

  it('waits for the release, then goes ahead when nothing moved', async () => {
    await resultDuringDrag(() => undefined)
    expect(drawnAt()).toBe(BETTER)
  })

  it('sees a change that comes just before the result is written, and never writes over one that comes just after', async () => {
    const theirs = () => projected({ diagrams: model().diagrams.map((d) => (d.id === 'd1' ? { ...d, layouts: { ...boxes(QUICK), A: { position: { x: 9, y: 9 }, size } } } : d)) })
    // `how` places the change around the last look: the run asks whether the canvas is
    // busy, lets the event loop turn once, asks again, looks, writes.
    const change = async (how: (asked: number) => void) => {
      const search = heldSearch()
      const run = start()
      await vi.waitFor(() => expect(phase()?.kind).toBe('searching'))
      let asked = 0
      undoHistory.busyOnCanvas = () => { how(++asked); return false }
      search.finish()
      await run
      expect(asked).toBe(2)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await change((asked) => { if (asked === 1) setTimeout(theirs, 0) })
    expect(drawnAt()).toBe(9)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'stopped' })

    undoHistory.busyOnCanvas = () => false
    await change((asked) => { if (asked === 2) theirs() })
    expect(drawnAt()).toBe(9)

    undoHistory.busyOnCanvas = () => false
    mock.sent = []
    let wrote: number | undefined
    let sent: unknown[] = []
    await change((asked) => { if (asked === 2) setTimeout(() => { wrote = drawnAt(); sent = [...mock.sent]; theirs() }, 0) })
    expect(wrote).toBe(BETTER)
    // In the document too: written later, ours would go over theirs.
    expect(sent).toEqual([QUICK, BETTER])
    expect(drawnAt()).toBe(9)
  })

  it('is written in a hidden tab, where timers wake once a minute', async () => {
    vi.useFakeTimers()
    const fake = globalThis.setTimeout
    vi.stubGlobal('setTimeout', (act: () => void, ms = 0) => fake(act, Math.max(ms, 60_000)))
    try {
      const run = start()
      await vi.advanceTimersByTimeAsync(200_000)
      await run
      expect(drawnAt()).toBe(BETTER)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not wait for ever', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    undoHistory.busyOnCanvas = () => true
    const run = start()
    await vi.waitFor(() => expect(mock.optimize).toHaveBeenCalled())
    await vi.advanceTimersByTimeAsync(11_000)
    await run
    expect(drawnAt()).toBe(START)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'refused' })
  })
})

describe('Auto-layout: before the quick layout is written', () => {
  async function computedWhile(meanwhile: () => void) {
    let finish!: () => void
    mock.optimize.mockImplementation((input: Diagram) => new Promise((resolve) => { finish = () => resolve({ ...solution(QUICK, 5), input, solution: solution(QUICK, 5) }) }))
    mock.worth = false
    const run = start()
    await vi.waitFor(() => expect(mock.optimize).toHaveBeenCalled())
    meanwhile()
    finish()
    await run
  }

  it('gives way to what the user did meanwhile', async () => {
    await computedWhile(() => drag('A', 5))
    expect(drawnAt()).toBe(5)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'refused' })
  })

  it('is not written on a diagram that gained a shape', async () => {
    await computedWhile(() => projected({ diagrams: model().diagrams.map((d) => (d.id === 'd1' ? { ...d, objectIds: ['A', 'B', 'far'] } : d)) }))
    expect(drawnAt()).toBe(START)
  })

  it.each(['2d', '3d'] as const)('refuses a compact result if full labels are visible again in %s', async (canvasViewMode) => {
    useUIStore.setState({ canvasViewMode })
    model().updateDiagram('d1', { detailsOnHover: true })
    await computedWhile(() => model().updateDiagram('d1', { detailsOnHover: false }))
    expect(drawnAt()).toBe(START)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'refused' })
  })

  it('goes ahead over shapes a colleague moved: it places every shape anyway', async () => {
    await computedWhile(() => {
      mock.othersEdited = true
      projected({ diagrams: model().diagrams.map((d) => (d.id === 'd1' ? { ...d, layouts: boxes(9) } : d)) })
    })
    expect(drawnAt()).toBe(QUICK)
  })

  it('gives way to a shape a colleague resized: it would put the old size back', async () => {
    const larger = { ...boxes(START), A: { position: { x: START, y: 0 }, size: { width: 300, height: 90 } } }
    await computedWhile(() => projected({ diagrams: model().diagrams.map((d) => (d.id === 'd1' ? { ...d, layouts: larger } : d)) }))
    expect(model().diagrams[0].layouts).toEqual(larger)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'refused' })
  })

  it('is written when the server stamps the boxes on the shapes meanwhile', async () => {
    await computedWhile(() => projected({ objects: model().objects.map((o) => ({ ...o, position: { x: 70, y: 70 }, size: { width: 161, height: 90 } })) }))
    expect(drawnAt()).toBe(QUICK)
  })
})

describe('Auto-layout: how a run ended', () => {
  it('says it for six seconds, even when the canvas is left meanwhile', async () => {
    vi.useFakeTimers()
    const run = start()
    await vi.advanceTimersByTimeAsync(100)
    await run
    expect(phase()).toEqual({ kind: 'ended', outcome: 'better' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(phase()).not.toBeNull()
    await vi.advanceTimersByTimeAsync(1_100)
    expect(phase()).toBeNull()
  })

  it('does not cut the next run short', async () => {
    vi.useFakeTimers()
    const first = start()
    await vi.advanceTimersByTimeAsync(100)
    await first
    await vi.advanceTimersByTimeAsync(5_000)
    drag('A', 5)
    heldSearch()
    void start()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(phase()).toEqual({ kind: 'searching', step: 1, total: 3 })
  })

  it('a search that failed says so, keeps the quick layout, and can be tried again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    mock.search.mockRejectedValueOnce(new Error('no answer within 30000 ms'))
    await start()
    expect(phase()).toEqual({ kind: 'ended', outcome: 'failed' })
    expect(drawnAt()).toBe(QUICK)
    expect(warn).toHaveBeenCalledOnce()
    warn.mockRestore()
    await start()
    expect(drawnAt()).toBe(BETTER)
  })

  it('without layout workers now, can be tried again', async () => {
    const pool = mock.pool
    mock.pool = null
    await start()
    expect(phase()).toBeNull()
    mock.pool = pool
    await start()
    expect(drawnAt()).toBe(BETTER)
  })
})

describe('Auto-layout: clicking again', () => {
  it('recomputes only when the visible label mode changes', async () => {
    await start()
    model().updateDiagram('d1', { detailsOnHover: false })
    await start()
    expect(mock.optimize).toHaveBeenCalledOnce()
    model().updateDiagram('d1', { detailsOnHover: true })
    await start()
    expect(mock.optimize).toHaveBeenCalledTimes(2)
  })

  it('after a complete run, only fits the view: the better layout is not taken back', async () => {
    await start()
    await start()
    expect(mock.optimize).toHaveBeenCalledOnce()
    expect(drawnAt()).toBe(BETTER)
    expect(useUIStore.getState().fitRequestId).toBe(3)
  })

  it.each([
    ['nothing better was found', () => { mock.search.mockResolvedValue(null) }],
    ['there was nothing to improve', () => { mock.worth = false }],
  ])('after a run where %s, only fits the view', async (_name, arrange) => {
    arrange()
    await start()
    await start()
    expect(mock.optimize).toHaveBeenCalledOnce()
    expect(useUIStore.getState().fitRequestId).toBe(2)
  })

  it('a run still placing writes nothing once another one took over', async () => {
    const ends: Array<() => void> = []
    mock.optimize.mockImplementation((input: Diagram) => new Promise((resolve) => { ends.push(() => resolve({ ...solution(QUICK, 5), input, solution: solution(QUICK, 5) })) }))
    mock.worth = false
    const runs: Array<Promise<void>> = []
    for (const [i, currentDiagramId] of ['d1', 'd2', 'd1'].entries()) {
      useModelStore.setState({ currentDiagramId })
      runs.push(start())
      await vi.waitFor(() => expect(ends).toHaveLength(i + 1))
    }
    ends[0]()
    await runs[0]
    expect(drawnAt('d1')).toBe(START)
    ends[1]()
    ends[2]()
    await Promise.all(runs)
    expect([drawnAt('d1'), drawnAt('d2')]).toEqual([QUICK, START])
  })

  it('runs again after an edit, or after an undo', async () => {
    await start()
    drag('A', 5)
    await start()
    expect(mock.optimize).toHaveBeenCalledTimes(2)
    undoHistory.undo()
    await start()
    expect(mock.optimize).toHaveBeenCalledTimes(3)
  })

  it('runs again after Stop', async () => {
    const search = heldSearch()
    const run = start()
    await vi.waitFor(() => expect(phase()?.kind).toBe('searching'))
    useAutoLayoutStore.getState().stop()
    search.finish()
    await run
    mock.search.mockResolvedValue(solution(BETTER, 7))
    await start()
    expect(drawnAt()).toBe(BETTER)
  })

  it('does nothing during a search', async () => {
    const search = heldSearch()
    const run = start()
    await vi.waitFor(() => expect(phase()?.kind).toBe('searching'))
    await start()
    expect(mock.optimize).toHaveBeenCalledOnce()
    search.finish()
    await run
    expect(drawnAt()).toBe(BETTER)
  })

  it('on another diagram, starts there and leaves the first alone', async () => {
    const search = heldSearch()
    const first = start()
    await vi.waitFor(() => expect(phase()?.kind).toBe('searching'))
    useModelStore.setState({ currentDiagramId: 'd2' })
    mock.search.mockResolvedValue(solution(BETTER, 7))
    await start()
    useModelStore.setState({ currentDiagramId: 'd1' })
    search.finish(solution(9, 9))
    await first
    expect(drawnAt('d1')).toBe(QUICK)
    expect(drawnAt('d2')).toBe(BETTER)
    expect(useAutoLayoutStore.getState()).toMatchObject({ diagramId: 'd2', phase: { kind: 'ended', outcome: 'better' } })
  })

  it('works again after a run that failed', async () => {
    mock.optimize.mockRejectedValueOnce(new Error('boom'))
    await expect(start()).rejects.toThrow('boom')
    expect(phase()).toBeNull()
    await start()
    expect(drawnAt()).toBe(BETTER)
  })

  it.each([
    ['the first write', 1, [BETTER]],
    ['both writes', 2, []],
  ])('a document that refuses %s stops nothing: the error is told, the layout can be undone', async (_name, refusals, sent) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mock.refusals = refusals
    const fits = useUIStore.getState().fitRequestId
    await start()
    expect(error).toHaveBeenCalledTimes(refusals)
    error.mockRestore()
    expect(mock.sent).toEqual(sent)
    expect(drawnAt()).toBe(BETTER)
    expect(useUIStore.getState().fitRequestId).toBe(fits + 2)
    expect(phase()).toEqual({ kind: 'ended', outcome: 'better' })
    undoHistory.undo()
    expect(drawnAt()).toBe(START)
  })
})
