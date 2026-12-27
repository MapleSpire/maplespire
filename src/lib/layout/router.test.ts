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

// Reported 2026-12-24: Auto-layout drew almost every connection as a curve, for
// nothing, and left crossings a different route would have avoided. Every check
// here reads the line the canvas DRAWS (geometry.ts), not the patch alone.

import { describe, expect, it } from 'vitest'
import { parseWorkspace } from '../structurizr/parser'
import { mapWorkspace } from '../structurizr/mapper'
import type { Diagram } from '../../types'
import { applyAutoLayout, bestLayout, measureDiagram, optimizeDiagram, type LayoutContext } from './index'
import { boundaryBoxes, groupTextBands, repairRoute } from './graph'
import { connectionGeometry, edgePoint, center, type Box, type Pt } from './geometry'
import { crossesOwnShape, crossingPoints, mergedLength, METRIC_CONST, segmentIntersectsRect, type Rect } from './metrics'
import { routeConnections, thinned, type Route, type RouteEdge, type ShapePreference } from './router'
import pret from '../structurizr/fixtures/pret.dsl?raw'
import bigBank from '../structurizr/fixtures/big-bank-plc.dsl?raw'

const box = (x: number, y: number, width = 150, height = 90): Box => ({ x, y, width, height })
const edge = (fromId: string, toId: string): RouteEdge => ({ fromId, toId })
const distance = (p: Pt, q: Pt) => Math.hypot(p.x - q.x, p.y - q.y)

function route(shapes: Record<string, Box>, edges: RouteEdge[], preference: ShapePreference = 'auto', titles: Rect[] = []) {
  const boxes = new Map(Object.entries(shapes))
  const routes = routeConnections(edges, boxes, titles, preference)
  const lines = routes.map((r, i) => connectionGeometry(boxes.get(edges[i].fromId)!, boxes.get(edges[i].toId)!, r).polyline)
  return { routes, lines }
}
const crossings = (lines: Pt[][]) => lines.reduce((n, a, i) => n + lines.slice(i + 1).reduce((m, b) => m + crossingPoints(a, b).length, 0), 0)
const hits = (line: Pt[], b: Box) => {
  const inner: Rect = { id: '', x: b.x + 2, y: b.y + 2, width: b.width - 4, height: b.height - 4 }
  return line.some((p, i) => i > 0 && segmentIntersectsRect(line[i - 1], p, inner))
}
/** Largest distance between a drawn line and the straight one joining its ends. */
const bow = (line: Pt[]) => {
  const [a, b] = [line[0], line[line.length - 1]]
  return Math.max(...line.map((p) => Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / (distance(a, b) || 1)))
}

describe('routeConnections — a line is straight unless something is in the way', () => {
  it('draws a clear connection as a plain straight line with free ends, whatever its angle', () => {
    for (const [x, y] of [[400, 0], [400, 60], [300, 300], [0, 300], [-420, 210]]) {
      const { routes, lines } = route({ a: box(0, 0), b: box(x, y) }, [edge('a', 'b')])
      expect(routes[0], `${x},${y}`).toMatchObject({ shape: 'straight', waypoints: [], lockedToAnchors: false })
      expect(bow(lines[0]), `${x},${y}`).toBeLessThan(0.5)
    }
  })

  it('goes round a shape in the way, with a smooth curve', () => {
    const shapes = { a: box(0, 0), wall: box(300, -40, 150, 170), b: box(600, 0) }
    const { routes, lines } = route(shapes, [edge('a', 'b')])
    expect(routes[0].waypoints.length).toBeGreaterThan(0)
    expect(routes[0].shape).toBe('curved')
    expect(hits(lines[0], shapes.wall)).toBe(false)
  })

  it('goes round a group title rather than over it when there is room', () => {
    const title: Rect = { id: 'title', x: 280, y: 20, width: 120, height: 50 }
    const { lines } = route({ a: box(0, 0), b: box(600, 0) }, [edge('a', 'b')], 'auto', [title])
    expect(hits(lines[0], title)).toBe(false)
  })
})

