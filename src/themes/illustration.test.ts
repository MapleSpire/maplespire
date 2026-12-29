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
import { useSkinStore } from '../stores/skinStore'
import { addTheme, builtinThemes, DEFAULT_THEME_ID, deleteTheme, getTheme, themeSkin } from './registry'
import { getThemeIconPacks, themeIconFor } from './iconCatalog'
import { glyphFor } from './illustration'
import { stoneDark } from './stoneDark'
import { stoneLight } from './stoneLight'

describe('2D theme selection', () => {
  it('starts in Studio while Clean keeps the old Studio paint, including its selection treatment', () => {
    expect(DEFAULT_THEME_ID).toBe('studio')
    const clean = getTheme('default')!
    expect(clean.light.name).toBe('Clean')
    expect(clean.canvas2d?.light).toBe(stoneLight)
    expect(clean.canvas2d?.dark).toBe(stoneDark)
    expect(clean.plugin.object?.mode).toBe('replace')
    expect(clean.canvas2d?.art).toBeUndefined()
    expect(stoneLight.objects.app.cornerRadius).toBe(14)
    expect(stoneDark.objects.app.fill).toBe('#211F1C')
    expect(themeSkin('studio', 'light').three?.board?.home).toBe('sky')
    expect(clean.light.three?.board).toBeUndefined()
  })

  it('only upgrades the previous global default once, without rewriting diagram choices', async () => {
    const { migrate, merge } = useSkinStore.persist.getOptions()
    const old = { defaultSkinId: 'default', installedSkinIds: ['default'], currency: 91 }
    const migrated = await migrate!(old, 0)
    const restored = merge!(migrated, useSkinStore.getState())
    expect(restored).toMatchObject({ defaultSkinId: 'studio', currency: 91 })
    expect(restored.installedSkinIds).toEqual(expect.arrayContaining(['studio', 'default']))
    expect(await migrate!(old, 1)).toEqual(old)
    for (const id of ['studio', 'slate', 'cyberpunk', 'community:one']) {
      expect(await migrate!({ ...old, defaultSkinId: id }, 0)).toMatchObject({ defaultSkinId: id })
    }
    expect(useSkinStore.getState().getResolvedSkin('default', 'dark').id).toBe('default')
    expect(useSkinStore.getState().getResolvedSkin(undefined, 'light').id).toBe('studio')
  })

  it('keeps six distinct illustrations and separate light and dark palettes', () => {
    const themes = builtinThemes.filter((theme) => theme.canvas2d?.art)
    expect(themes.map(({ light }) => light.id).sort()).toEqual(['c4', 'cyberpunk', 'eightbit', 'graffiti', 'maplespire', 'studio'])
    expect(new Set(themes.map((theme) => theme.canvas2d!.art!.scene)).size).toBe(6)
    for (const theme of themes) {
      const { light, dark, art } = theme.canvas2d!
      expect(light.canvas.bg).not.toBe(dark.canvas.bg)
      expect(light.id).toBe(theme.light.id)
      expect(dark.id).toBe(theme.dark.id)
      expect(light.three).toBe(theme.light.three)
      expect(dark.three).toBe(theme.dark.three)
      expect(light.renderStyle.actorShape).toBe(theme.light.renderStyle.actorShape)
      if (art!.plate) {
        expect(art!.face).toBeTypeOf('function')
        expect(art!.group).toBeTypeOf('function')
      }
    }
  })

  it('keeps a portable outline when a local community pack is removed', () => {
    const id = 'community:test'
    const look = { ...stoneLight, id, name: 'Local', canvas: { bg: '#fff', grid: '#1536AF' } }
    addTheme({
      plugin: { meta: { id, name: look.name, version: '1.0.0', trust: 'community' } },
      light: look, dark: look,
    })
    let path: string
    try {
      const pack = getThemeIconPacks().find((item) => item.id === id)!
      expect(pack.icons).toHaveLength(8)
      path = pack.icons.find((icon) => icon.glyph === 'api')!.iconLight
    } finally {
      deleteTheme(id)
    }
    expect(getThemeIconPacks().some((item) => item.id === id)).toBe(false)
    expect(themeIconFor(path)).toEqual({ color: '#1536AF', glyph: 'api' })
    expect(themeIconFor(path.replace('1536AF', 'invalid'))).toBeUndefined()
    expect(themeIconFor(path.replace('api', 'constructor'))).toBeUndefined()
  })

  it('gives model types precedence over name hints', () => {
    expect(glyphFor({ type: 'store', name: 'API cache' })).toBe('sql')
    expect(glyphFor({ type: 'actor', name: 'Mobile user' })).toBe('actor')
    expect(glyphFor({ type: 'app', name: 'Mobile client' })).toBe('mobile')
    expect(glyphFor({ type: 'app', name: 'Orders API' })).toBe('api')
    expect(glyphFor({ type: 'app', name: 'Order worker' })).toBe('worker')
    expect(glyphFor({ type: 'component', name: 'Web' })).toBe('component')
  })
})
