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

import { describe, expect, it } from 'vitest'
import type { C4Object, Connection, Diagram, Group } from '../../../types'
import type { LayoutContext, LayoutSolution } from '../graph'
import { runChain } from './chain'
import { placeFreely, type PlaceInput } from './place'

const ANYTHING = { crossings: Infinity, against: Infinity, lineLength: Infinity }
const PADDING = { top: 40, bottom: 20, side: 20 }

function randomFrom(seed: number): (below: number) => number {
  let s = seed
  return (below) => {
    s = (s * 1103515245 + 12345) & 0x7fffffff
    return Math.floor((s / 0x7fffffff) * below) % Math.max(1, below)
  }
}

/** Any diagram a user can draw: loops, doubled and dangling lines, shapes with no
 * line, groups empty, nested, overlapping, or holding shapes of other diagrams. */
function anyDiagram(seed: number): { diagram: Diagram; ctx: LayoutContext } {
  const pick = randomFrom(seed)
  const n = 1 + pick(14)
  const id = (i: number) => `o${i}`
  const objects = Array.from({ length: n }, (_, i) => ({
    id: id(i), type: pick(5) === 0 ? 'actor' : 'app', name: id(i), position: { x: 0, y: 0 },
    size: { width: 60 + pick(240), height: 40 + pick(160) },
    tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
  }) as unknown as C4Object)
  const connections = Array.from({ length: pick(2 * n) }, (_, i) => ({
    id: `c${i}`, fromId: id(pick(n + 1)), toId: id(pick(n + 1)), type: 'solid', label: pick(2) ? 'uses it' : '',
  }) as Connection)
  const groups = Array.from({ length: pick(5) }, (_, i) => ({
    id: `g${i}`, name: `Group ${i}`, color: '#888888', tagAssignments: {}, tagOrder: [],
    objectIds: Array.from({ length: pick(n + 2) }, () => id(pick(n + 2))).filter((x, k, all) => all.indexOf(x) === k),
    ...(pick(3) === 0 ? { parentObjectId: 'somewhere', type: 'system', description: 'What it is for' } : {}),
  }) as unknown as Group)
  return {
    diagram: {
      id: 'd', name: 'd', type: 'container', layouts: {},
      objectIds: objects.map((o) => o.id), connectionIds: connections.map((c) => c.id), groupIds: groups.map((g) => g.id),
    } as Diagram,
    ctx: { objects, connections, groups },
  }
}

const finite = (s: LayoutSolution) => Object.values(s.layouts).every(({ position: p, size: z }) => [p.x, p.y, z.width, z.height].every(Number.isFinite))
  && Object.values(s.connPatches).every((c) => (c.waypoints ?? []).every((q) => Number.isFinite(q.x) && Number.isFinite(q.y)))

describe('runChain on any diagram', () => {
  it('places every shape once, apart from the others, inside its groups', () => {
    let grouped = 0
    const rooms = new Set<string>()
    for (let seed = 1; seed <= 150; seed++) {
      const { diagram, ctx } = anyDiagram(seed)
      const drawn = runChain(diagram, ctx, { moves: 1_500, seed, upward: 2.5 }, ANYTHING)!
      const at = `seed ${seed}`
      expect(finite(drawn), at).toBe(true)
      rooms.add(drawn.source.split('-').at(-1)!)
      expect(Number.isFinite(drawn.metrics.score), at).toBe(true)
      expect(diagram.objectIds.filter((id) => !drawn.layouts[id]), at).toEqual([])
      const boxes = diagram.objectIds.map((id) => ({ id, ...drawn.layouts[id].position, ...drawn.layouts[id].size }))
      for (const o of ctx.objects) expect(drawn.layouts[o.id].size, at).toEqual(o.size)
      for (const [i, a] of boxes.entries()) {
        for (const b of boxes.slice(i + 1)) {
          const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y
          expect(apart, `${at}: ${a.id} on ${b.id}`).toBe(true)
        }
      }
      for (const g of ctx.groups) {
        const box = drawn.layouts[g.id]
        const members = boxes.filter((b) => g.objectIds.includes(b.id))
        expect(box !== undefined, `${at}: ${g.id}`).toBe(members.length > 0)
        for (const m of members) {
          grouped++
          expect(m.x >= box.position.x && m.y >= box.position.y
            && m.x + m.width <= box.position.x + box.size.width && m.y + m.height <= box.position.y + box.size.height, `${at}: ${m.id} in ${g.id}`).toBe(true)
        }
      }
    }
    expect(grouped).toBeGreaterThan(200)
    // The best drawing, not always the tightest nor the last one tried.
    expect(rooms.size).toBeGreaterThan(1)
  }, 60_000)

  it('answers nothing when no drawing is within bounds', () => {
    const { diagram, ctx } = anyDiagram(3)
    expect(runChain(diagram, ctx, { moves: 500, seed: 1, upward: 2.5 }, { ...ANYTHING, crossings: -1 })).toBeNull()
  })
})