describe('routeConnections — how a line meets shapes', () => {
  it('goes straight over a group title when the way round is much longer', () => {
    const wide: Rect = { id: 'title', x: -160, y: 190, width: 470, height: 60 }
    const { routes, lines } = route({ a: box(0, 0), b: box(0, 350) }, [edge('a', 'b')], 'auto', [wide])
    expect(routes[0].waypoints).toEqual([])
    expect(hits(lines[0], wide)).toBe(true)
  })

  it('finds a way that takes more than two bends', () => {
    // Shapes 20px apart: no route with one or two bends at their corners is clear.
    const at = (col: number, row: number) => box(col * 200, row * 200, 180, 180)
    const shapes = { from: at(2, 3), to: at(1, 0), w0: at(0, 2), w1: at(0, 0), w2: at(1, 1), w3: at(2, 0), w4: at(2, 1) }
    const { lines } = route(shapes, [edge('from', 'to')])
    for (const wall of ['w0', 'w1', 'w2', 'w3', 'w4'] as const) expect(hits(lines[0], shapes[wall]), wall).toBe(false)
  })

  it('keeps clear of a shape it could pass at a hair’s breadth', () => {
    // The plain line runs 3px above the wall.
    const shapes = { a: box(0, 0), b: box(600, 0), wall: box(300, 48, 150, 200) }
    const [line] = route(shapes, [edge('a', 'b')]).lines
    expect(hits(line, { x: 292, y: 40, width: 166, height: 216 })).toBe(false)
  })

  it('does not leave a shape sliding along its border', () => {
    const shapes = { a: box(380, 570, 120, 80), b: box(190, 190, 160, 90), c: box(380, 380, 150, 130) }
    const [line] = route(shapes, [edge('a', 'b')]).lines
    // Sine of the angle between the line and the side it leaves from, or arrives at.
    const angle = (p: Pt, q: Pt, b: Box) => {
      const onSide = Math.min(Math.abs(p.x - b.x), Math.abs(p.x - b.x - b.width)) < Math.min(Math.abs(p.y - b.y), Math.abs(p.y - b.y - b.height))
      return Math.abs(onSide ? q.x - p.x : q.y - p.y) / distance(p, q)
    }
    expect(angle(line[0], line[1], shapes.a)).toBeGreaterThanOrEqual(0.4)
    expect(angle(line[line.length - 1], line[line.length - 2], shapes.b)).toBeGreaterThanOrEqual(0.4)
  })

  it('never runs a line through one of its own two shapes', () => {
    const shapes: Record<string, Box> = { n0: box(660, 0, 160, 100), n1: box(220, 0, 130, 130), n2: box(220, 660, 140, 60), n3: box(0, 220, 120, 90), n4: box(660, 220, 130, 80), n5: box(440, 220, 150, 70) }
    const edges = [edge('n2', 'n3'), edge('n3', 'n4'), edge('n2', 'n4')]
    route(shapes, edges).lines.forEach((l, i) => expect(crossesOwnShape(l, shapes[edges[i].fromId], shapes[edges[i].toId]), `${i}`).toBe(false))
  })
})

describe('routeConnections — the diagram’s own line shape is kept', () => {
  const shapes = { a: box(0, 0), wall: box(300, -40, 150, 170), b: box(600, 0), c: box(300, 400) }
  const edges = [edge('a', 'b'), edge('a', 'c')]
  for (const shape of ['curved', 'straight'] as const) {
    it(`${shape}: every line, detours included`, () => {
      const { routes, lines } = route(shapes, edges, shape)
      expect(routes.map((r) => r.shape)).toEqual([shape, shape])
      expect(hits(lines[0], shapes.wall)).toBe(false)
    })
  }
})

