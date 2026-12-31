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

/** REGRESSION: the canvas draws shapes over labels, and a label longer than the gap between two columns was hidden at both ends. */

import { describe, expect, it } from 'vitest'
import type { C4Object, Connection, Diagram, Group } from '../../types'
import type { Box } from './geometry'
import { connectionGeometry, pathPointAt, pathTangentAt } from './geometry'
import { makeRoomForLabels, placeLabels } from './graph'
import { bestLayout, layoutDiagram, measureDiagram, optimizeDiagram } from './index'
import { layoutLabels } from './solution'
import { labelRect } from './metrics'
import { runChain } from './search/chain'

const LONG = 'Transforms the access token'
const systems = (...ids: string[]) => ids.map((id) => ({ id, type: 'system', name: id, size: { width: 160, height: 100 }, position: { x: 0, y: 0 } }) as unknown as C4Object)
const arrow = (id: string, fromId: string, toId: string, label: string) => ({ id, fromId, toId, label }) as unknown as Connection
const view = (objects: C4Object[], connections: Connection[]) => ({
  diagram: { id: 'd', name: 'Context', level: 'context', objectIds: objects.map(({ id }) => id), connectionIds: connections.map(({ id }) => id), groupIds: [] } as unknown as Diagram,
  ctx: { objects, connections, groups: [] },
})

/** The pixels of the label that its own two shapes hide, where the canvas draws it. */
function hidden({ layouts, connPatches }: Awaited<ReturnType<typeof bestLayout>>, { id, fromId, toId, label }: Connection): number {
  const box = (of: string): Box => ({ ...layouts[of].position, ...layouts[of].size })
  const patch = connPatches[id]
  const { segments } = connectionGeometry(box(fromId), box(toId), patch)
  const at = pathPointAt(segments, patch.labelPosition ?? 0.5), along = pathTangentAt(segments, patch.labelPosition ?? 0.5), offset = patch.labelOffset ?? 0
  const width = label!.length * 5.5 + 16, x = at.x - along.y * offset - width / 2, y = at.y + along.x * offset - 10
  return [fromId, toId].map(box).reduce((sum, one) => {
    const [wide, high] = [Math.min(x + width, one.x + one.width) - Math.max(x, one.x), Math.min(y + 20, one.y + one.height) - Math.max(y, one.y)]
    return sum + (wide > 0 && high > 0 ? wide : 0)
  }, 0)
}

describe('placeLabels', () => {
  const level = (length: number) => [{ x0: 0, y0: 0, cp1x: length / 3, cp1y: 0, cp2x: (length * 2) / 3, cp2y: 0, x1: length, y1: 0 }]

  it('puts a label on its line, and beside a line it would hide', () => {
    const placed = placeLabels([{ id: 'long', segments: level(300), label: 'reads' }], [])
    expect(placed.get('long')).toMatchObject({ t: 0.5, offset: 0 })
    const short = placeLabels([{ id: 'short', segments: level(60), label: 'reads' }], []).get('short')!
    expect(Math.abs(short.offset)).toBeGreaterThan(8)
    expect(short.at.y).toBe(short.offset)
  })

  it('puts a wide label beside a short line that goes down', () => {
    const down = [{ x0: 0, y0: 0, cp1x: 0, cp1y: 17, cp2x: 0, cp2y: 33, x1: 0, y1: 50 }]
    const { at, offset } = placeLabels([{ id: 'down', segments: down, label: 'x'.repeat(17) }], []).get('down')!
    expect(offset).not.toBe(0)
    // Half of the 101 px box, then clear of the line.
    expect(Math.abs(at.x)).toBeGreaterThan(50)
  })

  it('does not put a label on the arrowhead of its line, nor on another one', () => {
    const line = [{ x0: 0, y0: 0, cp1x: 40, cp1y: 0, cp2x: 80, cp2y: 0, x1: 120, y1: 0 }]
    // A shape over the first half: only the end of the line is free.
    const { at } = placeLabels([{ id: 'one', segments: line, label: 'x'.repeat(8) }], [{ id: 's', x: -200, y: -100, width: 262, height: 200 }]).get('one')!
    expect(at.x + 26 > 108 && Math.abs(at.y) < 15).toBe(false)
  })
})

