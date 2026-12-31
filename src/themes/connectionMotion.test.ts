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
import { themeFor3d } from '../plugins/theme3d'
import { resolveConnectionAnimation } from '../skins/connectionAnimation'
import { builtinThemes, connectionMotionFor, themeSkin } from './registry'
import { motionTime, signalOpacity, signalPalette, signalPhase } from './connectionMotion'

describe('connection motion profiles', () => {
  it('uses the registered light or dark plugin for both views, never a copied id', () => {
    for (const theme of builtinThemes) {
      for (const skin of [theme.light, theme.dark]) {
        const motion = connectionMotionFor(skin)
        expect(motion, skin.name).toBeDefined()
        expect(themeFor3d(skin)?.connectionMotion).toBe(motion)
        expect(connectionMotionFor({ ...skin })).toBeUndefined()
        expect(themeFor3d({ ...skin })?.connectionMotion).toBeUndefined()
      }
    }
  })

  it('uses the source ink on Neon City, with the theme fallback for a group', () => {
    const skin = themeSkin('cyberpunk', 'dark')
    const motion = connectionMotionFor(skin)!
    const colors = resolveConnectionAnimation(skin)
    expect(signalPalette(colors, motion, 'app').color).toBe('#4cf6ff')
    expect(signalPalette(colors, motion, 'store').color).toBe('#aa93ff')
    expect(signalPalette(colors, motion).color).toBe(motion.signal)
    expect(signalPalette(colors)).toBe(colors)
  })

  it('staggered signals fade before crossing the endpoints', () => {
    const day = connectionMotionFor(themeSkin('studio', 'light'))!
    expect(signalPhase(1, 0, day)).toBeCloseTo(0.44)
    expect(signalPhase(1, 1, day)).toBeCloseTo(0.81)
    expect(signalPhase(1, 2, day)).toBeCloseTo(0.18)
    expect([0, 0.2, 0.5, 0.8, 1].map(signalOpacity)).toEqual([0, 1, 1, 1, 0])
  })

  it('holds the entire retro animation between two steps', () => {
    const motion = connectionMotionFor(themeSkin('eightbit', 'dark'))!
    expect(signalPhase(1, 0, motion)).toBe(17 / 38)
    expect(signalPhase(1.01, 0, motion)).toBe(17 / 38)
    for (const style of ['gradient-flow', 'lightning', 'pulse', 'sparkle', 'energy-beam', 'neon-dash', 'strands', 'electric'] as const) {
      expect(motionTime(1, style, motion)).toBe(motionTime(1.01, style, motion))
      expect(motionTime(1, style, motion)).toBeLessThan(motionTime(1.1, style, motion))
    }
  })
})
