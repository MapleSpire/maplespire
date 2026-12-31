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
import { createDirector } from './director'
import type { SkyTheme } from './paints'

/** Play until the director has nothing left to move; returns the seconds. */
function settle(director: ReturnType<typeof createDirector>, theme: SkyTheme, dark = false) {
  for (let t = 0; t < 20; t += 1 / 60) {
    const now = director.advance(theme, dark, 1 / 60, false, false)
    if (!now.waving && now.build >= 1.3) return t
  }
  return Infinity
}

describe('the director of the sky', () => {
  it('changes the hour within Neon City without changing the district or replaying the build', () => {
    const director = createDirector('neon', false, false)
    const dawn = director.advance('neon', false, 0, false, false)
    expect(dawn.sun).toEqual([-21, 5])
    expect(dawn.next.colors.zenith.getHexString()).toBe('6dd5fd')
    const wave = director.advance('neon', true, 0, false, false)
    expect(wave).toMatchObject({ waving: true, previous: 'neon', theme: 'neon', build: 1.3 })
    expect(wave.mood.levels).toMatchObject({ neon: 1, night: 0 })
    expect(wave.next.levels).toMatchObject({ neon: 1, night: 1 })
    expect(settle(director, 'neon', true)).toBeCloseTo(2.3, 1)
    expect(director.advance('neon', true, 0, false, false).sun).toEqual([4, 7])
    expect(director.advance('neon', false, 0, true, false)).toMatchObject({ waving: false, sun: [-21, 5] })
  })

  it('keeps the paper and blue finishes when a wave changes the hour', () => {
    for (const theme of ['sketch', 'atlas'] as const) {
      const director = createDirector(theme, false, false)
      const change = director.advance(theme, true, 1 / 60, false, false)
      expect(change.mood.levels).toMatchObject({ [theme]: 1, retro: 0, stars: 0 })
      expect(change.next.levels).toMatchObject({ [theme]: 1, night: 1, stars: 1 })
      expect(Number.isFinite(settle(director, theme, true))).toBe(true)
    }
  })

  it('builds the city once, then rests', () => {
    const director = createDirector('daylight', false, true)
    expect(director.advance('daylight', false, 1 / 60, false, false).build).toBeLessThan(0.05)
    expect(settle(director, 'daylight')).toBeCloseTo(3.3, 0)
  })

  it('sends one wave per change of theme or of light, from the old look to the new', () => {
    const director = createDirector('daylight', false, false)
    const first = director.advance('neon', false, 1 / 60, false, false)
    expect(first).toMatchObject({ started: true, waving: true, theme: 'neon', previous: 'daylight' })
    const later = director.advance('neon', false, 1 / 2, false, false)
    expect(later.started).toBe(false)
    expect(later.wave).toBeGreaterThan(first.wave)
    settle(director, 'neon')
    expect(director.advance('neon', true, 1 / 60, false, false)).toMatchObject({ started: true, evening: [0, 1] })
  })

  it('lets a wave finish before the next choice, and ends on the last one', () => {
    const director = createDirector('daylight', false, false)
    director.advance('neon', false, 1 / 60, false, false)
    expect(director.advance('retro', false, 1 / 60, false, false)).toMatchObject({ started: false, theme: 'neon' })
    settle(director, 'retro')
    expect(director.advance('retro', false, 1 / 60, false, false)).toMatchObject({ waving: false, theme: 'retro' })
  })

  it('jumps under reduced motion', () => {
    const director = createDirector('daylight', false, true)
    expect(director.advance('retro', true, 0, true, false)).toMatchObject({ waving: false, theme: 'retro', previous: 'retro', flash: 0, veil: 0 })
  })
})
