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

// Regressions written by the QA review lens (2026-10-22): each test kills a
// mutant that survived the rest of the layout suite.

import { describe, it, expect } from 'vitest'
import { buildLayoutGraph, deriveGroupBoxes, nestGroups } from './graph'
import { layoutDiagram, bestLayout } from './index'
import { layoutDiagramElk } from './elk/elkLayout'
import { STRATEGIES } from './elk/elkConfig'
import type { Box } from './geometry'
import { computeMetrics, type Rect } from './metrics'
import { sizeGroupBoxes } from '../structurizr/json/mapWorkspace'
import { parseWorkspace } from '../structurizr/parser'
import { mapWorkspace } from '../structurizr/mapper'
import type { C4Object, Connection, Diagram, Group } from '../../types'
import pret from '../structurizr/fixtures/pret.dsl?raw'

const object = (id: string, type = 'app'): C4Object =>
  ({ id, type, name: id, position: { x: 0, y: 0 }, size: { width: 150, height: 90 }, tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {} }) as unknown as C4Object
const link = (id: string, fromId: string, toId: string): Connection => ({ id, fromId, toId, type: 'solid', label: 'uses' })
const view = (objectIds: string[], connectionIds: string[], groupIds: string[]) =>
  ({ id: 'v', name: 'v', type: 'container', objectIds, connectionIds, groupIds, layouts: {} }) as unknown as Diagram
const group = (id: string, objectIds: string[], extra: Partial<Group> = {}): Group =>
  ({ id, name: id, color: '#fff', objectIds, ...extra }) as Group
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
const boxOf = (layouts: Record<string, { position: { x: number; y: number }; size: { width: number; height: number } }>, id: string): Box => {
  const l = layouts[id]
  return { x: l.position.x, y: l.position.y, width: l.size.width, height: l.size.height }
}

describe('nestGroups — a three-level chain', () => {
  it('gives the innermost group its IMMEDIATE parent, not the outermost', () => {
    const d = view(['a', 'b', 'c'], [], ['o', 'm', 'i'])
    const n = nestGroups(d, [group('o', ['a', 'b', 'c']), group('m', ['a', 'b']), group('i', ['a'])], new Set(['a', 'b', 'c']))
    expect(n.compoundParent.get('m')).toBe('o')
    expect(n.compoundParent.get('i')).toBe('m')
  })
})

describe('deriveGroupBoxes — the same box the JSON importer sizes (sizeGroupBoxes fresh)', () => {
  const objectBoxes = new Map<string, Box>([
    ['a', { x: 0, y: 200, width: 100, height: 60 }],
    ['b', { x: 300, y: 320, width: 100, height: 60 }],
  ])
  const layouts = Object.fromEntries([...objectBoxes].map(([id, b]) => [id, { position: { x: b.x, y: b.y }, size: { width: b.width, height: b.height } }]))
  for (const [label, g] of [
    ['a standard group', group('g', ['a', 'b'])],
    ['a standard group titled wider than its content', group('g', ['a'], { name: 'A deliberately long group title that is far wider than its member' })],
    ['a parent wrapper', group('g', ['a', 'b'], { name: 'Internet Banking System', type: 'Software System', parentObjectId: 'sys' })],
  ] as const) {
    it(label, () => {
      const d = view(['a', 'b'], [], ['g'])
      const derived = deriveGroupBoxes(nestGroups(d, [g], new Set(['a', 'b'])), [g], objectBoxes).get('g')!
      expect(derived).toEqual(boxOf(sizeGroupBoxes([g], layouts, 'fresh'), 'g'))
    })
  }
})

