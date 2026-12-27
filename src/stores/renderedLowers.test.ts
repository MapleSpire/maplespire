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
 * The derived connections of a WINDOWED store (boot-from-server): the open
 * diagram is there, the relationships its derived connections stand for are
 * not. Re-deriving used to remove every one of them (2026-12-24).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { __lowerSyncForTest, useModelStore } from './modelStore'
import { useUIStore } from './uiStore'
import { undoHistory } from '../lib/history/undoHistory'
import { forgetRenderedLowers, noteRenderedLowers } from '../lib/diagrams/renderedLowers'
import type { C4Object, Connection, Diagram, Group } from '../types'

function obj(id: string, over: Partial<C4Object> = {}): C4Object {
  return {
    id, type: 'system', name: id, position: { x: 0, y: 0 }, size: { width: 160, height: 90 },
    tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {}, ...over,
  }
}
function conn(id: string, fromId: string, toId: string, over: Partial<Connection> = {}): Connection {
  return { id, fromId, toId, type: 'solid', ...over }
}
function diagram(id: string, over: Partial<Diagram> = {}): Diagram {
  return { id, name: id, type: 'context', objectIds: [], connectionIds: [], groupIds: [], ...over }
}
const lower = (from: string, to: string): Connection =>
  ({ id: `lower:${from}→${to}`, fromId: from, toId: to, kind: 'lower', type: 'dashed', label: '' })

const AB = lower('A', 'B')
const BC = lower('B', 'C')
const GA = lower('G', 'A')
const RENDERED = [AB, BC, GA]

const state = () => useModelStore.getState()
const ids = () => state().diagrams.find((d) => d.id === 'open')!.connectionIds
const sync = () => state().syncLowerConnections('open')
const patchOpen = (over: Partial<Diagram>) =>
  useModelStore.setState({ diagrams: state().diagrams.map((d) => (d.id === 'open' ? { ...d, ...over } : d)) })

/** What `projectActiveFromServer` leaves: the open diagram, its own edge, and
 * the derived connections of the render. The relationships below are absent. */
beforeEach(() => {
  __lowerSyncForTest.reset()
  useModelStore.setState({
    objects: [obj('A'), obj('B'), obj('C')],
    connections: [conn('own', 'A', 'C'), ...RENDERED],
    groups: [{ id: 'G', name: 'G', objectIds: [], tagAssignments: {}, tagOrder: [] } as unknown as Group],
    diagrams: [
      diagram('open', { objectIds: ['A', 'B', 'C'], groupIds: ['G'], connectionIds: ['own', ...RENDERED.map((c) => c.id)] }),
      diagram('other', { objectIds: ['A', 'B'] }),
    ],
    currentDiagramId: 'open', selectedItems: [],
    pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [], pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [],
  })
  noteRenderedLowers('open', RENDERED)
})
afterEach(() => {
  forgetRenderedLowers()
  __lowerSyncForTest.reset()
})

