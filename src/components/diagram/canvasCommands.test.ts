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

import { beforeEach, describe, expect, it } from 'vitest'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import type { C4Object, Connection, Diagram } from '../../types'
import { undoHistory } from '../../lib/history/undoHistory'
import { resolveConnectionRouting } from '../../lib/diagrams/lowerRouting'
import { resolveConnectionFor3d } from '../../lib/viewLayouts'
import { pendingPlacementIntents } from '../../lib/automerge/placementIntents'
import { currentWorkspaceRef, workspaceRefKey } from '../../lib/automerge/workspace'
import { readClipboardPayload, CANVAS_CLIPBOARD_MIME } from '../../lib/clipboard/canvasClipboard'
import {
  copySelection,
  cutSelection,
  duplicateSelection,
  pastePayload,
  PASTE_STEP,
  rememberedClipboard,
  removeSelectionFromDiagram,
  resetCanvasClipboard,
  selectAllOnDiagram,
} from './canvasCommands'

// The commands behind Ctrl+C/X/V/D/A and Delete, against the real store and
// the real undo history.

const object = (id: string, x: number): C4Object => ({
  id, type: 'app', name: id, position: { x, y: 0 }, size: { width: 100, height: 50 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
}) as C4Object
const place = (x: number, y = 0) => ({ position: { x, y }, size: { width: 100, height: 50 } })

const store = () => useModelStore.getState()
const diagram = (id: string) => store().diagrams.find((d) => d.id === id)!
const nextGesture = () => { undoHistory.seal(); undoHistory.endTask() }

beforeEach(() => {
  resetCanvasClipboard()
  useAutomergeStatus.setState({ editReady: true })
  useUIStore.setState({ canvasViewMode: '2d', currentView: 'diagram' })
  useModelStore.setState({
    objects: [object('A', 0), object('B', 300)],
    connections: [{ id: 'ab', fromId: 'A', toId: 'B', type: 'solid', label: 'calls' } as Connection],
    groups: [],
    tags: [],
    diagrams: [
      { id: 'd1', name: 'one', type: 'context', objectIds: ['A', 'B'], connectionIds: ['ab'], groupIds: [], layouts: { A: place(0), B: place(300) } } as Diagram,
      { id: 'd2', name: 'two', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as Diagram,
    ],
    currentDiagramId: 'd1',
    selectedItems: [{ id: 'A', type: 'object' }, { id: 'B', type: 'object' }],
    workspaceReadOnly: false,
    pendingDeletedObjectIds: [],
    pendingDeletedConnectionIds: [],
    pendingDeletedGroupIds: [],
  })
  undoHistory.clear()
  nextGesture()
})

describe('copy + paste', () => {
  it('pastes COPIES onto the same diagram, offset, selected, as ONE undo step', async () => {
    const encoded = copySelection()!
    expect(readClipboardPayload((t) => (t === CANVAS_CLIPBOARD_MIME ? encoded.json : null))?.objects).toHaveLength(2)
    nextGesture()
    const plan = (await pastePayload(rememberedClipboard()!))!
    expect(plan.mode).toBe('copy')
    expect(store().objects).toHaveLength(4)
    expect(store().connections.filter((c) => c.kind !== 'lower')).toHaveLength(2)
    // Payload order is selection order, so the first copy is A's. The name
    // suffix is localized ("(copy)" / "(copie)").
    const copyOfA = plan.newObjects[0]
    expect(copyOfA.id).not.toBe('A')
    expect(copyOfA.name).toMatch(/^A \(cop/)
    expect(diagram('d1').layouts?.[copyOfA.id].position).toEqual({ x: PASTE_STEP, y: PASTE_STEP })
    expect(store().selectedItems.map((s) => s.id).sort()).toEqual(plan.selection.map((s) => s.id).sort())

    // A second paste of the same copy cascades one step further.
    nextGesture()
    const second = (await pastePayload(rememberedClipboard()!))!
    expect(second.placements[second.newObjects[0].id].position)
      .toEqual({ x: 2 * PASTE_STEP, y: 2 * PASTE_STEP })

    nextGesture()
    undoHistory.undo()
    undoHistory.undo()
    expect(store().objects.map((o) => o.id).sort()).toEqual(['A', 'B'])
    expect(store().pendingDeletedObjectIds).toContain(copyOfA.id)
  })

  it('pastes the SAME elements into another diagram (a view of one model), connection included', async () => {
    copySelection()
    useModelStore.setState({ currentDiagramId: 'd2' })
    nextGesture()
    const plan = (await pastePayload(rememberedClipboard()!))!
    expect(plan.mode).toBe('reference')
    expect(store().objects).toHaveLength(2)
    expect([...diagram('d2').objectIds].sort()).toEqual(['A', 'B'])
    expect(diagram('d2').connectionIds).toEqual(['ab'])
    expect(diagram('d2').layouts?.A).toEqual(place(0))

    nextGesture()
    undoHistory.undo()
    expect(diagram('d2').objectIds).toEqual([])
    // The model is untouched by undoing a reference paste.
    expect(store().objects).toHaveLength(2)
    expect(store().pendingDeletedObjectIds).toEqual([])
  })

  it('takes the route SHOWN where it was copied, and writes it on the target diagram only', async () => {
    const drawnOnD1 = { shape: 'straight' as const, waypoints: [{ x: 150, y: 90 }], fromAnchor: 4, toAnchor: 10, lockedToAnchors: true }
    useModelStore.setState((s) => ({ diagrams: s.diagrams.map((d) => d.id === 'd1' ? { ...d, lowerRouting: { ab: drawnOnD1 } } : d) }))
    copySelection()
    useModelStore.setState({ currentDiagramId: 'd2' })
    nextGesture()
    const plan = (await pastePayload(rememberedClipboard()!))!
    expect(plan.mode).toBe('reference')
    expect(diagram('d2').lowerRouting?.ab).toMatchObject(drawnOnD1)
    expect(diagram('d1').lowerRouting).toEqual({ ab: drawnOnD1 })
    const shared = store().connections.find((c) => c.id === 'ab')!
    expect([shared.shape, shared.waypoints, shared.fromAnchor, shared.lockedToAnchors]).toEqual([undefined, undefined, undefined, undefined])
    // Journaled, or a reload before the write lands would lose it.
    const journal = pendingPlacementIntents.snapshot(workspaceRefKey(currentWorkspaceRef()), 'd2')
    expect(JSON.stringify(journal)).toContain('"pair":"ab"')
    expect(JSON.stringify(journal)).toContain('"x":150')

    nextGesture()
    undoHistory.undo()
    // Undone, the line is off d2, and put back there it draws like the shared connection.
    expect(diagram('d2').connectionIds).toEqual([])
    expect(resolveConnectionRouting(shared, diagram('d2').lowerRouting)).toEqual(shared)
  })

  describe('a line put back where its shapes have a place of their own in the other view', () => {
    type Route = NonNullable<Diagram['lowerRouting']>[string]
    const own: Route = {
      shape: 'straight', waypoints: [{ x: 150, y: 90 }], fromAnchor: 4,
      shape3d: 'curved', waypoints3d: [{ x: 10, y: 20 }], fromAnchor3d: 5,
    }
    const older: Route = {
      shape: 'curved', waypoints: [{ x: 1, y: 1 }], fromAnchor: 9,
      shape3d: 'curved', waypoints3d: [{ x: 2, y: 2 }], fromAnchor3d: 9,
    }
    const board = { layouts: { A: place(0), B: place(300) }, layouts3d: { A: place(0), B: place(500) } }
    /** Bends, anchor and shape of `ab` as diagram `id` draws it, in 2D and in 3D. */
    const drawn = (id: string) => {
      const line = resolveConnectionRouting(store().connections.find((c) => c.id === 'ab')!, diagram(id).lowerRouting)
      return [line, resolveConnectionFor3d(line)].map(({ waypoints, fromAnchor, shape }) => ({ waypoints, fromAnchor, shape }))
    }
    const view = (canvasViewMode: '2d' | '3d') => useUIStore.setState({ canvasViewMode })
    const give = (id: string, patch: Partial<Diagram>) =>
      useModelStore.setState((s) => ({ diagrams: s.diagrams.map((d) => (d.id === id ? { ...d, ...patch } : d)) }))
    const paste = async (options?: Parameters<typeof pastePayload>[1]) => {
      nextGesture()
      expect((await pastePayload(rememberedClipboard()!, options))!.mode).toBe('reference')
      nextGesture()
    }
    const owed = (space: '2d' | '3d') =>
      (pendingPlacementIntents.snapshot(workspaceRefKey(currentWorkspaceRef()), 'd1')?.lowerRoutes ?? []).filter((route) => route.space === space)

    // QA lens, 2026-12-25: the other view took the route of the one on screen.
    it.each([
      ['2d', 'a route of its own', { lowerRouting: { ab: own } }, {}],
      ['3d', 'a route of its own', { lowerRouting: { ab: own } }, {}],
      ['2d', 'the route of an old document', {}, own],
      ['3d', 'the route of an old document', {}, own],
    ] as const)('cut and pasted back in %s, with %s: drawn as before in both views', async (mode, _what, route, shared) => {
      give('d1', { ...board, ...route })
      useModelStore.setState((s) => ({ connections: s.connections.map((c) => ({ ...c, ...shared })) }))
      const before = drawn('d1')
      expect(before[0], 'VOID: one route').not.toEqual(before[1])
      view(mode)
      nextGesture()
      cutSelection()
      expect(diagram('d1').connectionIds, 'VOID: not cut').toEqual([])
      await paste()
      expect(diagram('d1').connectionIds).toEqual(['ab'])
      expect(drawn('d1')).toEqual(before)
      expect(diagram('d1')).toMatchObject(board)
      undoHistory.undo()
      undoHistory.undo()
      expect(drawn('d1')).toEqual(before)
    })

    // QA lens, 2026-12-25: the paste wrote the anchors the board only followed from 2D,
    // no step held them, and they stayed there with the start back everywhere else.
    it('routed in 2D, cut and pasted back in 3D, and all of it undone: drawn as at the start in both views', async () => {
      give('d1', board)
      useModelStore.setState((s) => ({ connections: s.connections.map((c) => ({ ...c, shape: 'curved' as const })) }))
      nextGesture()
      const before = drawn('d1')
      store().updateConnection('ab', { fromAnchor: 2, waypoints: [{ x: 50, y: 100 }] })
      nextGesture()
      expect(drawn('d1').map(({ fromAnchor }) => fromAnchor), 'VOID: the board does not follow the anchor').toEqual([2, 2])
      view('3d')
      cutSelection()
      await paste()
      for (let i = 0; i < 3; i++) undoHistory.undo()
      expect(drawn('d1').map((line) => ({ ...line, waypoints: line.waypoints ?? [] })))
        .toEqual(before.map((line) => ({ ...line, waypoints: line.waypoints ?? [] })))
      for (let i = 0; i < 3; i++) undoHistory.redo()
      expect(drawn('d1').map(({ fromAnchor }) => fromAnchor)).toEqual([2, 2])
    })

    it('without bends, cut and pasted back in 3D: bent in 2D since, it stays so on the board', async () => {
      give('d1', { ...board, lowerRouting: { ab: { shape: 'straight', fromAnchor: 4 } } })
      view('3d')
      cutSelection()
      await paste()
      view('2d')
      store().updateConnection('ab', { waypoints: [{ x: 5, y: 5 }] })
      expect(drawn('d1').map(({ waypoints }) => waypoints)).toEqual([[{ x: 5, y: 5 }], []])
    })

    // QA lens, 2026-12-25: B was added after the first 3D edit, so it has a 2D place only.
    it.each([
      ['a route of its own', { lowerRouting: { ab: own } }, {}],
      ['the route of an old document', {}, own],
    ] as const)('cut and pasted back in 2D, one end without a 3D place, with %s: drawn as before in both views', async (_what, route, shared) => {
      give('d1', { ...board, layouts3d: { A: place(0) }, ...route })
      useModelStore.setState((s) => ({ connections: s.connections.map((c) => ({ ...c, ...shared })) }))
      const before = drawn('d1')
      nextGesture()
      cutSelection()
      await paste()
      expect(drawn('d1')).toEqual(before)
    })

    it('pasted in 3D on a diagram that never showed it: both views show the copied route', async () => {
      useModelStore.setState((s) => ({ connections: s.connections.map((c) => ({ ...c, shape: 'curved' as const })) }))
      give('d1', { ...board, lowerRouting: { ab: own } })
      give('d2', { layouts3d: { C: place(0) } })
      copySelection()
      useModelStore.setState({ currentDiagramId: 'd2' })
      view('3d')
      await paste()
      const copied = { waypoints: [{ x: 150, y: 90 }], fromAnchor: 4, shape: 'straight' }
      expect(drawn('d2')).toEqual([copied, copied])
    })

    it.each(['2d', '3d'] as const)('pasted back in %s after a colleague re-routed the other view: hers stays, and is not written again', async (mode) => {
      give('d1', { ...board, lowerRouting: { ab: own } })
      const before = drawn('d1')
      view(mode)
      cutSelection()
      const hers: Route = mode === '2d' ? { waypoints3d: [{ x: 7, y: 7 }] } : { waypoints: [{ x: 7, y: 7 }] }
      give('d1', { lowerRouting: { ab: { ...own, ...hers } } })
      pendingPlacementIntents.clearWorkspace(workspaceRefKey(currentWorkspaceRef()))
      await paste()
      const mine = mode === '2d' ? 0 : 1
      expect(drawn('d1')[mine]).toEqual(before[mine])
      expect(drawn('d1')[1 - mine]).toMatchObject({ waypoints: [{ x: 7, y: 7 }] })
      expect(owed(mode)).toHaveLength(1)
      expect(owed(mode === '2d' ? '3d' : '2d')).toEqual([])
      expect(JSON.stringify(owed(mode))).not.toContain('"x":7')
    })

    it('a paste elsewhere on the diagram moves the bends of the view on screen only, like the shapes', async () => {
      give('d1', { ...board, lowerRouting: { ab: own } })
      cutSelection()
      // The two shapes span (0,0)-(400,50): centred on (300,125) they move by (100,100).
      await paste({ anchor: { x: 300, y: 125 } })
      expect(diagram('d1').layouts?.A.position).toEqual({ x: 100, y: 100 })
      expect(diagram('d1').layouts3d).toEqual(board.layouts3d)
      expect(drawn('d1').map((line) => line.waypoints)).toEqual([[{ x: 250, y: 190 }], [{ x: 10, y: 20 }]])
    })

    it('without bends where it was copied, it has none on a 3D board whose 2D route has some', async () => {
      give('d1', { ...board, lowerRouting: { ab: { shape: 'straight', fromAnchor: 4, shape3d: 'curved', fromAnchor3d: 5 } } })
      give('d2', { ...board, lowerRouting: { ab: older } })
      view('3d')
      copySelection()
      useModelStore.setState({ currentDiagramId: 'd2' })
      await paste()
      expect(drawn('d2')).toEqual([
        { waypoints: [{ x: 1, y: 1 }], fromAnchor: 9, shape: 'curved' },
        { waypoints: [], fromAnchor: 5, shape: 'curved' },
      ])
    })

    // d2 showed the line once: taking it off a diagram leaves its route behind.
    it.each([
      ['its shapes have a place there in 3D: that view keeps its route', board, { waypoints: [{ x: 2, y: 2 }], fromAnchor: 9, shape: 'curved' }],
      ['they have none: both views show the copied one', {}, { waypoints: [{ x: 150, y: 90 }], fromAnchor: 4, shape: 'straight' }],
    ] as const)('pasted in 2D on a diagram that had it, %s', async (_what, places, in3d) => {
      give('d1', { ...board, lowerRouting: { ab: own } })
      give('d2', { ...places, lowerRouting: { ab: older } })
      copySelection()
      useModelStore.setState({ currentDiagramId: 'd2' })
      await paste()
      expect(drawn('d2')).toEqual([{ waypoints: [{ x: 150, y: 90 }], fromAnchor: 4, shape: 'straight' }, in3d])
      expect(diagram('d1').lowerRouting).toEqual({ ab: own })
    })

    const copied = { waypoints: [{ x: 150, y: 90 }], fromAnchor: 4, shape: 'straight' }
    const flat = { shape: 'curved' as const, waypoints: [{ x: 1, y: 1 }], fromAnchor: 9 }

    it.each([
      ['only its first end has a place there', { A: place(0) }],
      ['only its second end has a place there', { B: place(0) }],
    ])('pasted in 2D, no 3D route on that diagram, %s: both views show the copied route', async (_what, layouts3d) => {
      // An old document: the 2D route is on the shared connection.
      useModelStore.setState((s) => ({ connections: s.connections.map((c) => ({ ...c, ...flat })) }))
      give('d1', { ...board, lowerRouting: { ab: own } })
      give('d2', { layouts3d })
      copySelection()
      useModelStore.setState({ currentDiagramId: 'd2' })
      await paste()
      expect(drawn('d2')).toEqual([copied, copied])
    })

    it('pasted in 2D where both ends have a 3D place and the line a 2D route only: the board keeps what it drew', async () => {
      give('d1', { ...board, lowerRouting: { ab: own } })
      give('d2', { ...board, lowerRouting: { ab: flat } })
      copySelection()
      useModelStore.setState({ currentDiagramId: 'd2' })
      await paste()
      expect(drawn('d2')).toEqual([copied, flat])
    })

    it('pasted in 3D where the ends have a 3D place, no 2D one, and the line no route: both views show the copied route', async () => {
      useModelStore.setState((s) => ({ connections: s.connections.map((c) => ({ ...c, shape: 'curved' as const })) }))
      give('d1', { ...board, lowerRouting: { ab: own } })
      give('d2', { layouts: {}, layouts3d: board.layouts3d })
      copySelection()
      useModelStore.setState({ currentDiagramId: 'd2' })
      view('3d')
      await paste()
      // Copied in 2D: what lands on the board is the route 2D showed.
      expect(drawn('d2')).toEqual([copied, copied])
    })

    it('pasted in 3D on a diagram without any 2D place where the line has a 2D route: 2D keeps it', async () => {
      give('d1', { ...board, lowerRouting: { ab: own } })
      give('d2', { layouts: undefined, layouts3d: board.layouts3d, lowerRouting: { ab: flat } })
      copySelection()
      useModelStore.setState({ currentDiagramId: 'd2' })
      view('3d')
      await paste()
      expect(drawn('d2')).toEqual([flat, copied])
    })

    it('a pasted line without a shape of its own takes the default one of the diagram', async () => {
      give('d2', { defaultConnectionShape: 'straight' })
      copySelection()
      useModelStore.setState({ currentDiagramId: 'd2' })
      await paste()
      expect(diagram('d2').lowerRouting?.ab?.shape).toBe('straight')
    })

    it.each([
      ['2d', 'a 2D route only', { lowerRouting: { ab: flat } }, {}, { shape3d: 'curved', waypoints3d: flat.waypoints, fromAnchor3d: 9 }],
      ['3d', 'the route of an old document', {}, flat, flat],
    ] as const)('cut and pasted back in %s, with %s: the journal also says what the other view drew', async (mode, _what, route, shared, other) => {
      give('d1', { ...board, ...route })
      useModelStore.setState((s) => ({ connections: s.connections.map((c) => ({ ...c, ...shared })) }))
      pendingPlacementIntents.clearWorkspace(workspaceRefKey(currentWorkspaceRef()))
      view(mode)
      cutSelection()
      await paste()
      expect(owed(mode)).toEqual([expect.objectContaining({ pair: 'ab', other })])
    })
  })

  it('Paste as copy forces copies even into another view', async () => {
    copySelection()
    useModelStore.setState({ currentDiagramId: 'd2' })
    const plan = (await pastePayload(rememberedClipboard()!, { forceCopy: true }))!
    expect(plan.mode).toBe('copy')
    expect(store().objects).toHaveLength(4)
  })

  it('a paste that would land off screen is centred in the visible rectangle', async () => {
    copySelection()
    useModelStore.setState({ currentDiagramId: 'd2' })
    const plan = (await pastePayload(rememberedClipboard()!, { visibleRect: { x: 5000, y: 5000, width: 1000, height: 1000 } }))!
    const a = plan.placements.A
    expect(a.position.x).toBeGreaterThan(5000)
    expect(a.position.y).toBeGreaterThan(5000)
  })
})

describe('cut', () => {
  it('removes from THIS diagram only (never a model delete), and cut-then-paste elsewhere moves the elements', async () => {
    useModelStore.setState({ selectedItems: [{ id: 'A', type: 'object' }] })
    expect(cutSelection()).not.toBeNull()
    expect(diagram('d1').objectIds).toEqual(['B'])
    expect(store().objects.map((o) => o.id).sort()).toEqual(['A', 'B'])
    expect(store().pendingDeletedObjectIds).toEqual([])

    useModelStore.setState({ currentDiagramId: 'd2' })
    nextGesture()
    const plan = (await pastePayload(rememberedClipboard()!))!
    expect(plan.mode).toBe('reference')
    expect(diagram('d2').objectIds).toEqual(['A'])
  })

  it('cut back into the same diagram restores the original element, not a copy', async () => {
    useModelStore.setState({ selectedItems: [{ id: 'A', type: 'object' }] })
    cutSelection()
    nextGesture()
    const plan = (await pastePayload(rememberedClipboard()!))!
    expect(plan.mode).toBe('reference')
    expect([...diagram('d1').objectIds].sort()).toEqual(['A', 'B'])
    expect(diagram('d1').layouts?.A).toEqual(place(0))
  })

  it('is one undo step', () => {
    cutSelection()
    expect(diagram('d1').objectIds).toEqual([])
    undoHistory.undo()
    expect([...diagram('d1').objectIds].sort()).toEqual(['A', 'B'])
    expect(diagram('d1').connectionIds).toEqual(['ab'])
  })
})

describe('duplicate, select all, remove', () => {
  it('Ctrl+D duplicates next to the selection without touching the clipboard', async () => {
    const plan = (await duplicateSelection())!
    expect(plan.mode).toBe('copy')
    expect(rememberedClipboard()).toBeNull()
    // `x % PASTE_STEP === 0` also held for a duplicate stacked exactly ON the
    // original (x = 0): assert the actual step. Payload order is selection order.
    expect(plan.placements[plan.newObjects[0].id].position).toEqual({ x: PASTE_STEP, y: PASTE_STEP })
    expect(plan.placements[plan.newObjects[1].id].position).toEqual({ x: 300 + PASTE_STEP, y: PASTE_STEP })
    expect(diagram('d1').layouts?.[plan.newObjects[0].id].position).toEqual({ x: PASTE_STEP, y: PASTE_STEP })
    expect(store().objects).toHaveLength(4)
  })

  it('Ctrl+A selects every shape and group on the diagram', () => {
    useModelStore.setState({ selectedItems: [] })
    selectAllOnDiagram()
    expect(store().selectedItems.map((s) => s.id).sort()).toEqual(['A', 'B'])
  })

  it('Delete removes the selection from the diagram, undoable', () => {
    expect(removeSelectionFromDiagram()).toBe(true)
    expect(diagram('d1').objectIds).toEqual([])
    expect(store().objects).toHaveLength(2)
    undoHistory.undo()
    expect([...diagram('d1').objectIds].sort()).toEqual(['A', 'B'])
  })

  it('nothing selected: nothing to copy, cut or remove', () => {
    useModelStore.setState({ selectedItems: [] })
    expect(copySelection()).toBeNull()
    expect(cutSelection()).toBeNull()
    expect(removeSelectionFromDiagram()).toBe(false)
  })
})

describe('read-only', () => {
  it('a read-only workspace refuses a paste', async () => {
    copySelection()
    useModelStore.setState({ workspaceReadOnly: true })
    expect(await pastePayload(rememberedClipboard()!)).toBeNull()
    expect(store().objects).toHaveLength(2)
  })
})
