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

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { themeFor3d } from '../plugins/theme3d'
import { addTheme, builtinThemes, DEFAULT_THEME_ID, deleteTheme, themeSkin } from './registry'

const here = import.meta.dirname
const folders = readdirSync(here, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)

describe('built-in themes', () => {
  it('are exactly the folders of src/themes', () => {
    expect(folders.length).toBeGreaterThan(0)
    expect(builtinThemes.map((theme) => theme.plugin.meta.id).sort()).toEqual([...folders].sort())
  })

  for (const theme of builtinThemes) {
    const { id } = theme.plugin.meta
    it(`${id}: one identity for its hooks and both looks, in 2D and in 3D`, () => {
      expect([theme.light.id, theme.dark.id]).toEqual([id, id])
      expect(theme.dark.appearance).toBe('dark')
      expect(theme.light.appearance ?? 'light').toBe('light')
      for (const look of [theme.light, theme.dark]) {
        const source = themeFor3d(look)
        if (source) expect(source.themeId).toBe(id)
      }
    })
  }

  it('never import one another: a folder can go without touching the others', () => {
    for (const folder of folders) {
      for (const file of readdirSync(join(here, folder)).filter((name) => !name.includes('.test.'))) {
        const text = readFileSync(join(here, folder, file), 'utf8')
        const siblings = [...text.matchAll(/from '\.\.\/([^'/]+)/g)].map((match) => match[1])
        expect(siblings.filter((name) => folders.includes(name)), `${folder}/${file}`).toEqual([])
      }
    }
  })

  it('a community hook never runs on the main thread, even as a function', () => {
    const id = 'community:test:routing'
    const object3d = vi.fn(() => null)
    const look = { ...themeSkin('slate', 'light'), id }
    addTheme({ plugin: { code: 'x', meta: { id, name: 'R', version: '1.0.0', trust: 'community' }, object3d }, light: look, dark: look })
    const source = themeFor3d(look)
    expect(source).not.toBeNull() // control: its declarative board does come through
    source!.objectSpec({ id: 'a', type: 'app', name: 'A', fill: '#FFFFFF', selected: false, external: false, zBase: 0, zTop: 30 })
    expect(object3d).not.toHaveBeenCalled()
    deleteTheme(id)
  })

  it('a look at home in the sky sets nothing its district replaces', () => {
    for (const { plugin, light, dark } of builtinThemes) for (const look of [light, dark]) {
      const { board, environment, ...floor } = look.three ?? {}
      if (board?.home !== 'sky') continue
      const { cards, card, store, cable, captions, groups, grid, avenue, plants, picture } = board
      expect({ cards, card, store, cable, captions, groups, grid, avenue, plants, picture }, look.id).toEqual({})
      // the ground, the sky, the light and the buildings are the district's
      expect(floor, look.id).toEqual({})
      const { lighting, ...around } = environment ?? {}
      expect(around, look.id).toEqual({})
      if (lighting) expect(Object.keys(lighting).sort(), look.id).toEqual(['material', 'preset'])
      expect([plugin.object3d, plugin.floor3d, plugin.meta.assets], look.id).toEqual([undefined, undefined, undefined])
    }
  })

  it('an unknown id shows the default theme', () => {
    expect(themeSkin('retired', 'dark')).toBe(themeSkin(DEFAULT_THEME_ID, 'dark'))
  })
})