describe('deriveGroupBoxes — nested inline-expansion wrappers', () => {
  it('draws a parent wrapper around the wrappers named in innerWrapperIds', () => {
    const objectBoxes = new Map<string, Box>([
      ['a', { x: 0, y: 200, width: 100, height: 60 }],
      ['b', { x: 0, y: 300, width: 100, height: 60 }],
    ])
    const inner = group('inner', ['a'], { parentObjectId: 'c', name: 'inner' })
    const outer = group('outer', ['a', 'b'], { parentObjectId: 's', name: 'outer', innerWrapperIds: ['inner'] })
    const groups = [outer, inner]
    const boxes = deriveGroupBoxes(nestGroups(view(['a', 'b'], [], ['outer', 'inner']), groups, new Set(['a', 'b'])), groups, objectBoxes)
    const o = boxes.get('outer')!
    const i = boxes.get('inner')!
    expect(o.y).toBeLessThan(i.y)
    expect(o.x).toBeLessThan(i.x)
  })

  // The QA lens's open hypothesis, settled: an inner wrapper with the SAME
  // members as its outer one, listed first, makes membership order the outer one
  // deeper — it must still be sized around the inner box.
  it('encloses an inner wrapper with the same members, whatever the list order', () => {
    const objectBoxes = new Map<string, Box>([
      ['a', { x: 0, y: 200, width: 100, height: 60 }],
      ['b', { x: 0, y: 300, width: 100, height: 60 }],
    ])
    const inner = group('inner', ['a', 'b'], { parentObjectId: 'c', name: 'inner' })
    const outer = group('outer', ['a', 'b'], { parentObjectId: 's', name: 'outer', innerWrapperIds: ['inner'] })
    const groups = [inner, outer]
    const boxes = deriveGroupBoxes(nestGroups(view(['a', 'b'], [], ['inner', 'outer']), groups, new Set(['a', 'b'])), groups, objectBoxes)
    expect(boxes.get('outer')!.y).toBeLessThan(boxes.get('inner')!.y)
  })
})

describe('buildLayoutGraph — an undrawn twin gets no lane', () => {
  it('keeps only the drawn connection when the second on the pair is not on this diagram', () => {
    const objects = new Map([object('a'), object('b')].map((o) => [o.id, o]))
    const d = view(['a', 'b'], ['c1'], [])
    const edges = buildLayoutGraph(d, objects, [], [link('c1', 'a', 'b'), link('c2', 'a', 'b')]).edges
    expect(edges.map((e) => e.id)).toEqual(['c1'])
  })
})

describe('custom engine — people first', () => {
  it('puts a notified person above the system that notifies it', () => {
    const objects = [object('p', 'actor'), object('s')]
    const connections = [link('e', 's', 'p')]
    const sol = layoutDiagram(view(['p', 's'], ['e'], []), { objects, connections, groups: [] }, 'tb')
    const p = boxOf(sol.layouts, 'p')
    const s = boxOf(sol.layouts, 's')
    expect(p.y + p.height).toBeLessThanOrEqual(s.y)
  })
})

describe('ELK DOWN candidates — a title wider than its group', () => {
  // The selection-level test passes whatever the DOWN candidates look like, because
  // the straddle score steers selection away from a bad one. Check the candidates.
  it('no DOWN strategy widens a group box over its neighbour', async () => {
    const long = 'A deliberately long group title that is far wider than its member'
    const objects = ['hub', 'm1', 'm2', 's1', 's2', 's3'].map((id) => object(id))
    const connections = ['m1', 'm2', 's1', 's2', 's3'].map((to, i) => link(`e${i}`, 'hub', to))
    const groups = [group('g1', ['m1'], { name: long, autoSize: false }), group('g2', ['m2'], { name: `${long}!`, autoSize: false })]
    const d = view(objects.map((o) => o.id), connections.map((c) => c.id), ['g1', 'g2'])
    for (const s of STRATEGIES.filter((x) => x.direction === 'DOWN')) {
      const sol = (await layoutDiagramElk(d, { objects, connections, groups }, s))!
      const g1 = boxOf(sol.layouts, 'g1')
      const g2 = boxOf(sol.layouts, 'g2')
      expect(overlaps(g1, g2), `${s.id}: g1 over g2`).toBe(false)
      for (const id of ['hub', 'm2', 's1', 's2', 's3']) expect(overlaps(boxOf(sol.layouts, id), g1), `${s.id}: ${id} in g1`).toBe(false)
    }
  })
})

