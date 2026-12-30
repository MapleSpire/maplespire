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
import { createAlive } from './alive'
import { finish, finishNames, palettes, skyPalette, skyThemeKey } from './paints'

describe('district paints', () => {
  it('resolves roofs, cables and platforms together, independently of declaration order', () => {
    for (const [scenery, id, roof, signal, opacity] of [
      ['atlas', 4, '#1973ca', '#0476ea', 0.4],
      [undefined, 0, '#fffbef', '#ff862f', 0.5],
      ['sketch', 3, '#fff3d0', '#ff8529', 0.48],
      ['retro', 2, '#fedc70', '#ff9a28', 0.42],
      ['neon', 1, '#b7ecff', '#23f5ff', 0.34],
    ] as const) {
      const palette = skyPalette(scenery)
      expect(palette).toBe(palettes[scenery ?? 'daylight'])
      expect(palette).toMatchObject({ id, finishes: { roof }, wires: { signal }, platformOpacity: opacity })
    }
  })

  it('puts every finish in the slot used by the mesh, including local overrides', () => {
    const { shared, wear } = createAlive()
    expect(new Set(finishNames).size).toBe(finishNames.length)
    for (const scenery of ['neon', 'sketch', undefined, 'atlas', 'retro'] as const) {
      const theme = skyThemeKey(scenery)
      wear(theme)
      for (const name of finishNames) {
        const color = shared.uTo.value[finish[name]]
        expect('#' + color.getHexString()).toBe(palettes[theme].finishes[name])
      }
    }
    wear('sketch', { grid: '#123456', ground: '#789abc' })
    expect(shared.uTo.value[finish.grid].getHexString()).toBe('123456')
    expect(shared.uGridTo.value.getHexString()).toBe('123456')
    expect(shared.uQuiet.value.getHexString()).toBe('789abc')
    wear('sketch')
    expect('#' + shared.uTo.value[finish.grid].getHexString()).toBe(palettes.sketch.finishes.grid)
  })
})