describe('a label between two shapes', () => {
  it('reserves protocol space in compact 3D and keeps the full label for detailed 3D', async () => {
    const link = { ...arrow('uses', 'a', 'b', LONG), properties: { protocol: 'HTTPS' } }
    const { diagram, ctx } = view(systems('a', 'b'), [link])
    const compact = { ...diagram, detailsOnHover: true }
    const board = await optimizeDiagram(compact, ctx, 'lr', { space: '3d' })
    expect(board.solution.edgeGeoms[0].label).toBe('HTTPS')
    expect((await optimizeDiagram(diagram, ctx, 'lr', { space: '3d' })).solution.edgeGeoms[0].label).toBe(LONG)
    expect(link.label).toBe(LONG)
    expect(compact.detailsOnHover).toBe(true)
  })

  it('reserves only visible protocols in both layouts and the preview, without editing the connection', async () => {
    const link = { ...arrow('uses', 'a', 'b', LONG), properties: { protocol: 'HTTPS' } }
    const { diagram, ctx } = view(systems('a', 'b'), [link])
    const compact = { ...diagram, detailsOnHover: true }
    const custom = layoutDiagram(compact, ctx, 'lr')
    const placed = await bestLayout(compact, ctx, 'lr')
    for (const result of [custom, placed]) {
      expect(result.edgeGeoms[0].label).toBe('HTTPS')
      expect(measureDiagram({ ...compact, layouts: result.layouts }, ctx).edges[0].label).toBe('HTTPS')
    }
    expect(layoutDiagram(diagram, ctx, 'lr').edgeGeoms[0].label).toBe(LONG)
    expect(link.label).toBe(LONG)
    const noProtocol = { ...ctx, connections: [arrow('uses', 'a', 'b', LONG)] }
    expect(layoutDiagram(compact, noProtocol, 'lr').edgeGeoms[0].label).toBeUndefined()
  })

  it.each(['lr', 'tb', undefined] as const)('is not under them in the layout of a context view (%s)', async (hint) => {
    const uses = arrow('uses', 'a', 'b', LONG)
    const { diagram, ctx } = view(systems('a', 'b'), [uses])
    expect(hidden(await bestLayout(diagram, ctx, hint), uses)).toBe(0)
    expect(hidden(layoutDiagram(diagram, ctx, hint ?? 'lr'), uses)).toBe(0)
  })

  it.each(['lr', undefined] as const)('is not under them either when ELK places three shapes (%s)', async (hint) => {
    const first = arrow('first', 'a', 'c', 'Transforms the'), second = arrow('second', 'b', 'c', 'Trans')
    const { diagram, ctx } = view(systems('a', 'b', 'c'), [first, second])
    const placed = await bestLayout(diagram, ctx, hint)
    expect([first, second].map((one) => hidden(placed, one))).toEqual([0, 0])
  })

  it('is not under them in what the background search puts in place of the quick layout', () => {
    // A chain that comes back on itself: some of its shapes stand side by side.
    const links = [['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'e'], ['e', 'a'], ['a', 'c'], ['b', 'e']].map(([one, other], n) => arrow(`e${n}`, one, other, LONG))
    const { diagram, ctx } = view(systems('a', 'b', 'c', 'd', 'e'), links)
    const anything = { crossings: Infinity, against: Infinity, lineLength: Infinity }
    let sideBySide = 0
    for (let seed = 1; seed <= 12; seed += 1) {
      const placed = runChain(diagram, ctx, { moves: 1_500, seed, upward: 2.5 }, anything)!
      sideBySide += links.filter(({ fromId, toId }) => Math.abs(placed.layouts[fromId!].position.y - placed.layouts[toId!].position.y) < 60).length
      expect(links.map((one) => hidden(placed, one)), `seed ${seed}`).toEqual(links.map(() => 0))
    }
    expect(sideBySide).toBeGreaterThan(0)
  })

  it('leaves the shapes of a frame inside it', async () => {
    const links = [['a', 'b'], ['b', 'c'], ['c', 'd'], ['d', 'e'], ['e', 'a'], ['a', 'c'], ['b', 'e']].map(([one, other], n) => arrow(`e${n}`, one, other, 'Records every accounting movement in the'))
    const { diagram, ctx } = view(systems('a', 'b', 'c', 'd', 'e'), links)
    const groups = [['a', 'b'], ['c', 'd']].map((objectIds, n) => ({ id: `g${n}`, name: `Group ${n}`, type: 'group', objectIds })) as unknown as Group[]
    const framed = { ...diagram, groupIds: groups.map(({ id }) => id) }
    const outside = ({ layouts }: Awaited<ReturnType<typeof bestLayout>>) => groups.flatMap(({ id: frame, objectIds }) => objectIds.filter((id) => {
      const [one, all]: Box[] = [id, frame].map((of) => ({ ...layouts[of].position, ...layouts[of].size }))
      return one.x < all.x || one.y < all.y || one.x + one.width > all.x + all.width || one.y + one.height > all.y + all.height
    }))
    for (const hint of ['lr', 'tb', undefined] as const) expect(outside(await bestLayout(framed, { ...ctx, groups }, hint)), hint).toEqual([])
    let room = 0
    for (let seed = 1; seed <= 6; seed += 1) {
      const placed = runChain(framed, { ...ctx, groups }, { moves: 800, seed, upward: 2.5 }, { crossings: Infinity, against: Infinity, lineLength: Infinity })!
      room += placed.metrics.labelRoom ?? 0
      expect(outside(placed), `seed ${seed}`).toEqual([])
    }
    expect(room).toBeGreaterThan(0)
  })

  it.each([[[0, 1], [2, 3]], [[1, 2, 3]], []])('does not take away the direction that the author gave (groups %j %j)', async (...members) => {
    const objects = systems('a', 'b', 'c', 'd', 'e').map((object) => ({ ...object, size: { width: 200, height: 120 } }))
    const labels = ['Places and tracks customer orders using', 'Requests card payments and refunds from', 'Records every accounting movement in the', 'Settles the daily payments in batches with']
    const { diagram, ctx } = view(objects, labels.map((label, n) => arrow(`e${n}`, objects[n].id, objects[n + 1].id, label)))
    const groups = members.map((of, n) => ({ id: `g${n}`, name: `Group ${n}`, type: 'group', objectIds: of.map((n) => objects[n].id) })) as unknown as Group[]
    const { metrics } = await bestLayout({ ...diagram, groupIds: groups.map(({ id }) => id) }, { ...ctx, groups }, 'lr')
    expect(metrics.width).toBeGreaterThan(metrics.height)
  })

  const at = (x: number, y = 0): Box => ({ x, y, width: 160, height: 100 })
  it('keeps both ends of an HTTPS badge clear of columns with a 56 px gap', () => {
    const link = { ...arrow('uses', 'a', 'b', LONG), properties: { protocol: 'HTTPS' } }
    const { diagram, ctx } = view(systems('a', 'b'), [link])
    const compact = { ...diagram, detailsOnHover: true }
    const boxes = new Map([['a', at(0)], ['b', at(216)]])
    makeRoomForLabels(boxes, [link], layoutLabels(compact, [link]))
    expect(boxes.get('b')!.x - 160).toBe(77)
    const edge = layoutDiagram(compact, ctx, 'lr').edgeGeoms[0]
    expect(labelRect(edge.id, edge.labelAt!, edge.label!, edge.labelSize)).toMatchObject({ width: 65, height: 25 })
  })

  const room = (boxes: Record<string, Box>, ...labels: Array<[from: string, to: string, label: string]>) => {
    const map = new Map(Object.entries(boxes).map(([id, box]) => [id, { ...box }]))
    makeRoomForLabels(map, labels.map(([fromId, toId], n) => ({ id: `e${n}`, fromId, toId })), new Map(labels.map(([, , label], n) => [`e${n}`, { label }])))
    return Object.fromEntries([...map].map(([id, { x }]) => [id, x]))
  }

  it('moves nothing when it fits, or when it stands between two rows', () => {
    expect(room({ a: at(0), b: at(250) }, ['a', 'b', 'Uses'])).toEqual({ a: 0, b: 250 })
    expect(room({ a: at(0), b: at(0, 190) }, ['a', 'b', LONG])).toEqual({ a: 0, b: 0 })
    expect(room({ a: at(0), b: at(250, 400) }, ['a', 'b', LONG])).toEqual({ a: 0, b: 250 })
  })

  it('moves whole columns, whatever the direction of the arrow, and keeps those on the left', () => {
    const boxes = { a: at(0), b: at(250), below: at(250, 200), last: at(500) }
    const moved = room(boxes, ['b', 'a', LONG])
    expect(moved.a).toBe(0)
    expect(moved.b).toBeGreaterThan(250 + 60)
    expect(moved.below).toBe(moved.b)
    expect(moved.last - moved.b).toBe(250)
  })

  it('never goes through a shape of another row, and does not drift for a whole sentence', () => {
    // `wide` spans the gap: there is no place to cut.
    expect(room({ a: at(0), b: at(250), wide: { x: 100, y: 300, width: 400, height: 100 } }, ['a', 'b', LONG])).toEqual({ a: 0, b: 250, wide: 100 })
    expect(room({ a: at(0), b: at(250) }, ['a', 'b', 'x'.repeat(400)]).b).toBe(160 + 260)
  })
})
