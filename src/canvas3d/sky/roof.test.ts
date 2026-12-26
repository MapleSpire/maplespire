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
import { TITLE_SIZE, TITLE_STEP } from '../boardType'
import { lidLook, roofLook, roofStage, ROOF_STAGES, type RoofStage } from './roof'

const LINE = TITLE_SIZE * TITLE_STEP
const room = { top: 6, bottom: 93, width: 142 }
const name = { width: 52, height: LINE }
const content = { icon: true, title: name, description: 12.65, badge: 16 }
const look = (stage: RoofStage, over: Partial<typeof content> = {}) => roofLook(stage, room, { ...content, ...over })

describe('what a roof says at each distance', () => {
  it('adds the type, then the description, as the camera comes closer', () => {
    const stages = [0.3, 0.55, 0.9].map((px) => roofStage(px, 10, 11))
    expect(stages).toEqual([0, 1, 2])
    expect(ROOF_STAGES.map((s) => [!!look(s).icon, !!look(s).badge, !!look(s).description])).toEqual([
      [true, false, false], [true, true, false], [true, true, true],
    ])
  })

  it('makes the mark larger than the name at every distance', () => {
    for (const stage of ROOF_STAGES) {
      const { icon, title } = look(stage)
      expect(icon!.size).toBeGreaterThan(title.sy * LINE)
    }
    // from afar both use the room the rest leaves
    expect(look(0).icon!.size).toBeGreaterThan(40)
    expect(look(0).icon!.size).toBeGreaterThan(look(2).icon!.size)
  })

  it.each([1, 2, 3])('keeps %i lines of name inside the roof, without overlap', (lines) => {
    for (const stage of ROOF_STAGES) {
      const title = { width: 120, height: LINE * lines }
      const { icon, title: t, description, badge } = look(stage, { title })
      expect(t.sx * title.width).toBeLessThanOrEqual(room.width + 0.01)
      const spans = [
        [icon!.z, icon!.size], [t.z, t.sy * title.height],
        ...(description ? [[description.z, content.description]] : []), ...(badge ? [[badge.z, content.badge]] : []),
      ]
      let edge = room.top - 0.01
      for (const [z, size] of spans) {
        expect(z - size / 2).toBeGreaterThanOrEqual(edge)
        edge = z + size / 2 - 0.01
      }
      expect(edge).toBeLessThanOrEqual(room.bottom)
    }
  })

  it('drops the description of a roof too short for it', () => {
    const { description, badge } = roofLook(2, { top: 6, bottom: 60, width: 142 }, content)
    expect(description).toBeNull()
    expect(badge).not.toBeNull()
  })

  it('leaves the whole roof to a name without a mark', () => {
    expect(look(0, { icon: false }).icon).toBeNull()
    expect(look(0, { icon: false }).title.sy).toBeGreaterThan(look(0).title.sy)
  })
})

describe('the lid of a store', () => {
  const R = 46
  it.each([[{ width: 27, height: LINE }], [{ width: 36, height: LINE * 2 }], [{ width: 48, height: LINE * 3 }]])('fits %o and its mark in the round', (title) => {
    const { icon, title: t } = lidLook(R, title)
    // the corners of both stay on the lid
    expect(Math.hypot(icon.size / 2, icon.z - icon.size / 2)).toBeLessThanOrEqual(R)
    const half = (t.sy * title.height) / 2
    for (const z of [t.z - half, t.z + half]) expect(Math.hypot((t.sx * title.width) / 2, z)).toBeLessThanOrEqual(R)
    expect(t.z - half).toBeGreaterThanOrEqual(icon.z + icon.size / 2)
    // it used to be 14 beside a name of two lines, 22 beside a short one
    expect(icon.size).toBeGreaterThanOrEqual(title.height > LINE * 2.5 ? 22 : title.height > LINE ? 28 : 38)
  })
})
