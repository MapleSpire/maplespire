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
import { NodeTable, createAlive } from './alive'
import { createDirector } from './director'
import { districtLook, finish, palettes, type Finish, type SkyTheme } from './paints'

describe('the paint of the board', () => {
  it('keeps the old streets outside a wave across rebuilds and a second choice, with readable roofs throughout', () => {
    const director = createDirector('daylight', false, false)
    const { shared, wear, dispose } = createAlive()
    const pair = (name: Finish, from: SkyTheme, to: SkyTheme) => {
      expect('#' + shared.uFrom.value[finish[name]].getHexString()).toBe(palettes[from].finishes[name])
      expect('#' + shared.uTo.value[finish[name]].getHexString()).toBe(palettes[to].finishes[name])
    }
    const roofs = (theme: SkyTheme) => {
      for (const role of ['roof', 'api', 'guest'] as const) pair(role, theme, theme)
    }
    try {
      const studio = director.advance('daylight', false, 0, false, false)
      wear(districtLook('daylight', studio))
      pair('street', 'daylight', 'daylight')
      wear(districtLook('neon', studio))
      pair('street', 'daylight', 'neon')
      roofs('neon')
      const first = director.advance('neon', false, .1, false, false)
      wear(districtLook('neon', first))
      pair('street', 'daylight', 'neon')
      wear(districtLook('retro', first))
      pair('street', 'daylight', 'neon')
      roofs('retro')
      const second = director.advance('retro', false, 1, false, false)
      expect(second.started).toBe(true)
      wear(districtLook('retro', second))
      pair('street', 'neon', 'retro')
      roofs('retro')
      const stopped = director.advance('retro', false, 0, true, false)
      wear(districtLook('retro', stopped))
      pair('street', 'retro', 'retro')
    } finally {
      dispose()
    }
  })
})

describe('NodeTable', () => {
  it('uploads a move once, and nothing while a shape rests', () => {
    const table = new NodeTable(200)
    table.place(150, 1.1, 2.2, 3.3)
    const { version } = table.texture
    table.place(150, 1.1, 2.2, 3.3)
    expect(table.texture.version).toBe(version)
    table.place(150, 1.1, 2.2, 4)
    expect(table.texture.version).toBe(version + 1)
  })

  it('has room for every shape it was made for', () => {
    for (const count of [0, 1, 63, 64, 255, 256, 1000]) {
      const table = new NodeTable(count), data = table.texture.image.data as Float32Array
      table.strength(count, 0.25)
      expect(data.includes(0.25), String(count)).toBe(true)
    }
  })
})