describe('metrics — the crowding threshold sits between the engines’ spacings', () => {
  const r = (id: string, x: number, y: number): Rect => ({ id, x, y, width: 150, height: 90 })
  it('40px (boundary interiors, isolated grid) is not crowded; 20px is', () => {
    expect(computeMetrics([r('a', 0, 0), r('b', 190, 0)], []).localDensity).toBe(0)
    expect(computeMetrics([r('a', 0, 0), r('b', 170, 0)], []).localDensity).toBe(1)
  })
})

describe('portfolio — the wrapped strategies earn their place', () => {
  // Measured by the author: dropping every wrapped strategy took pret
  // AzureObservabilityFlow from 21 to 33.
  it('pret AzureObservabilityFlow stays near its wrapped score', async () => {
    let n = 0
    const m = mapWorkspace(parseWorkspace(pret), { idFactory: () => `id${++n}` })
    const d = m.diagrams.find((x) => x.name === 'AzureObservabilityFlow')!
    const sol = await bestLayout(d, { objects: m.objects, connections: m.connections, groups: m.groups })
    console.log('QAPROBE AzureObservabilityFlow', sol.source, sol.metrics.score)
    expect(sol.metrics.score).toBeLessThan(27)
    // Owner report 2026-12-24, curves forced for nothing: its two shapes were stacked, and
    // the line between them curved around the group's title. Side by side, it is straight.
    const [line] = sol.edgeGeoms
    const [first, last] = [line.points[0], line.points.at(-1)!]
    const bow = Math.max(...line.points.map((q) => Math.abs((last.x - first.x) * (q.y - first.y) - (last.y - first.y) * (q.x - first.x))
      / Math.hypot(last.x - first.x, last.y - first.y)))
    expect(bow).toBeLessThan(0.5)
  })
})

describe('portfolio — a diagram opens large enough to read', () => {
  // Read from the running app on 2026-12-24 (pret VuesDesFormulairesOracle, clicked before
  // its derived connection was there): the custom engine's 2203x1228 layout won for one
  // crossing less, and the canvas opened it at 34 % with no text drawn.
  it('keeps 12 shapes readable instead of saving one crossing', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `o${i}`)
    const objects = ids.map((id) => ({ ...object(id, id === 'o11' ? 'system' : 'component'), size: { width: 160, height: 100 } }))
    const pairs = [[0, 1], [0, 2], [0, 5], [0, 3], [0, 4], [0, 6], [0, 8], [3, 4], [4, 5], [4, 1], [6, 7], [2, 1]]
    const labels = ['énumère, planifie', 'génère', 'possède', 'soumet', 'possède', 'possède', 'est accusé', 'reliée a', 'possède', 'contient', 'contient des', 'contient']
    const connections = pairs.map(([a, b], i) => ({ ...link(`c${i}`, ids[a], ids[b]), label: labels[i] }))
    const groups = [group('g', ids.slice(0, 11), { name: 'Oracle Form', type: 'App', parentObjectId: 'form' })]
    // The store's own order: with the connections sorted, another candidate wins anyway.
    const stored = [9, 11, 10, 6, 1, 5, 8, 4, 2, 7, 3, 0].map((i) => connections[i])
    const sol = await bestLayout(view(ids, connections.map((c) => c.id), ['g']), { objects, connections: stored, groups })
    expect(sol.metrics.fitZoom, `${sol.source} ${sol.metrics.width}x${sol.metrics.height}`).toBeGreaterThanOrEqual(0.5)
    expect(sol.metrics.edgeCrossings).toBeLessThanOrEqual(1)
  })
})
