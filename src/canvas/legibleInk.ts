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

import { colorAlpha, contrastRatio, mixColors } from '../canvas3d/palette'

/** `color` as it looks once painted, its transparency blended with what is under it. */
export function painted(color: string, under: string): string {
  const { color: opaque, alpha } = colorAlpha(color)
  return alpha >= 1 ? opaque : mixColors(under, opaque, alpha)
}

const chosen = new Map<string, string>()

/**
 * The first of `inks` that reads on a chip of colour `chip` painted over `under`,
 * else the one that reads best. The order is the theme's preference: a legible
 * theme keeps the ink it asked for.
 */
export function legibleInk(inks: readonly string[], chip: string, under: string, min: number): string {
  const key = `${inks.join('|')}|${chip}|${under}|${min}`
  const known = chosen.get(key)
  if (known !== undefined) return known
  const surface = painted(chip, under)
  let best = inks[0]
  let bestRatio = -1
  for (const ink of inks) {
    const ratio = contrastRatio(ink, surface)
    if (ratio >= min) {
      best = ink
      break
    }
    if (ratio > bestRatio) {
      best = ink
      bestRatio = ratio
    }
  }
  // Keyed by theme colours, a handful per theme; the cap is for a community
  // theme that would feed it an endless series.
  if (chosen.size > 500) chosen.clear()
  chosen.set(key, best)
  return best
}
