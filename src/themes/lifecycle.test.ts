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

// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CanvasEngine } from '../canvas/engine/CanvasEngine'
import { boardStyle } from '../canvas3d/boardStyle'
import { resolve3dPalette } from '../canvas3d/palette'
import { themeFor3d } from '../plugins/theme3d'
import type { SkinConfig } from '../skins/types'
import { useSkinStore } from '../stores/skinStore'
import type { C4Object } from '../types'
import { addTheme, builtinThemes, DEFAULT_THEME, deleteTheme, getThemes } from './registry'
import type { Theme } from './types'

vi.mock('idb-keyval', () => ({ get: async () => undefined, set: async () => undefined, del: async () => undefined }))

/** One theme comes and goes through the registry; no other file knows it. */
const ID = 'paper-moon'
const FLOOR = { light: '#123456', dark: '#654321' }
const object2d = vi.fn()
const object3d = vi.fn(() => ({}))
const look = (base: SkinConfig, appearance: 'light' | 'dark'): SkinConfig => ({
  ...base, id: ID, name: 'Paper Moon', three: { floorBg: FLOOR[appearance], board: { plants: 'drawn' } },
})
const theme: Theme = {
  plugin: { meta: { id: ID, name: 'Paper Moon', version: '1.0.0', trust: 'official' }, object: { mode: 'replace', draw: object2d }, object3d },
  light: look(DEFAULT_THEME.light, 'light'),
  dark: look(DEFAULT_THEME.dark, 'dark'),
}
const card = {
  id: 'a', type: 'app', name: 'A', position: { x: 0, y: 0 }, size: { width: 160, height: 100 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
} as unknown as C4Object

let engine: CanvasEngine

beforeEach(() => {
  const ctx = new Proxy({} as Record<PropertyKey, unknown>, {
    get: (target, key) => key in target ? target[key]
      : key === 'measureText' ? (text: string) => ({ width: String(text).length * 6 })
        : key === 'createLinearGradient' ? () => ({ addColorStop() {} })
          : () => undefined,
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ctx) as never)
  const canvas = document.createElement('canvas')
  canvas.width = 2000
  canvas.height = 2000
  document.body.appendChild(canvas)
  const callbacks = new Proxy({}, { get: () => () => undefined }) as ConstructorParameters<typeof CanvasEngine>[1]
  engine = new CanvasEngine(canvas, callbacks, DEFAULT_THEME.light)
  engine.setData([card], [], [], [], [])
})
afterEach(() => {
  engine.destroy()
  deleteTheme(ID)
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

/** What a diagram that asks for the theme gets, on each surface. */
function show(appearance: 'light' | 'dark') {
  const skin = useSkinStore.getState().getResolvedSkin(ID, appearance)
  object2d.mockClear()
  object3d.mockClear()
  engine.setSkin(skin)
  ;(engine as unknown as { render(): void }).render()
  themeFor3d(skin)?.objectSpec({ id: 'a', type: 'app', name: 'A', fill: '#FFFFFF', selected: false, external: false, zBase: 0, zTop: 30 })
  return {
    skin: (engine as unknown as { skin: SkinConfig }).skin.id, // what the 2D engine holds
    drawnBy2dHook: object2d.mock.calls.length > 0,
    builtBy3dHook: object3d.mock.calls.length > 0,
    ownFloor: resolve3dPalette(skin).floorBg === FLOOR[appearance],
    plants: boardStyle(skin).plants,
    listed: getThemes().includes(theme),
  }
}

it.each(['light', 'dark'] as const)('a theme comes and goes in 2D and in 3D, %s', (appearance) => {
  useSkinStore.setState((state) => ({ installedSkinIds: [...new Set([...state.installedSkinIds, ID])] }))
  const without = { skin: DEFAULT_THEME.light.id, drawnBy2dHook: false, builtBy3dHook: false, ownFloor: false, plants: undefined, listed: false }
  expect(show(appearance)).toEqual(without)

  addTheme(theme)
  expect(show(appearance)).toEqual({ skin: ID, drawnBy2dHook: true, builtBy3dHook: true, ownFloor: true, plants: 'drawn', listed: true })

  deleteTheme(ID)
  expect(show(appearance)).toEqual(without)
  expect(getThemes()).toEqual(builtinThemes)
})
