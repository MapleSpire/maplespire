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
import { raise } from './district'
import { CARD_FLOORS, CARD_HEIGHT, STOREY, UNIT } from './layout'
import { Mesher } from './mesher'
import { finish, type Finish } from './paints'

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