describe('derived connections of a diagram drawn from a render', () => {
  it('stay when nothing in the store supports them, without a store update', () => {
    const before = state()
    sync()
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id])
    // An update here counts as a local edit: it held the next render back 2.5 s.
    expect(state().diagrams).toBe(before.diagrams)
    expect(state().connections).toBe(before.connections)
  })

  it('stay through the debounced pass and the idle heal too', () => {
    state().syncAllLowerConnections()
    __lowerSyncForTest.drain()
    __lowerSyncForTest.scheduleHeal()
    __lowerSyncForTest.runHeal()
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id])
    // Nor does the pass lend them to a diagram that shows the same shapes.
    expect(state().diagrams.find((d) => d.id === 'other')!.connectionIds).toEqual([])
  })

  it('stay when a shape is added', () => {
    useModelStore.setState({ objects: [...state().objects, obj('N')] })
    state().addObjectToDiagram('N', 'open')
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id])
  })

  it('leave with the shape at either end, and only those', () => {
    state().removeObjectFromDiagram('C', 'open')
    expect(ids()).toEqual([AB.id, GA.id])
  })

  it('leave with the group at one end', () => {
    // Not through removeGroupFromDiagram, which sweeps the connections itself.
    patchOpen({ groupIds: [] })
    sync()
    expect(ids()).toEqual(['own', AB.id, BC.id])
    expect(state().connections.map((c) => c.id)).toEqual(['own', AB.id, BC.id])
  })

  it('leave when an end is gone, even if its parent is still drawn', () => {
    const inner = lower('a1', 'B')
    useModelStore.setState({
      objects: [...state().objects, obj('a1', { parentId: 'A' })],
      connections: [...state().connections, inner],
    })
    noteRenderedLowers('open', [...RENDERED, inner])
    patchOpen({ connectionIds: [...ids(), inner.id] })
    sync()
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id])
  })

  it('leave when an end is gone, even if its group is still drawn', () => {
    useModelStore.setState({ groups: [{ ...state().groups[0], objectIds: ['B'] }] })
    patchOpen({ objectIds: ['A', 'C'] })
    sync()
    expect(ids()).toEqual(['own', GA.id])
  })

  it('leave when an end is gone from the diagram, whichever end it is', () => {
    const only = (objectIds: string[]) => {
      patchOpen({ objectIds })
      sync()
    }
    only(['A', 'B'])
    expect(ids()).toEqual(['own', AB.id, GA.id]) // C is the `to` end
    only(['B'])
    expect(ids()).toEqual(['own']) // A is the `from` end of one, the `to` end of the other
  })

  it('leave when the diagram draws the pair itself, in that direction only', () => {
    useModelStore.setState({
      connections: [...state().connections, conn('ab', 'A', 'B'), conn('cb', 'C', 'B')],
      diagrams: state().diagrams.map((d) => (d.id === 'open' ? { ...d, connectionIds: [...d.connectionIds, 'ab', 'cb'] } : d)),
    })
    sync()
    expect(ids()).toEqual(['own', 'ab', 'cb', BC.id, GA.id])
  })

  it('leave when the next render no longer has them', () => {
    noteRenderedLowers('open', [BC, GA])
    sync()
    expect(ids()).toEqual(['own', BC.id, GA.id])
    noteRenderedLowers('open', [])
    sync()
    expect(ids()).toEqual(['own'])
  })

  it('leave when no diagram is projected any more', () => {
    noteRenderedLowers(null, [])
    sync()
    expect(ids()).toEqual(['own'])
  })

  it('are not vouched for by the render of another diagram, nor after the session', () => {
    noteRenderedLowers('other', RENDERED)
    sync()
    expect(ids()).toEqual(['own'])
  })

  it('are pruned as before once the session is over (a resident store is proof both ways)', () => {
    forgetRenderedLowers()
    sync()
    expect(ids()).toEqual(['own'])
    expect(state().connections.map((c) => c.id)).toEqual(['own'])
  })

  it('come back with the shape an undo restores', () => {
    useUIStore.setState({ canvasViewMode: '2d', currentView: 'diagram' })
    undoHistory.clear()
    undoHistory.endTask()
    state().removeObjectFromDiagram('C', 'open')
    __lowerSyncForTest.drain()
    expect(ids()).toEqual([AB.id, GA.id])
    undoHistory.endTask()
    expect(undoHistory.undo()).toBe(true)
    __lowerSyncForTest.drain()
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id])
    expect(state().connections.find((c) => c.id === BC.id)).toEqual(BC)
    expect(undoHistory.redo()).toBe(true)
    __lowerSyncForTest.drain()
    expect(ids()).toEqual([AB.id, GA.id])
  })

  it('come back when the diagram stops drawing the pair itself', () => {
    const own = (connectionIds: string[]) => {
      patchOpen({ connectionIds })
      sync()
    }
    useModelStore.setState({ connections: [...state().connections, conn('ab', 'A', 'B')] })
    own([...ids(), 'ab'])
    expect(ids()).toEqual(['own', 'ab', BC.id, GA.id])
    own(ids().filter((id) => id !== 'ab'))
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id])
  })

  it('are listed again when the diagram lists none', () => {
    patchOpen({ connectionIds: ['own'] })
    sync()
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id])
  })

  it('are drawn again when the store lists them without holding them', () => {
    useModelStore.setState({ connections: state().connections.filter((c) => c.id !== AB.id) })
    sync()
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id])
    expect(state().connections.filter((c) => c.id === AB.id)).toEqual([AB])
  })

  it('are listed once, even when an old document listed them too', () => {
    // Documents written before e91e77d6c could carry `lower:` ids; the
    // projection appends the render's after them.
    patchOpen({ connectionIds: [AB.id, ...ids()] })
    sync()
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id])
  })
})

describe('a derived connection this window made itself, beside rendered ones', () => {
  const child = () => {
    useModelStore.setState({
      objects: [...state().objects, obj('c1', { parentId: 'C' })],
      connections: [...state().connections, conn('deep', 'A', 'c1'), conn('deep2', 'c1', 'B')],
    })
    sync()
  }

  it('comes after them, and a second pass changes nothing', () => {
    child()
    // A→C is the diagram's own edge; C→B is new.
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id, 'lower:C→B'])
    const before = state()
    sync()
    expect(state().diagrams).toBe(before.diagrams)
  })

  it('leaves as soon as the relationship under it does: the window was its only proof', () => {
    child()
    useModelStore.setState({ connections: state().connections.filter((c) => c.id !== 'deep2') })
    sync()
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id])
  })

  it('a rendered one the window also supports keeps its place', () => {
    useModelStore.setState({
      objects: [...state().objects, obj('b1', { parentId: 'B' })],
      connections: [...state().connections, conn('deep', 'b1', 'C')],
    })
    const before = state()
    sync()
    expect(ids()).toEqual(['own', AB.id, BC.id, GA.id])
    expect(state().diagrams).toBe(before.diagrams)
  })
})
