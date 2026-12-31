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
import { districtLook, finish, skyPalette, type Finish, type SkyTheme } from './paints'

describe('the paint of the board', () => {
  it('sweeps the two Neon City finishes while keeping the selected lettering backing and local paint', () => {
    const director = createDirector('neon', false, false)
    const { shared, wear, dispose } = createAlive()
    const colors = (name: Finish) => [shared.uFrom, shared.uTo].map(u => '#' + u.value[finish[name]].getHexString())
    try {
      const nightfall = director.advance('neon', true, .1, false, false)
      wear(districtLook('neon', true, nightfall), { grid: '#123456' })
      expect(colors('street')).toEqual(['#385b75', '#060b13'])
      expect(colors('roof')).toEqual(['#24394a', '#24394a'])
      expect(colors('grid')).toEqual(['#123456', '#123456'])
      expect(colors('api')).toEqual(['#fcee0a', '#fcee0a'])
      const queued = director.advance('neon', false, .1, false, false)
      wear(districtLook('neon', false, queued))
      expect(colors('street')).toEqual(['#385b75', '#060b13'])
      expect(colors('roof')).toEqual(['#103352', '#103352'])
      const paused = director.advance('neon', false, 0, true, false)
      wear(districtLook('neon', false, paused))
      expect(colors('street')).toEqual(['#385b75', '#385b75'])
      expect(colors('frame')).toEqual(['#f4fcff', '#f4fcff'])
    } finally {
      dispose()
    }
  })

  it('keeps the old streets outside a wave across rebuilds and a second choice, with readable roofs throughout', () => {
    const director = createDirector('daylight', false, false)
    const { shared, wear, dispose } = createAlive()
    const pair = (name: Finish, from: SkyTheme, to: SkyTheme) => {
      expect('#' + shared.uFrom.value[finish[name]].getHexString()).toBe(skyPalette(from, false).finishes[name])
      expect('#' + shared.uTo.value[finish[name]].getHexString()).toBe(skyPalette(to, false).finishes[name])
    }
    const roofs = (theme: SkyTheme) => {
      for (const role of ['roof', 'api', 'guest'] as const) pair(role, theme, theme)
    }
    try {
      const studio = director.advance('daylight', false, 0, false, false)
      wear(districtLook('daylight', false, studio))
      pair('street', 'daylight', 'daylight')
      wear(districtLook('neon', false, studio))
      pair('street', 'daylight', 'neon')
      roofs('neon')
      const first = director.advance('neon', false, .1, false, false)
      wear(districtLook('neon', false, first))
      pair('street', 'daylight', 'neon')
      wear(districtLook('retro', false, first))
      pair('street', 'daylight', 'neon')
      roofs('retro')
      const second = director.advance('retro', false, 1, false, false)
      expect(second.started).toBe(true)
      wear(districtLook('retro', false, second))
      pair('street', 'neon', 'retro')
      roofs('retro')
      const stopped = director.advance('retro', false, 0, true, false)
      wear(districtLook('retro', false, stopped))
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
