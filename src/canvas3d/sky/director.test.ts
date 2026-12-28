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

/** Play until the director has nothing left to move; returns the seconds. */
function settle(director: ReturnType<typeof createDirector>, theme: number, dark = false) {
  for (let t = 0; t < 20; t += 1 / 60) {
    const now = director.advance(theme, dark, 1 / 60, false, false)
    if (!now.waving && now.build >= 1.3) return t
  }
  return Infinity
}

describe('the director of the sky', () => {
  it('keeps the paper and blue finishes when a wave changes the hour', () => {
    for (const [theme, surface] of [[3, 'sketch'], [4, 'atlas']] as const) {
      const director = createDirector(theme, false, false)
      const change = director.advance(theme, true, 1 / 60, false, false)
      expect(change.mood.levels).toMatchObject({ [surface]: 1, retro: 0, stars: 0 })
      expect(change.next.levels).toMatchObject({ [surface]: 1, night: 1, stars: 1 })
      expect(Number.isFinite(settle(director, theme, true))).toBe(true)
    }
  })

  it('builds the city once, then rests', () => {
    const director = createDirector(0, false, true)
    expect(director.advance(0, false, 1 / 60, false, false).build).toBeLessThan(0.05)
    expect(settle(director, 0)).toBeCloseTo(3.3, 0)
  })

  it('sends one wave per change of theme or of light, from the old look to the new', () => {
    const director = createDirector(0, false, false)
    const first = director.advance(1, false, 1 / 60, false, false)
    expect(first).toMatchObject({ started: true, waving: true, theme: 1, previous: 0 })
    const later = director.advance(1, false, 1 / 2, false, false)
    expect(later.started).toBe(false)
    expect(later.wave).toBeGreaterThan(first.wave)
    settle(director, 1)
    expect(director.advance(1, true, 1 / 60, false, false)).toMatchObject({ started: true, evening: [0, 1] })
  })

  it('lets a wave finish before the next choice, and ends on the last one', () => {
    const director = createDirector(0, false, false)
    director.advance(1, false, 1 / 60, false, false)
    expect(director.advance(2, false, 1 / 60, false, false)).toMatchObject({ started: false, theme: 1 })
    settle(director, 2)
    expect(director.advance(2, false, 1 / 60, false, false)).toMatchObject({ waving: false, theme: 2 })
  })

  it('jumps under reduced motion', () => {
    const director = createDirector(0, false, true)
    expect(director.advance(2, true, 0, true, false)).toMatchObject({ waving: false, theme: 2, previous: 2, flash: 0, veil: 0 })
  })
})
