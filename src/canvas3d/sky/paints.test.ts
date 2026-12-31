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
import { contrastRatio } from '../../lib/colorMath'
import { createAlive } from './alive'
import { districtLook, finish, finishNames, labelPaint, palettes, roofPaint, skyPalette, skyThemeKey } from './paints'

describe('district paints', () => {
  it('resolves roofs, cables and platforms together, independently of declaration order', () => {
    for (const [scenery, id, roof, signal, opacity] of [
      ['atlas', 4, '#1973ca', '#0476ea', 0.4],
      [undefined, 0, '#fffbef', '#ff862f', 0.5],
      ['sketch', 3, '#fff3d0', '#ff8529', 0.48],
      ['retro', 2, '#fedc70', '#ff9a28', 0.42],
      ['neon', 1, '#24394a', '#00f0ff', 0.34],
    ] as const) {
      const palette = skyPalette(scenery)
      expect(palette).toBe(palettes[scenery ?? 'daylight'])
      expect(palette).toMatchObject({ id, finishes: { roof }, wires: { signal }, platformOpacity: opacity })
    }
  })

  it('keeps type and cable lettering legible by day and night', () => {
    for (const theme of ['daylight', 'neon', 'atlas', 'sketch', 'retro'] as const) {
      for (const dark of [false, true]) {
        const { bg, text } = labelPaint(theme, dark)
        expect(contrastRatio(text, bg)).toBeGreaterThanOrEqual(7)
      }
    }
  })

  it('keeps the yellow hub and the darker Neon City roofs legible in both modes', () => {
    for (const dark of [false, true]) {
      expect(roofPaint('neon', 'api', dark).css).toBe('#fcee0a')
      for (const role of ['api', 'guest', 'roof'] as const) {
        const { css, ink, quiet, mark } = roofPaint('neon', role, dark)
        for (const color of [ink, quiet, mark]) expect(contrastRatio(color, css)).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('puts every finish in the slot used by the mesh, including local overrides', () => {
    const { shared, wear } = createAlive()
    expect(new Set(finishNames).size).toBe(finishNames.length)
    for (const scenery of ['neon', 'sketch', undefined, 'atlas', 'retro'] as const) {
      const theme = skyThemeKey(scenery)
      wear(districtLook(theme, true))
      for (const name of finishNames) {
        const color = shared.uTo.value[finish[name]]
        expect('#' + color.getHexString()).toBe(palettes[theme].finishes[name])
      }
    }
    wear(districtLook('sketch', true), { grid: '#123456', ground: '#789abc' })
    expect(shared.uTo.value[finish.grid].getHexString()).toBe('123456')
    expect(shared.uGridTo.value.getHexString()).toBe('123456')
    expect(shared.uQuiet.value.getHexString()).toBe('789abc')
    wear(districtLook('sketch', true))
    expect('#' + shared.uTo.value[finish.grid].getHexString()).toBe(palettes.sketch.finishes.grid)
  })
})
