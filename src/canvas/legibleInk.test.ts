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
import { contrastRatio } from '../canvas3d/palette'
import { cyberpunkSkin } from '../themes/cyberpunk/dark'
import { legibleInk, painted } from './legibleInk'

describe('legibleInk', () => {
  it('keeps the ink the theme asked for when it reads', () => {
    expect(legibleInk(['#FFFFFF', '#000000'], '#333333', '#FFFFFF', 3)).toBe('#FFFFFF')
  })

  it('takes the next one when it does not', () => {
    expect(legibleInk(['#0A0A0A', '#FCEE0A'], '#0A0A0A', '#FCEE0A', 3)).toBe('#FCEE0A')
  })

  it('takes the best one when none does', () => {
    expect(legibleInk(['#777777', '#666666'], '#888888', '#FFFFFF', 4.5)).toBe('#666666')
  })

  it('judges a see-through chip by what is under it', () => {
    expect(painted('rgba(0, 0, 0, 0)', '#FFFFFF')).toBe(painted('#FFFFFF', '#000000'))
    expect(legibleInk(['#FFFFFF', '#000000'], 'rgba(0, 0, 0, 0.05)', '#FFFFFF', 4.5)).toBe('#000000')
  })

  it('chooses again when the same see-through chip is on another shape', () => {
    const chip = 'rgba(128, 128, 128, 0.1)'
    expect(legibleInk(['#FFFFFF', '#000000'], chip, '#101010', 4.5)).toBe('#FFFFFF')
    expect(legibleInk(['#FFFFFF', '#000000'], chip, '#F0F0F0', 4.5)).toBe('#000000')
  })

  it('shows the letter in the icon of the dark cyberpunk theme', () => {
    const { icon, fill } = cyberpunkSkin.objects.app
    // Black on the black disc: what was drawn.
    expect(contrastRatio(cyberpunkSkin.connections.labelBg, icon)).toBeLessThan(1.1)
    expect(contrastRatio(legibleInk([cyberpunkSkin.connections.labelBg, fill], icon, fill, 3), icon)).toBeGreaterThan(10)
  })
})
