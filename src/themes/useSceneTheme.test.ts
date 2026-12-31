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

import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Scene3D } from '../canvas3d'
import type { Theme3dSource } from '../canvas3d/specs'
import * as plugins from '../plugins/theme3d'
import type { SkinConfig } from '../skins/types'
import { themeSkin } from './registry'
import { initializeSceneTheme, useSceneTheme } from './useSceneTheme'

function look(id: string, mode: 'light' | 'dark') {
  return { skin: themeSkin(id, mode), mode }
}

let current: ReturnType<typeof look>
vi.mock('./active', () => ({ readActiveTheme: () => current, useActiveTheme: () => current }))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// Keep the real theme setters and stop at the two WebGL boundaries.
function observeScene() {
  const scene: Scene3D = Object.create(Scene3D.prototype)
  const environments: [string, string, string | null][] = []
  const rebuild = vi.fn()
  Object.assign(scene, {
    theme3d: null,
    resolvedTheme: 'light',
    voxelTransient: new Map(),
    voxelAnimations: new Map(),
    applyEnvironment(this: { skin: SkinConfig; resolvedTheme: string; theme3d: Theme3dSource | null }) {
      environments.push([this.skin.id, this.resolvedTheme, this.theme3d?.themeId ?? null])
    },
    rebuild,
  })
  return { scene, environments, rebuild }
}

it('installs the first palette, mode and 3D source together after loading WebGL', () => {
  current = look('eightbit', 'dark')
  const { scene, environments, rebuild } = observeScene()
  initializeSceneTheme(scene)
  expect(environments).toEqual([['eightbit', 'dark', 'eightbit']])
  expect(rebuild).toHaveBeenCalledTimes(1)
})

it('never builds a district with the previous plugin or the previous day/night mode', () => {
  const { scene, environments, rebuild } = observeScene()
  const ref = { current: scene }
  current = look('eightbit', 'light')
  const { rerender } = renderHook((ready) => useSceneTheme(ref, ready), { initialProps: false })
  expect(rebuild).not.toHaveBeenCalled()
  rerender(true)
  current = look('cyberpunk', 'light')
  rerender(true)
  current = look('graffiti', 'light')
  rerender(true)
  current = look('graffiti', 'dark')
  rerender(true)
  expect(environments).toEqual([
    ['eightbit', 'light', 'eightbit'],
    ['cyberpunk', 'light', 'cyberpunk'],
    ['graffiti', 'light', 'graffiti'],
    ['graffiti', 'dark', 'graffiti'],
  ])
  expect(rebuild).toHaveBeenCalledTimes(4)
})

it('keeps the same subscription when one plugin skin serves both modes', () => {
  const { scene, environments, rebuild } = observeScene()
  const ref = { current: scene }
  const dispose = vi.fn()
  current = look('eightbit', 'light')
  const source = plugins.themeFor3d(current.skin)
  const resolve = vi.spyOn(plugins, 'resolveTheme3d').mockReturnValue({ source, dispose })
  const { rerender, unmount } = renderHook(() => useSceneTheme(ref, true))
  current = { ...current, mode: 'dark' }
  rerender()
  expect(resolve).toHaveBeenCalledTimes(1)
  expect(dispose).not.toHaveBeenCalled()
  expect(rebuild).toHaveBeenCalledTimes(2)
  // Specs arriving from the original subscription must see the new mode.
  resolve.mock.calls[0][1]()
  expect(environments.at(-1)).toEqual(['eightbit', 'dark', 'eightbit'])
  expect(rebuild).toHaveBeenCalledTimes(3)
  unmount()
  expect(dispose).toHaveBeenCalledTimes(1)
})
