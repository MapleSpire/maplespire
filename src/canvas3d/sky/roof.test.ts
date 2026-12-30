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

import { Box3, Mesh, PlaneGeometry, Vector3 } from 'three'
import { describe, expect, it } from 'vitest'
import { TITLE_SIZE, TITLE_STEP } from '../boardType'
import { layOnRoof, lidDetails, lidLook, roofLook, roofStage, ROOF_STAGES, type RoofStage } from './roof'

const LINE = TITLE_SIZE * TITLE_STEP
const room = { top: 6, bottom: 93, width: 142 }
const name = { width: 52, height: LINE }
const content = { icon: true, title: name, description: 12.65, badge: 16 }
const look = (stage: RoofStage, over: Partial<typeof content> = {}) => roofLook(stage, room, { ...content, ...over })

describe('what a roof says at each distance', () => {
  it('adds the type, then the description, as the camera comes closer', () => {
    const stages = [0.15, 0.23, 0.3].map((px) => roofStage(px, 10, 11, 120))
    expect(stages).toEqual([0, 1, 2])
    expect(ROOF_STAGES.map((s) => [!!look(s).icon, !!look(s).badge, !!look(s).description])).toEqual([
      [true, false, false], [true, true, false], [true, true, true],
    ])
  })

  it('shows both details on a framed board and preserves the far view', () => {
    // An 844px-wide README view, 52 degree FOV, a 32 degree orbit.
    const cap = (distance: number) => 0.727 * 460 * Math.cos(32 * Math.PI / 180) /
      (2 * distance * Math.tan(26 * Math.PI / 180))
    const width = (d: number) => 205 * 460 / (2 * d * Math.tan(26 * Math.PI / 180))
    expect([2200, 1030, 270].map(d => roofStage(cap(d), 10, 11, width(d)))).toEqual([0, 2, 2])
  })

  it('preserves the name and icon on small cards at the default framing, then restores detail', () => {
    // The imported four-container model at 1280 by 720 uses 160 by 100 cards.
    const px = .514
    const cap = .285
    expect([1, 2, 4].map(k => roofStage(cap * k, 10, 11, 160 * px * k))).toEqual([0, 2, 2])
  })

  it('uses spare space for details without overflowing a wide line or crowding the name', () => {
    const area = { top: 6, bottom: 129, width: 187 }
    for (const width of [72, 185]) {
      const v = roofLook(2, area, { ...content, descriptionWidth: width, badgeWidth: 64 })
      expect(v.description!.sx).toBeGreaterThan(width === 72 ? 1.5 : 1)
      expect(v.description!.sx * width).toBeLessThanOrEqual(area.width)
      expect(v.badge!.sx).toBeGreaterThan(1.5)
      const top = v.description!.z - v.description!.sx * content.description / 2
      expect(top).toBeGreaterThan(v.title.z + v.title.sy * LINE / 2)
      expect(top + v.description!.sx * content.description).toBeLessThan(v.badge!.z - v.badge!.sx * 8)
      expect(v.badge!.z + v.badge!.sx * 8).toBeLessThanOrEqual(area.bottom)
    }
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
  it.each([0, 12.65, 25.3])('keeps %i units of store description on the lid with a localized type', (height) => {
    const title = { width: 48, height: LINE }
    for (const width of [64, 102]) {
      for (const stage of ROOF_STAGES) {
        const v = lidDetails(stage, R, title, { width: 70, height }, { width, height: 16 })
        expect(!!v.badge).toBe(stage >= 1)
        expect(!!v.description).toBe(stage === 2 && !!height)
        const boxes = [
          [v.icon!.z, v.icon!.size, v.icon!.size],
          [v.title.z, title.width * v.title.sx, title.height * v.title.sy],
          ...(v.description ? [[v.description.z, 70 * v.description.sx, height * v.description.sx]] : []),
          ...(v.badge ? [[v.badge.z, width * v.badge.sx, 16 * v.badge.sx]] : []),
        ]
        let edge = -R
        for (const [z, w, h] of boxes) {
          expect(z - h / 2).toBeGreaterThanOrEqual(edge - 0.01)
          expect(Math.hypot(w / 2, Math.abs(z) + h / 2)).toBeLessThanOrEqual(R)
          edge = z + h / 2
        }
      }
    }
  })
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

describe('laying a mark on the roof', () => {
  // the default mark of a shape without an icon: a disc and its letter
  const disc = () => new Mesh(new PlaneGeometry(20, 20).translate(10, -10, 0).rotateX(-Math.PI / 2))
  const letter = () => {
    const mesh = new Mesh(new PlaneGeometry(8, 8))
    mesh.rotation.x = -Math.PI / 2
    return mesh
  }
  const measure = (mesh: Mesh) => {
    const box = new Box3().setFromObject(mesh)
    return { size: box.getSize(new Vector3()), center: box.getCenter(new Vector3()) }
  }

  it.each([1, 2.2])('keeps the disc round and the letter in its middle at scale %s', (s) => {
    const plate = disc(), text = letter()
    expect(layOnRoof(plate, { x: 100 - 10 * s, z: 40 - 10 * s, sx: s, sy: s })).toBe(true)
    layOnRoof(text, { x: 100, z: 40, sx: s, sy: s })
    const a = measure(plate), b = measure(text)
    expect(a.size.x).toBeCloseTo(20 * s)
    expect(a.size.z).toBeCloseTo(20 * s)
    expect(b.size.z).toBeCloseTo(8 * s)
    for (const { center } of [a, b]) {
      expect(center.x).toBeCloseTo(100)
      expect(center.z).toBeCloseTo(40)
    }
  })

  it('says when nothing moved', () => {
    const plate = disc(), spot = { x: 1, z: 2, sx: 2, sy: 3 }
    expect([layOnRoof(plate, spot), layOnRoof(plate, spot)]).toEqual([true, false])
  })
})
