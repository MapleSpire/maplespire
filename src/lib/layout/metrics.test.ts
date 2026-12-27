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

import { describe, it, expect } from 'vitest'
import {
  rectsOverlap,
  rectGap,
  segmentsCross,
  segmentIntersectsRect,
  computeMetrics,
  crossesOwnShape,
  crossingPoints,
  fitZoom,
  mergedLength,
  type Rect,
  type EdgeGeom,
} from './metrics'

const r = (id: string, x: number, y: number, w = 100, h = 60): Rect => ({ id, x, y, width: w, height: h })

describe('geometry primitives', () => {
  it('detects overlapping vs separated rects', () => {
    expect(rectsOverlap(r('a', 0, 0), r('b', 50, 0))).toBe(true)
    expect(rectsOverlap(r('a', 0, 0), r('b', 200, 0))).toBe(false)
  })

  it('honours the gap margin', () => {
    // 10px apart horizontally → overlaps when a 20px gap is required.
    expect(rectsOverlap(r('a', 0, 0), r('b', 110, 0), 0)).toBe(false)
    expect(rectsOverlap(r('a', 0, 0), r('b', 110, 0), 20)).toBe(true)
  })

  it('computes a positive gap for separated rects and negative for overlap', () => {
    expect(rectGap(r('a', 0, 0), r('b', 130, 0))).toBe(30)
    expect(rectGap(r('a', 0, 0), r('b', 50, 0))).toBeLessThan(0)
  })

  it('detects proper segment crossings but not shared endpoints', () => {
    expect(segmentsCross({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 10, y: 0 })).toBe(true)
    expect(segmentsCross({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 5 }, { x: 10, y: 5 })).toBe(false)
    // Shared endpoint must NOT count as a crossing.
    expect(segmentsCross({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 0 }, { x: 10, y: -10 })).toBe(false)
  })

  it('detects a segment passing through a rect', () => {
    const box = r('n', 40, 40, 40, 40) // 40..80 x, 40..80 y
    expect(segmentIntersectsRect({ x: 0, y: 60 }, { x: 200, y: 60 }, box)).toBe(true)
    expect(segmentIntersectsRect({ x: 0, y: 200 }, { x: 200, y: 200 }, box)).toBe(false)
    // Just reaching each side counts; stopping one pixel short does not.
    for (const [from, reach, short] of [
      [{ x: 0, y: 60 }, { x: 40, y: 60 }, { x: 39, y: 60 }],
      [{ x: 200, y: 60 }, { x: 80, y: 60 }, { x: 81, y: 60 }],
      [{ x: 60, y: 0 }, { x: 60, y: 40 }, { x: 60, y: 39 }],
      [{ x: 60, y: 200 }, { x: 60, y: 80 }, { x: 60, y: 81 }],
    ]) {
      expect(segmentIntersectsRect(from, reach, box)).toBe(true)
      expect(segmentIntersectsRect(from, short, box)).toBe(false)
    }
    // Beside a corner: the two bounding boxes overlap, the shapes do not.
    expect(segmentIntersectsRect({ x: 20, y: 50 }, { x: 50, y: 20 }, box)).toBe(false)
  })
})

