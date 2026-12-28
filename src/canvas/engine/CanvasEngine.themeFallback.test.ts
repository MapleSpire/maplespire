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

/**
 * Regression, defect 2026-12-26: a community theme that failed in dark mode left
 * the light default theme on the canvas, under a dark interface.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SkinConfig } from '../../skins/types'
import { c4Skin } from '../../themes/c4/light'
import { defaultSkinDark } from '../../themes/default/dark'
import { defaultSkin } from '../../themes/default/light'
import { addTheme, deleteTheme } from '../../themes/registry'
import { CanvasEngine } from './CanvasEngine'

const noop = () => undefined
const callbacks = {
  onObjectSelect: noop, onObjectDoubleClick: noop, onGroupDoubleClick: noop, onConnectionSelect: noop,
  onConnectionDoubleClick: noop, onConnectionLabelMove: noop, onConnectionWaypointsChange: noop,
  onConnectionStart: noop, onConnectionEnd: noop, onConnectionAnchorMove: noop, onZoom: noop,
  onCommentClick: noop, onCommentMove: noop, onContextMenu: noop, onGroupSelect: noop, onCopyApply: noop,
  onExpandClick: noop,
}

const skinOf = (engine: CanvasEngine) => (engine as unknown as { skin: SkinConfig }).skin

/** A theme without code fails as soon as it is turned on. */
function failingLook(): SkinConfig {
  const look = { ...defaultSkin, id: 'community:test' }
  addTheme({ plugin: { meta: { id: look.id, name: 'Test', version: '1.0.0', trust: 'community' } }, light: look, dark: look })
  return look
}

function engineWhoseThemeFailed(theme: 'light' | 'dark') {
  // in a page: elsewhere (an image export) a community theme is never turned on
  const canvas = document.body.appendChild(document.createElement('canvas'))
  const engine = new CanvasEngine(canvas, callbacks)
  engine.setThemeNoticeHandler(noop)
  engine.setResolvedTheme(theme)
  engine.setSkin(failingLook())
  return engine
}

let contextSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.spyOn(console, 'error').mockImplementation(noop)
  contextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    new Proxy({} as CanvasRenderingContext2D, {
      get: (_target, key) => (key === 'measureText' ? (text: string) => ({ width: text.length * 6 }) : noop),
      set: () => true,
    }),
  )
})

afterEach(() => {
  deleteTheme('community:test')
  document.body.replaceChildren()
  contextSpy.mockRestore()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('the default theme after a community theme failed', () => {
  it('is the one of the application mode', () => {
    expect(skinOf(engineWhoseThemeFailed('dark'))).toBe(defaultSkinDark)
    expect(skinOf(engineWhoseThemeFailed('light'))).toBe(defaultSkin)
  })

  it('follows a later change of mode', () => {
    const engine = engineWhoseThemeFailed('light')
    engine.setResolvedTheme('dark')
    expect(skinOf(engine)).toBe(defaultSkinDark)
    engine.setResolvedTheme('light')
    expect(skinOf(engine)).toBe(defaultSkin)
  })

  it('is explained once, even when the theme failed before anyone listened', () => {
    vi.spyOn(console, 'warn').mockImplementation(noop)
    const canvas = document.body.appendChild(document.createElement('canvas'))
    const engine = new CanvasEngine(canvas, callbacks, failingLook())
    const said = vi.fn()
    engine.setThemeNoticeHandler(said)
    engine.setThemeNoticeHandler(said)
    expect(said).toHaveBeenCalledTimes(1)
    engine.setResolvedTheme('dark')
    expect(skinOf(engine)).toBe(defaultSkinDark)
  })

  it('leaves alone a theme chosen since', () => {
    const engine = engineWhoseThemeFailed('light')
    engine.setSkin(c4Skin)
    engine.setResolvedTheme('dark')
    expect(skinOf(engine)).toBe(c4Skin)
  })
})
