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

import * as THREE from 'three'
import { expect, it } from 'vitest'
import { connLabelPlate, layoutConnectionLabels, type LabelPlacement } from './connLabelLayout'

it.each([13, 10.5])('fits the widest line and every row of a %s px caption', size => {
  const wide = 'Publishes the screening schedule'
  const first = connLabelPlate(wide, size)
  const second = connLabelPlate(wide + '\n(weekly)', size)
  expect(second.w).toBe(first.w)
  expect(first.h).toBe(size === 13 ? 21 : 17)
  expect(second.h).toBe(size === 13 ? 37 : 30)
  expect(connLabelPlate('a\n\n' + wide, size).h).toBe(size === 13 ? 52 : 42)
  expect(connLabelPlate('a\n' + wide, size)).toEqual(second)
})

it('reads framing at the growth pass and projects only after the board pass', () => {
  const label: LabelPlacement = {
    connId: 'edge', fullText: 'Reads', boxIndex: 0, w: 52, h: 21, k: 1, lift: 5,
    cx: 0, cz: 0, anchor: { x: 0, y: 0 }, t: 0.5, tPref: 0.5, side: 1, offset: 0,
    sample: (t) => ({ pt: { x: 240 * t - 120, y: 0 }, tan: { x: 1, y: 0 } }),
    placeAt: (t, offset) => ({ x: 240 * t - 120, y: offset, t, offset, lift: 5 }),
  }
  const reads: string[] = []
  let capPx = 16
  const job = layoutConnectionLabels({
    labels: [label], obstacles: [], labelBoxes: [], offsets: new Map(), routes: new Map(),
    ink: { layer: new THREE.Group(), arrows: [], lines: new Map() },
    sky: true, hasCable: () => true,
    framing: () => {
      reads.push('framing')
      return { capPx, pose: { azimuth: 45, polar: 66, distance: 800, fov: 52, targetX: 0, targetZ: 0 } }
    },
    viewport: () => {
      reads.push('viewport')
      return { width: 1000, height: 700 }
    },
    nodeSolids: () => {
      reads.push('solids')
      return []
    },
  })
  expect(job.next().done).toBe(false)
  expect(reads).toEqual([])
  capPx = 4
  let step = job.next()
  expect(reads).toEqual(['framing'])
  while (!step.done) step = job.next()
  expect(reads).toEqual(['framing', 'viewport', 'solids'])
  expect(step.value.kWant).toBe(1.15)
  expect(step.value.spotLists[0][0]).toMatchObject({ x: 0, z: 0, t: 0.5, lift: 5 })
})