describe('routeConnections — connections are routed together', () => {
  it('connections of one hub do not cross on the way out', () => {
    // Four targets close together under a wide hub: their ends must share its bottom
    // side, in the targets' own order, whatever order the connections come in.
    const shapes = { hub: box(0, 0, 200, 90), t0: box(-260, 300), t1: box(-60, 300), t2: box(140, 300), t3: box(340, 300) }
    for (const order of [[0, 1, 2, 3], [3, 2, 1, 0], [2, 0, 3, 1]]) {
      const { lines } = route(shapes, order.map((i) => (i % 2 ? edge('hub', `t${i}`) : edge(`t${i}`, 'hub'))))
      expect(crossings(lines), order.join()).toBe(0)
    }
  })

  it('sends one of two crossing connections round the other when there is room', () => {
    const shapes = { a: box(0, 0, 130, 90), b: box(400, 200, 140, 100), c: box(400, 0, 160, 60), d: box(200, 200, 130, 120), e: box(0, 200, 160, 80) }
    const plain = [['a', 'b'], ['c', 'd']].map(([p, q]) => connectionGeometry(shapes[p as 'a'], shapes[q as 'a'], { shape: 'straight' }).polyline)
    expect(crossings(plain), 'control: the plain lines cross').toBe(1)
    // The first choice of routes keeps the crossing: only a fresh start finds this one.
    expect(crossings(route(shapes, [edge('a', 'b'), edge('c', 'd')]).lines)).toBe(0)
  })

  it('reconsiders a connection when one it meets has moved', () => {
    // 1 crossing when each connection answers only the first routes of the others.
    const shapes = { a: box(0, 540, 120, 130), b: box(540, 540, 120, 90), c: box(540, 180, 150, 110), d: box(180, 360, 130, 60) }
    expect(crossings(route(shapes, [edge('a', 'c'), edge('d', 'b'), edge('c', 'a'), edge('a', 'b')]).lines)).toBe(0)
  })

  it('looks again for a way round when a detour gets in the way of another connection', () => {
    // 4 crossings when connections get only one chance to bend.
    const shapes = {
      n0: box(520, 260, 160, 80), n1: box(260, 520, 140, 70), n2: box(260, 260, 140, 70), n3: box(0, 780, 150, 100),
      n4: box(780, 0, 130, 120), n5: box(520, 0, 120, 110), n6: box(0, 520, 150, 60),
    }
    const { lines } = route(shapes, [edge('n4', 'n1'), edge('n0', 'n5'), edge('n0', 'n3'), edge('n4', 'n2'), edge('n4', 'n6'), edge('n2', 'n4')])
    expect(crossings(lines)).toBeLessThanOrEqual(3)
  })

  it('spreads the ends of a hub along its border', () => {
    // The targets' plain rays reach the hub's right side within ~3px of each other.
    const shapes = { hub: box(0, 100, 100, 160), b: box(1200, 110, 100, 60), c: box(1200, 190, 100, 60), d: box(1200, 270, 100, 60) }
    const { lines } = route(shapes, [edge('hub', 'b'), edge('hub', 'c'), edge('hub', 'd')])
    const starts = lines.map((l) => l[0])
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) expect(distance(starts[i], starts[j])).toBeGreaterThanOrEqual(15)
    expect(crossings(lines)).toBe(0)
  })

  it('never draws two connections as one line', () => {
    // Three shapes in a row: a→c would run along a→b and b→c.
    const { lines } = route({ a: box(0, 0), b: box(300, 0), c: box(600, 0) }, [edge('a', 'b'), edge('b', 'c'), edge('a', 'c')])
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) expect(mergedLength(lines[i], lines[j])).toBeLessThan(METRIC_CONST.MERGED_LEN)
  })
})