describe('computeMetrics', () => {
  it('counts node overlaps and reports min gap', () => {
    const rects = [r('a', 0, 0), r('b', 50, 0), r('c', 400, 0)]
    const m = computeMetrics(rects, [])
    expect(m.nodeOverlaps).toBe(1) // a & b overlap
    expect(m.minGap).toBeLessThan(0)
  })

  it('counts edge crossings between independent edges', () => {
    const rects = [r('a', 0, 0), r('b', 200, 0), r('c', 0, 200), r('d', 200, 200)]
    // a→d and c→b cross in the middle; they share no node.
    const edges: EdgeGeom[] = [
      { id: 'e1', fromId: 'a', toId: 'd', points: [{ x: 50, y: 30 }, { x: 250, y: 230 }] },
      { id: 'e2', fromId: 'c', toId: 'b', points: [{ x: 50, y: 230 }, { x: 250, y: 30 }] },
    ]
    expect(computeMetrics(rects, edges).edgeCrossings).toBe(1)
  })

  // Left out of the score until 2026-12-24, so no layout ever avoided them.
  it('counts edges of one node that cross further along, not where they meet', () => {
    const rects = [r('hub', 0, 0), r('b', 300, 200), r('c', 0, 200)]
    const toB = [{ x: 20, y: 60 }, { x: 350, y: 200 }]
    const toC = [{ x: 80, y: 60 }, { x: 50, y: 200 }]
    const pair = (a: Array<{ x: number; y: number }>, b: Array<{ x: number; y: number }>): EdgeGeom[] => [
      { id: 'e1', fromId: 'hub', toId: 'b', points: a },
      { id: 'e2', fromId: 'hub', toId: 'c', points: b },
    ]
    expect(computeMetrics(rects, pair(toB, toC)).edgeCrossings).toBe(1)
    expect(computeMetrics(rects, pair([toC[0], toB[1]], [toB[0], toC[1]])).edgeCrossings).toBe(0)
    expect(computeMetrics(rects, pair([toC[0], toB[1]], toC)).edgeCrossings, 'one common attachment point').toBe(0)
  })

  it('counts every point where two edges cross, once each', () => {
    const wave = [{ x: 0, y: 0 }, { x: 100, y: 100 }, { x: 200, y: 0 }, { x: 300, y: 100 }]
    expect(crossingPoints(wave, [{ x: -10, y: 50 }, { x: 310, y: 50 }])).toHaveLength(3)
    // Through a joint of the polyline: found on both segments, still one crossing.
    expect(crossingPoints(wave, [{ x: 100, y: 0 }, { x: 100, y: 200 }])).toHaveLength(1)
    expect(crossingPoints(wave, [{ x: 100, y: NaN }, { x: 100, y: 200 }])).toEqual([])
  })

  it('measures how long two edges run as one line', () => {
    const line = [{ x: 0, y: 0 }, { x: 200, y: 0 }]
    expect(mergedLength(line, [{ x: 50, y: 0 }, { x: 150, y: 0 }], 5)).toBeCloseTo(110, 6) // 100 + a 5px round end each side
    expect(mergedLength(line, [{ x: 0, y: 5.1 }, { x: 200, y: 5.1 }], 5)).toBe(0)
    // At a right angle: the 10px band around the other line, whichever way it runs.
    expect(mergedLength(line, [{ x: 100, y: -50 }, { x: 100, y: 50 }], 5)).toBeCloseTo(10, 6)
    // A joint in the other line is not counted twice.
    expect(mergedLength(line, [{ x: 0, y: 1 }, { x: 100, y: 1 }, { x: 200, y: 1 }], 5)).toBeCloseTo(200, 6)
  })

  it('scores a merged pair and an edge under its own shape', () => {
    const rects = [r('a', 0, 0), r('b', 400, 0), r('c', 800, 0)]
    const e = (id: string, fromId: string, toId: string, points: EdgeGeom['points']): EdgeGeom => ({ id, fromId, toId, points })
    const apart = [e('1', 'a', 'b', [{ x: 100, y: 20 }, { x: 400, y: 20 }]), e('2', 'a', 'b', [{ x: 100, y: 40 }, { x: 400, y: 40 }])]
    const merged = [apart[0], e('2', 'a', 'b', [{ x: 100, y: 22 }, { x: 400, y: 22 }])]
    expect(computeMetrics(rects, apart).mergedEdges).toBe(0)
    expect(computeMetrics(rects, merged).mergedEdges).toBe(1)
    expect(computeMetrics(rects, merged).score).toBeGreaterThan(computeMetrics(rects, apart).score)
    // Leaves a by its LEFT side to reach b on its right.
    const under = [{ x: 0, y: 30 }, { x: 400, y: 30 }]
    expect(crossesOwnShape(under, rects[0], rects[1])).toBe(true)
    expect(computeMetrics(rects, [e('1', 'a', 'b', under)]).selfOverlaps).toBe(1)
    expect(computeMetrics(rects, apart).selfOverlaps).toBe(0)
  })

  it('knows the zoom the canvas opens a diagram at', () => {
    // What the app displayed for these three sizes (1500x950 window, both panels open).
    expect(fitZoom(930, 600)).toBeCloseTo(0.73, 2)
    expect(fitZoom(784, 1071)).toBeCloseTo(0.75, 2)
    expect(fitZoom(2203, 1228)).toBeCloseTo(0.34, 2)
    expect(fitZoom(100, 60)).toBe(1)
  })

  // The score ignored size: spreading 12 shapes until no text was drawn won a crossing.
  it('does not buy one crossing with a diagram too large to read', () => {
    const corners = (w: number, h: number) => [r('a', 0, 0), r('b', w - 100, 0), r('c', 0, h - 60), r('d', w - 100, h - 60)]
    const cross = (w: number, h: number): EdgeGeom[] => [
      { id: 'e1', fromId: 'a', toId: 'd', points: [{ x: 100, y: 60 }, { x: w - 100, y: h - 60 }] },
      { id: 'e2', fromId: 'c', toId: 'b', points: [{ x: 100, y: h - 60 }, { x: w - 100, y: 60 }] },
    ]
    const flat = (w: number, h: number): EdgeGeom[] => [
      { id: 'e1', fromId: 'a', toId: 'b', points: [{ x: 100, y: 30 }, { x: w - 100, y: 30 }] },
      { id: 'e2', fromId: 'c', toId: 'd', points: [{ x: 100, y: h - 30 }, { x: w - 100, y: h - 30 }] },
    ]
    const compact = computeMetrics(corners(822, 728), cross(822, 728))
    const sprawling = computeMetrics(corners(2203, 1228), flat(2203, 1228))
    expect([compact.edgeCrossings, sprawling.edgeCrossings]).toEqual([1, 0])
    expect(sprawling.score).toBeGreaterThan(compact.score)
    // Readable either way: the size changes nothing, the crossing decides.
    expect(computeMetrics(corners(1200, 728), flat(1200, 728)).score).toBeLessThan(compact.score)
  })

  it('counts an edge cutting through an unrelated node', () => {
    const rects = [r('a', 0, 0), r('mid', 130, 0), r('b', 300, 0)]
    const edges: EdgeGeom[] = [
      { id: 'e', fromId: 'a', toId: 'b', points: [{ x: 50, y: 30 }, { x: 350, y: 30 }] },
    ]
    expect(computeMetrics(rects, edges).edgeNodeOverlaps).toBe(1) // passes through 'mid'
  })
})
