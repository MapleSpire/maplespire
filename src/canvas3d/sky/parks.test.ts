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
import { planParks, type ParkInput } from './parks'

const input = (over: Partial<ParkInput> = {}): ParkInput => ({
  ground: { x: 0, y: 0, w: 1200, h: 900 },
  taken: [{ x: 400, y: 300, w: 250, h: 180 }],
  lines: [[{ x: 100, z: 700 }, { x: 1100, z: 700 }]],
  verge: 12, unit: 48, seed: 7, trees: 900,
  ...over,
})
const within = (t: { x: number; z: number }, r: { x: number; y: number; w: number; h: number }) =>
  t.x > r.x && t.x < r.x + r.w && t.z > r.y && t.z < r.y + r.h

describe('planParks', () => {
  it('plants nothing on a shape or on the route of a connection', () => {
    const plan = planParks(input())
    expect(plan.trees.length).toBeGreaterThan(10)
    for (const place of [...plan.trees, ...plan.benches]) {
      expect(within(place, { x: 400, y: 300, w: 250, h: 180 })).toBe(false)
      expect(place.x > 100 && place.x < 1100 && Math.abs(place.z - 700) < 12).toBe(false)
    }
    for (const lawn of plan.lawns) {
      const apart = lawn.x >= 650 || lawn.x + lawn.w <= 400 || lawn.y >= 480 || lawn.y + lawn.h <= 300
      expect(apart, JSON.stringify(lawn)).toBe(true)
    }
  })

  it('lets a lawn pass under a name, and hides it behind nothing', () => {
    // on a small view the names grow over most of the board: the parks used
    // to vanish with them
    const names = [{ x: 60, y: 60, w: 1000, h: 200 }]
    const plan = planParks(input({ names }))
    expect(plan.lawns).toEqual(planParks(input()).lawns)
    expect(plan.trees.length).toBeGreaterThan(5)
    for (const place of [...plan.trees, ...plan.benches]) {
      for (const k of [0, 45, 85]) { // the default view looks along this diagonal
        expect(within({ x: place.x - k, z: place.z - k }, names[0]), JSON.stringify(place)).toBe(false)
      }
    }
  })

  it('plants more or fewer trees on the same lawns', () => {
    const [sparse, normal, rich] = [0.45, 1, 1.8].map((density) => planParks(input({ density })))
    expect(sparse.trees.length).toBeLessThan(normal.trees.length)
    expect(rich.trees.length).toBeGreaterThan(normal.trees.length)
    expect(sparse.lawns).toEqual(rich.lawns)
    expect(normal).toEqual(planParks(input()))
  })

  it('leaves the other lawns alone when a name moves', () => {
    const name = (x: number) => [{ x, y: 60, w: 90, h: 20 }]
    const [a, b] = [planParks(input({ names: name(80) })), planParks(input({ names: name(300) }))]
    const far = (plan: typeof a) => plan.trees.filter((t) => t.z > 480)
    expect(far(a).length).toBeGreaterThan(5)
    expect(far(b)).toEqual(far(a))
    expect(b.trees).not.toEqual(a.trees)
  })

  it('draws the same park every time from the same seed', () => {
    expect(planParks(input())).toEqual(planParks(input()))
    expect(planParks(input({ seed: 8 })).trees).not.toEqual(planParks(input()).trees)
  })

  it('respects the budget of trees on a huge board', () => {
    const plan = planParks(input({ ground: { x: 0, y: 0, w: 40000, h: 30000 }, taken: [], lines: [], trees: 300 }))
    expect(plan.trees.length).toBeGreaterThan(100)
    expect(plan.trees.length).toBeLessThanOrEqual(300)
  })

  it('leaves a board without room empty', () => {
    expect(planParks(input({ ground: { x: 0, y: 0, w: 10, h: 10 } })).trees).toEqual([])
    expect(planParks(input({ taken: [{ x: -50, y: -50, w: 1400, h: 1100 }] })).lawns).toEqual([])
  })
})