describe('routeConnections — a reciprocal pair', () => {
  const pair = [edge('a', 'b'), edge('b', 'a')]
  const likeEnds = (lines: Pt[][]) => Math.min(distance(lines[0][0], lines[1][lines[1].length - 1]), distance(lines[0][lines[0].length - 1], lines[1][0]))

  // Shapes on which the per-side port rules this router replaces needed a special case.
  for (const [label, a, b] of [
    ['on a diagonal', box(0, 0, 135, 79), box(158, 388, 44, 157)],
    ['up-right, through a corner', box(0, 0, 176, 204), box(450, -447, 172, 44)],
    ['up, narrow', box(0, 0, 44, 155), box(84, -430, 79, 159)],
    ['up-left', box(0, 0, 79, 79), box(-413, -392, 151, 189)],
  ] as const) {
    it(`is two lines, apart at both shapes — ${label}`, () => {
      const { lines } = route({ a, b }, pair)
      expect(likeEnds(lines)).toBeGreaterThanOrEqual(8)
      expect(crossings(lines)).toBe(0)
    })
  }

  it('seeded sweep of random pairs: none touching, none crossed, none through its own shape', () => {
    let seed = 12345
    const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
    const size = () => 40 + Math.round(random() * 200)
    const count = { pairs: 0, near: 0, crossed: 0, own: 0, bowed: 0 }
    for (let k = 0; k < 2000; k++) {
      const a = box(0, 0, size(), size())
      const b = box(Math.round((random() - 0.5) * 900), Math.round((random() - 0.5) * 900), size(), size())
      if (a.x < b.x + b.width + 40 && a.x + a.width + 40 > b.x && a.y < b.y + b.height + 40 && a.y + a.height + 40 > b.y) continue
      count.pairs++
      const { lines } = route({ a, b }, pair)
      if (likeEnds(lines) < 8) count.near++
      if (crossings(lines) > 0) count.crossed++
      if (crossesOwnShape(lines[0], a, b) || crossesOwnShape(lines[1], b, a)) count.own++
      if (lines.some((l) => bow(l) > 1)) count.bowed++
    }
    expect(count).toEqual({ pairs: 1677, near: 0, crossed: 0, own: 0, bowed: 0 })
  })
})

describe('thinned — the outline two connections are compared on', () => {
  it('drops what a straight piece passes by, and keeps the tip of a hairpin', () => {
    expect(thinned([{ x: 0, y: 0 }, { x: 50, y: 0.1 }, { x: 100, y: 0 }], 0.3)).toEqual([{ x: 0, y: 0 }, { x: 100, y: 0 }])
    // The tip lies on the line through both ends, 90px past the second one.
    expect(thinned([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 10, y: 0 }], 0.3)).toHaveLength(3)
    expect(thinned([{ x: 0, y: 0 }, { x: -50, y: 0 }, { x: 100, y: 0 }], 0.3)).toHaveLength(3)
    expect(thinned([{ x: 0, y: 0 }, { x: 60, y: 0 }, { x: 0, y: 0 }], 0.3)).toHaveLength(3)
  })
})

describe('routeConnections — always an answer, always the same', () => {
  it('routes two shapes on top of one another', () => {
    for (const b of [box(20, 10), box(0, 0), box(30, 20, 40, 30)]) {
      expect(route({ a: box(0, 0), b }, [edge('a', 'b')]).routes).toHaveLength(1)
    }
  })

  it('does not depend on the order the shapes come in, nor on a previous run', () => {
    // Dense enough that where the search starts decides where it ends.
    const shapes = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`n${i}`, box((i % 5) * 230, Math.floor(i / 5) * 170)]))
    const edges = Array.from({ length: 29 }, (_, i) => edge(`n${(i * 7) % 20}`, `n${(i * 11 + 3) % 20}`)).filter((e) => e.fromId !== e.toId)
    const first = route(shapes, edges).routes
    for (let run = 0; run < 3; run++) expect(route(shapes, edges).routes).toEqual(first)
    expect(route(Object.fromEntries(Object.entries(shapes).reverse()), edges).routes).toEqual(first)
  })
})

describe('routeConnections — whatever order the shapes come in', () => {
  it('picks the same one of two equal ways round', () => {
    const shapes = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`n${i}`, box((i % 5) * 220, Math.floor(i / 5) * 160, 160, 100)]))
    const walls = Object.entries(shapes).filter(([id]) => id !== 'n10' && id !== 'n3').map(([id, b]) => ({ id, ...b }))
    const fallback = (order: Rect[]) => repairRoute(shapes.n10, shapes.n3, { shape: 'straight' }, order)
    expect(fallback(walls), 'control: the two ways are tied, so the order decides').not.toEqual(fallback([...walls].reverse()))
    const there = route(shapes, [edge('n10', 'n3')]).routes
    expect(route(Object.fromEntries(Object.entries(shapes).reverse()), [edge('n10', 'n3')]).routes).toEqual(there)
  })
})