describe('placeFreely', () => {
  const nodes = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `${i}`, width: 100, height: 60 }))
  const at = (input: PlaceInput, seed = 1) => placeFreely(input, { moves: 8_000, seed, upward: 2.5 })(80, 80)

  it('answers an empty diagram with nothing', () => {
    expect(at({ nodes: [], edges: [], groups: [] }).size).toBe(0)
  })

  it('lays a chain out downwards', () => {
    const edges = [0, 1, 2].map((i) => ({ fromId: `${i}`, toId: `${i + 1}` }))
    const boxes = at({ nodes: nodes(4), edges, groups: [] })
    for (const e of edges) expect(boxes.get(e.toId)!.y).toBeGreaterThan(boxes.get(e.fromId)!.y)
  })

  it('unties four lines that cross where they start', () => {
    // 0-3 is the top row to begin with, 4-7 the next one in the opposite order.
    const edges = [[0, 7], [1, 6], [2, 5], [3, 4]].map(([a, b]) => ({ fromId: `${a}`, toId: `${b}` }))
    const boxes = at({ nodes: nodes(8), edges, groups: [] })
    const middle = (id: string) => boxes.get(id)!.x
    for (const e of edges) expect(Math.abs(middle(e.fromId) - middle(e.toId))).toBeLessThan(200)
  })

  it('answers the best placement it went through, not the last', () => {
    // One or two moves, at the hottest: many are taken although they make it worse.
    for (let seed = 1; seed <= 60; seed++) {
      const place = placeFreely({ nodes: nodes(2), edges: [{ fromId: '0', toId: '1' }], groups: [] }, { moves: 1 + (seed % 2), seed, upward: 2.5 })
      const boxes = place(80, 80)
      const [a, b] = [boxes.get('0')!, boxes.get('1')!]
      expect(b.y, `seed ${seed}`).toBeGreaterThanOrEqual(a.y)
      expect(b.x, `seed ${seed}`).toBeGreaterThanOrEqual(a.x)
    }
  })

  it('leaves room under a group for its border', () => {
    const groups = [{ members: ['0', '1'], padding: PADDING, titleWidth: 0 }]
    const boxes = at({ nodes: nodes(3), edges: [{ fromId: '0', toId: '1' }, { fromId: '1', toId: '2' }], groups })
    const bottom = Math.max(...['0', '1'].map((id) => boxes.get(id)!.y + 60))
    expect(boxes.get('2')!.y - bottom).toBeGreaterThanOrEqual(80 + PADDING.bottom)
  })

  it('brings a line into a group beside its title, not through it', () => {
    // A title three columns wide over a row of five: only its ends are free.
    const members = ['1', '2', '3', '4', '5']
    const groups = [{ members, padding: PADDING, titleWidth: 3 * 180 - 20 }]
    const edges = ['1', '5'].map((toId) => ({ fromId: '0', toId }))
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const boxes = at({ nodes: nodes(6), edges, groups }, seed)
      const inside = members.map((id) => boxes.get(id)!)
      const from = boxes.get('0')!
      const top = Math.min(...inside.map((b) => b.y))
      const middle = (Math.min(...inside.map((b) => b.x)) + Math.max(...inside.map((b) => b.x + 100))) / 2
      for (const { toId } of edges) {
        const to = boxes.get(toId)!
        if (from.y >= top) continue
        const entry = from.x + 50 + ((to.x - from.x) * (top - from.y - 60)) / (to.y - from.y)
        expect(Math.abs(entry - middle), `seed ${seed}, to ${toId}`).toBeGreaterThan(120)
      }
    }
  })

  it('keeps a stranger out of a group', () => {
    const groups = [{ members: ['0', '1', '2', '3'], padding: PADDING, titleWidth: 0 }]
    const edges = [['0', '4'], ['4', '3'], ['1', '2']].map(([fromId, toId]) => ({ fromId, toId }))
    for (const seed of [1, 2, 3]) {
      const boxes = at({ nodes: nodes(5), edges, groups }, seed)
      const inside = groups[0].members.map((id) => boxes.get(id)!)
      const stranger = boxes.get('4')!
      const between = (get: (b: { x: number; y: number }) => number) =>
        get(stranger) >= Math.min(...inside.map(get)) && get(stranger) <= Math.max(...inside.map(get))
      expect(between((b) => b.x) && between((b) => b.y), `seed ${seed}`).toBe(false)
    }
  })
})
