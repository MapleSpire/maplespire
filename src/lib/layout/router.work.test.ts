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

// The router's work on a dense diagram, counted rather than timed: a clock would
// make this pass or fail with the load of the machine. An import lays out a whole
// workspace under one deadline (IMPORT_PIPELINE_TIMEOUT_MS), 7 placements per diagram.

import { beforeEach, describe, expect, it, vi } from 'vitest'

const work = vi.hoisted(() => ({ segments: 0, shapes: 0 }))
vi.mock('./metrics', async (original) => {
  const real = await original<typeof import('./metrics')>()
  return {
    ...real,
    crossingPoints: (a: Parameters<typeof real.crossingPoints>[0], b: Parameters<typeof real.crossingPoints>[1]) => {
      work.segments += (a.length - 1) * (b.length - 1)
      return real.crossingPoints(a, b)
    },
    segmentIntersectsRect: (...args: Parameters<typeof real.segmentIntersectsRect>) => {
      work.shapes++
      return real.segmentIntersectsRect(...args)
    },
  }
})

import { connectionGeometry, type Box } from './geometry'
import { crossingPoints, segmentIntersectsRect } from './metrics'
import { routeConnections } from './router'

const diagram = (shapes: number, connections: number) => {
  let seed = 11
  const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
  const across = Math.ceil(Math.sqrt(shapes))
  const boxes = new Map<string, Box>(Array.from({ length: shapes }, (_, i) => [`n${i}`, { x: (i % across) * 260, y: Math.floor(i / across) * 200, width: 160, height: 100 }]))
  const pairs = new Set<string>()
  while (pairs.size < connections) {
    const [a, b] = [Math.floor(random() * shapes), Math.floor(random() * shapes)]
    if (a !== b) pairs.add(`n${a} n${b}`)
  }
  return { boxes, edges: [...pairs].map((p) => ({ fromId: p.split(' ')[0], toId: p.split(' ')[1] })) }
}

describe('routeConnections — bounded work on dense diagrams', () => {
  beforeEach(() => { work.segments = work.shapes = 0 })

  for (const [shapes, connections] of [[20, 60], [20, 80], [40, 80], [60, 200]]) {
    it(`${connections} connections between ${shapes} shapes`, () => {
      const { boxes, edges } = diagram(shapes, connections)
      expect(routeConnections(edges, boxes, [], 'auto')).toHaveLength(connections)
      expect(work.segments, 'control: the count is wired in').toBeGreaterThan(100_000)
      // 17 to 24 million as of 2026-12-24; 120 to 300 when the effort depended on the
      // number of connections alone, and one such diagram then took 30 s to lay out.
      expect(work.segments).toBeLessThan(27_000_000)
    }, 60_000)
  }

  it('looks only at the shapes near a line: 200 connections between 200 shapes', () => {
    const { boxes, edges } = diagram(200, 200)
    expect(routeConnections(edges, boxes, [], 'auto')).toHaveLength(200)
    expect(work.shapes, 'control: the count is wired in').toBeGreaterThan(100_000)
    // 28 million as of 2026-12-24; 130 when repairRoute tries every shape of the diagram.
    expect(work.shapes).toBeLessThan(40_000_000)
  }, 60_000)

  const drawn = (shapes: number, connections: number) => {
    const { boxes, edges } = diagram(shapes, connections)
    const lines = routeConnections(edges, boxes, [], 'auto').map((r, i) => connectionGeometry(boxes.get(edges[i].fromId)!, boxes.get(edges[i].toId)!, r).polyline)
    return { boxes, edges, lines }
  }

  it('still takes every connection round the shapes in its way once the budget is spent', () => {
    const { boxes, edges, lines } = drawn(60, 200)
    const through = lines.filter((line, i) => [...boxes].some(([id, b]) => id !== edges[i].fromId && id !== edges[i].toId &&
      line.some((p, k) => k > 0 && segmentIntersectsRect(line[k - 1], p, { id, x: b.x + 2, y: b.y + 2, width: b.width - 4, height: b.height - 4 }))))
    expect(through).toEqual([])
  }, 60_000)

  it('spends it on the connections that cost the drawing most', () => {
    // 557 crossings as of 2026-12-24; 615 when the least costly go first, 619 when a
    // connection may be left with a single candidate.
    const { lines } = drawn(20, 80)
    expect(lines.reduce((n, a, i) => n + lines.slice(i + 1).reduce((m, b) => m + crossingPoints(a, b).length, 0), 0)).toBeLessThan(590)
  }, 60_000)
})