describe('Auto-layout over the reported kind of diagram', () => {
  const load = (dsl: string): { diagrams: Diagram[]; ctx: LayoutContext } => {
    let n = 0
    const m = mapWorkspace(parseWorkspace(dsl), { idFactory: () => `id${++n}` })
    return { diagrams: m.diagrams, ctx: { objects: m.objects, connections: m.connections, groups: m.groups } }
  }
  /** Lines drawn bowed although the straight one between the two shapes is clear of
   * every shape and group title, and crosses and covers no more connections than the
   * bowed one. */
  const needless = (d: Diagram, ctx: LayoutContext, sol: Awaited<ReturnType<typeof bestLayout>>) => {
    const titles = groupTextBands(boundaryBoxes(d, ctx.groups, (id) => sol.layouts[id]))
    const boxes = d.objectIds.flatMap((id) => (sol.layouts[id] ? [[id, { ...sol.layouts[id].position, ...sol.layouts[id].size }] as const] : []))
    const at = new Map<string, Box>(boxes)
    return sol.edgeGeoms.filter((e) => {
      if (bow(e.points) <= 6) return false
      const [a, b] = [at.get(e.fromId)!, at.get(e.toId)!]
      const direct = [edgePoint(a, center(b)), edgePoint(b, center(a))]
      const clear = boxes.every(([id, r]) => id === e.fromId || id === e.toId || !segmentIntersectsRect(direct[0], direct[1], { id, x: r.x - 6, y: r.y - 6, width: r.width + 12, height: r.height + 12 }))
      const conflicts = (line: Pt[]) => sol.edgeGeoms.reduce((n, f) => (f === e ? n : n + crossingPoints(line, f.points).length + (mergedLength(line, f.points) >= METRIC_CONST.MERGED_LEN ? 1 : 0)), 0)
      return clear && !titles.some((t) => segmentIntersectsRect(direct[0], direct[1], t)) && conflicts(direct) <= conflicts(e.points)
    })
  }

  for (const [name, dsl] of [['pret', pret], ['big-bank-plc', bigBank]] as const) {
    it(`${name}: straight lines by default, none through its own shape, few needless curves`, async () => {
      const { diagrams, ctx } = load(dsl)
      let edges = 0
      const curvedForNothing: string[] = []
      const patches: Route[] = []
      for (const d of diagrams) {
        const sol = await bestLayout(d, ctx)
        edges += sol.edgeGeoms.length
        curvedForNothing.push(...needless(d, ctx, sol).map((e) => `${d.name}: ${e.id}`))
        patches.push(...(Object.values(sol.connPatches) as Route[]))
        expect(sol.metrics.selfOverlaps, d.name).toBe(0)
        expect(sol.metrics.mergedEdges, d.name).toBe(0)
      }
      // Before: every patch said `curved`, and over a third of the lines were bowed
      // although the straight one was clear (134 of 370, 2026-12-24).
      expect(patches.filter((p) => p.shape === 'curved' && !p.waypoints?.length)).toEqual([])
      expect(edges).toBeGreaterThan(30)
      expect(curvedForNothing).toEqual([])
    }, 60_000)
  }

  it('keeps `curved` on a diagram set to it, on import and on the button alike', async () => {
    const { diagrams, ctx } = load(bigBank)
    const d: Diagram = { ...diagrams[0], defaultConnectionShape: 'curved' }
    const res = await applyAutoLayout([d], ctx)
    const shapes = Object.values(res.diagrams[0].lowerRouting!).map((route) => route.shape)
    expect(shapes.length).toBeGreaterThan(0)
    expect(new Set(shapes)).toEqual(new Set(['curved']))
    const button = await optimizeDiagram(d, ctx)
    expect(Object.keys(button.connPatches).length).toBeGreaterThan(0)
    expect(new Set(Object.values(button.connPatches).map((p) => p.shape))).toEqual(new Set(['curved']))
  })

  it('measureDiagram re-derives, from the saved positions, the lines the layout chose', async () => {
    const { diagrams, ctx } = load(bigBank)
    const d = diagrams.find((x) => x.groupIds.length === 0) ?? diagrams[0]
    const sol = await bestLayout(d, ctx)
    const measured = measureDiagram({ ...d, layouts: sol.layouts }, ctx)
    expect(measured.edges.map((e) => e.points)).toEqual(sol.edgeGeoms.map((e) => e.points))
  })
})
