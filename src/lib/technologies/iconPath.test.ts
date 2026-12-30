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
import { getIconByName } from '../techIcons'
import { TECH_ICON_DETAILS } from './techIconDetails'
import { resolveTechnologyIconPath } from './iconPath'

describe('resolveTechnologyIconPath', () => {
  it('keeps the monogram for blank artwork and respects a replacement or uploaded logo', () => {
    const light = '/icons/light/dozzle-d64c8cd2.png'
    const dark = '/icons/dark/dozzle-d64c8cd2.png'
    const custom = `/assets/technologies/${'a'.repeat(64)}.svg`
    for (const theme of ['light', 'dark'] as const) {
      expect(resolveTechnologyIconPath(theme, light, dark)).toBeUndefined()
      expect(resolveTechnologyIconPath(theme, custom, dark)).toBe(custom)
      expect(resolveTechnologyIconPath(theme, light, custom)).toBe(custom)
    }
    const entry = getIconByName('Dozzle')!
    expect(entry.abbr).toBe('DO')
    expect(entry.iconLight).not.toBe(light)
    expect(entry.iconDark).not.toBe(dark)
    expect(TECH_ICON_DETAILS.Dozzle.retiredIcons).toEqual(expect.arrayContaining([light, dark]))
  })

  it('selects the theme-specific asset and falls back to the available variant', () => {
    const light = `/assets/technologies/${'a'.repeat(64)}.svg`
    const dark = `/assets/technologies/${'b'.repeat(64)}.svg`
    expect(resolveTechnologyIconPath('light', light, dark)).toBe(light)
    expect(resolveTechnologyIconPath('dark', light, dark)).toBe(dark)
    expect(resolveTechnologyIconPath('light', null, dark)).toBe(dark)
    expect(resolveTechnologyIconPath('dark', light, null)).toBe(light)
    expect(resolveTechnologyIconPath('dark', null, null)).toBeUndefined()
  })
})
