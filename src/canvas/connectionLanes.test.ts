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
import { LANE_GAP, connectionLanes, laneEnds, laneGap, type LaneConnection, type LaneEnd } from './connectionLanes'

const link = (id: string, fromId: string, toId: string, over: Partial<LaneConnection> = {}): LaneConnection => ({ id, fromId, toId, ...over })

/** Shape `a` on the left, `b` on the right, both 100 px tall and centred on y = 0. */
const right = (over: Partial<LaneEnd> = {}): LaneEnd => ({ edge: { x: 100, y: 0, face: 'right' }, cx: 0, cy: 0, width: 200, height: 100, ...over })
const left = (over: Partial<LaneEnd> = {}): LaneEnd => ({ edge: { x: 300, y: 0, face: 'left' }, cx: 400, cy: 0, width: 200, height: 100, ...over })

describe('connectionLanes', () => {
  it('leaves a connection that is alone on its line where it is', () => {
    expect(connectionLanes([link('1', 'a', 'b'), link('2', 'b', 'c')]).size).toBe(0)
  })

  it('separates two connections of the same direction, evenly around the shared line', () => {
    const lanes = connectionLanes([link('1', 'a', 'b'), link('2', 'a', 'b')])
    expect(lanes.get('1')).toEqual({ step: -0.5, count: 2 })
    expect(lanes.get('2')).toEqual({ step: 0.5, count: 2 })
  })

  it('draws a request and its reply on two different lines', () => {
    const lanes = connectionLanes([link('ask', 'a', 'b'), link('reply', 'b', 'a')])
    const ask = laneEnds(right(), left(), lanes.get('ask')!).from
    // The reply leaves `b` by its left face.
    const reply = laneEnds(left(), right(), lanes.get('reply')!).from
    expect(Math.abs(ask.y - reply.y)).toBe(LANE_GAP)
  })

  it('keeps the connections of one direction together', () => {
    const lanes = connectionLanes([link('1', 'a', 'b'), link('2', 'b', 'a'), link('3', 'a', 'b'), link('4', 'b', 'a')])
    // Heights at the left face of `b`, which `1` and `3` enter and `2` and `4` leave.
    const y = (id: string) => (id === '1' || id === '3' ? laneEnds(right(), left(), lanes.get(id)!).to : laneEnds(left(), right(), lanes.get(id)!).from).y
    const order = ['1', '2', '3', '4'].sort((p, q) => y(p) - y(q)).join('')
    expect(['1324', '1342', '3124', '3142', '2413', '2431', '4213', '4231']).toContain(order)
  })

  it('does not depend on the order the connections are listed in', () => {
    const all = [link('3', 'b', 'a'), link('1', 'a', 'b'), link('2', 'a', 'b')]
    const sorted = (lanes: ReturnType<typeof connectionLanes>) => [...lanes].sort(([a], [b]) => (a < b ? -1 : 1))
    expect(sorted(connectionLanes(all))).toEqual(sorted(connectionLanes([...all].reverse())))
  })

  it('leaves alone a connection with bend points, one on its own anchors, and a loop', () => {
    expect(connectionLanes([
      link('free', 'a', 'b'),
      link('bent', 'a', 'b', { waypoints: [{ x: 0, y: 0 }] }),
      link('locked', 'a', 'b', { lockedToAnchors: true, fromAnchor: 1, toAnchor: 7 }),
      link('loop1', 'a', 'a'),
      link('loop2', 'a', 'a'),
    ]).size).toBe(0)
  })

  it('separates connections locked to the same two anchors, whichever way they go', () => {
    const lanes = connectionLanes([
      link('1', 'a', 'b', { lockedToAnchors: true, fromAnchor: 4, toAnchor: 10 }),
      link('2', 'b', 'a', { lockedToAnchors: true, fromAnchor: 10, toAnchor: 4 }),
    ])
    expect([...lanes.keys()].sort()).toEqual(['1', '2'])
  })
})

describe('laneEnds', () => {
  it('keeps a straight line level: both ends move the same way', () => {
    for (const step of [-0.5, 0.5]) {
      const { from, to } = laneEnds(right(), left(), { step, count: 2 })
      expect(from.y).toBe(to.y)
      expect(from.y).toBe(step * LANE_GAP)
      expect(from.x).toBe(100)
    }
  })

  it('nests the lanes of a U-turn instead of crossing them', () => {
    // Out of the right face, back into the right face of a shape below.
    const below = right({ edge: { x: 100, y: 200, face: 'right' }, cy: 200 })
    const outer = { step: -0.5, count: 2 }
    const inner = { step: 0.5, count: 2 }
    const spread = (lane: typeof outer) => {
      const { from, to } = laneEnds(right(), below, lane)
      return to.y - from.y
    }
    expect(spread(outer)).toBeGreaterThan(200)
    expect(spread(inner)).toBeLessThan(200)
  })

  it('never puts a lane past the corner of the face', () => {
    const nearCorner = right({ edge: { x: 100, y: 48, face: 'right' } })
    const ys = [-1, 0, 1].map((step) => laneEnds(nearCorner, left(), { step, count: 3 }).from.y)
    for (const y of ys) expect(Math.abs(y)).toBeLessThan(50)
    expect(new Set(ys).size).toBe(3)
  })

  it('stays level when the lines have to slide along one of the faces', () => {
    // The line arrives near the top of a face that is lower than the other one.
    const lower = left({ cy: 30, height: 70 })
    for (const step of [-0.5, 0.5]) {
      const { from, to } = laneEnds(right(), lower, { step, count: 2 })
      expect(from.y).toBeCloseTo(to.y)
      expect(to.y).toBeGreaterThan(-5)
      // The same the other way round.
      const back = laneEnds(lower, right(), { step: -step, count: 2 })
      expect([back.from.y, back.to.y]).toEqual([to.y, from.y])
    }
  })

  it('tilts no more than the shared line, and never jumps, while a shape goes past level', () => {
    // A face lower than the other one: near level, the lines have to slide along it.
    for (const count of [2, 3]) {
      let last: number[] | null = null
      for (let shift = -140; shift <= 140; shift += 0.5) {
        const ys: number[] = []
        for (let i = 0; i < count; i++) {
          const lower = left({ cy: 20 + shift, height: 70, edge: { x: 400, y: shift * 0.7, face: 'left' } })
          const { from, to } = laneEnds(right({ edge: { x: 100, y: shift * 0.3, face: 'right' } }), lower, { step: i - (count - 1) / 2, count })
          if (Math.abs(shift) <= 2) expect(Math.abs(from.y - to.y), `${count} lanes, ${shift} px off level`).toBeLessThan(2)
          ys.push(from.y, to.y)
        }
        ys.forEach((y, k) => last && expect(Math.abs(y - last[k]), `${count} lanes at ${shift}`).toBeLessThan(1))
        last = ys
      }
    }
  })

  it('stays on both faces when these are too far apart for level lines', () => {
    const high = right({ cy: -50, height: 120 })
    const low = left({ cy: 50, height: 120 })
    for (const step of [-0.5, 0.5]) {
      const { from, to } = laneEnds(high, low, { step, count: 2 })
      expect(from.y).toBeLessThan(10 - 11)
      expect(to.y).toBeGreaterThan(-10 + 11)
    }
  })

  it('tightens the lanes when a short face has to hold many of them', () => {
    const gap = laneGap(6, right({ height: 60 }), left())
    expect(gap).toBeLessThan(LANE_GAP)
    expect(gap * 5).toBeLessThan(60)
  })
})
