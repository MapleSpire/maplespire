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
import { dressBoard, raise } from './district'
import { CARD_FLOORS, CARD_HEIGHT, STOREY, UNIT } from './layout'
import { Mesher } from './mesher'
import { finish, type Finish } from './paints'

it('keeps the Neon City lights and barriers off the traffic lanes and out of the diagram', () => {
  for (const [x, z] of [[4.2, 4.2], [8, 28], [52, 5]]) {
    const mesher = new Mesher()
    dressBoard(mesher, 0, 0, x, z, 1, 'neon', null)
    const geometry = mesher.geometry()
    const { position, aMeta } = geometry.attributes
    const paints = new Set<number>()
    for (let i = 0; i < position.count; i++) {
      paints.add(aMeta.getX(i))
      const inset = Math.min(x - Math.abs(position.getX(i)), z - Math.abs(position.getZ(i)))
      if (inset > 1.1 || (inset > .27 && inset < .85)) throw new Error('Neon rail outside its kerb')
    }
    expect(paints).toEqual(new Set([finish.metal, finish.pulse, finish.beacon, finish.stripe]))
    geometry.dispose()
  }
})

it('fits the notebook and dashed boundary to a rectangular board in both directions', () => {
  for (const theme of ['sketch', 'atlas'] as const) {
    const mesher = new Mesher()
    dressBoard(mesher, 80, -40, 160, 96, 12, theme, theme === 'sketch' ? 'atlas' : 'sketch')
    const geometry = mesher.geometry()
    const { position, aMeta } = geometry.attributes
    const swaps = new Set<number>()
    for (let i = 0; i < position.count; i++) {
      swaps.add(aMeta.getZ(i))
      const dx = Math.abs(position.getX(i) - 80), dz = Math.abs(position.getZ(i) + 40)
      if (dx < 160 - 1.3 * 12 && dz < 96 - 1.3 * 12) throw new Error('Fitting inside diagram')
    }
    expect(swaps).toEqual(new Set([1, 2]))
    expect(mesher.swap).toBe(0)
    expect(position.array.every(Number.isFinite)).toBe(true)
    geometry.dispose()
  }
})

describe('raise', () => {
  const mesher = new Mesher()
  raise(mesher, {
    id: 'a', kind: 'block', rect: { x: 0, y: 0, w: 150, h: 96 }, baseY: 0, height: CARD_HEIGHT, floors: CARD_FLOORS,
    radius: 0, external: false, hub: false, strength: 1,
  }, false)
  const geometry = mesher.geometry()
  const { position, aMeta } = geometry.attributes
  /** Floor and height of every vertex of a finish. */
  const of = (name: Finish) => Array.from({ length: position.count }, (_, i) => i)
    .filter((i) => aMeta.getX(i) === finish[name])
    .map((i) => ({ floor: aMeta.getW(i), y: position.getY(i) }))

  it('leaves the glass behind when the floors part, and lets the windows of the upper one rise', () => {
    // a slice of glass per floor rose with it and closed over its windows
    const glass = of('glass')
    expect(new Set(glass.map((v) => v.floor))).toEqual(new Set([0]))
    expect(Math.max(...glass.map((v) => v.y))).toBeCloseTo((CARD_FLOORS * STOREY + 0.12) * UNIT, 3)
    expect(new Set(of('panes').map((v) => v.floor))).toEqual(new Set([0, 1]))
  })
})
