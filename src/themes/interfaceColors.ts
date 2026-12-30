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

import { ensureContrast, isDark, mixColors, parseColor, rgbaStr, withAlpha } from '../lib/colorMath'
import type { SkinConfig } from '../skins/types'
import { canvasVariant } from './registry'

// Never forward plugin strings to the page as CSS. Only combine bounded, opaque
// RGB channels, even for a community look with a single light or dark variant.
function color(value: string, fallback: string): string {
  const c = typeof value === 'string' && parseColor(value)
  if (!c || c.a === 0 || ![c.r, c.g, c.b].every((n) => n >= 0 && n <= 255)) return fallback
  return rgbaStr({ ...c, a: 1 })
}

/** Use the same palette as the diagram. The app still owns the appearance,
 * semantic states (warning, error, success) and the names of every CSS token. */
export function interfaceColors(skin: SkinConfig, mode: 'light' | 'dark') {
  const canvas = canvasVariant(skin)
  const look = canvas?.[mode] ?? skin
  const dark = mode === 'dark'
  const ink = dark ? '#ffffff' : '#000000'
  const base = dark ? '#11121a' : '#ffffff'
  const canvasBg = color(look.canvas.bg, base)
  const bg = isDark(canvasBg) === dark ? canvasBg : mixColors(base, canvasBg, 0.08)
  const accentSeed = color(look.connections.highlight, dark ? '#e89456' : '#b85e26')
  const paper = canvas?.art?.[mode].paper ?? mixColors(mixColors(base, bg, 0.32), accentSeed, dark ? 0.07 : 0.02)
  const fg = ensureContrast(mixColors(color(look.groups.label, ink), ink, 0.4), paper, 10)
  const tone = (amount: number) => mixColors(paper, fg, amount)
  const tray = tone(0.05)
  const subtle = ensureContrast(tone(0.48), tray)
  const muted = ensureContrast(tone(0.59), tray, 5)
  const secondary = tone(0.78)
  const accent = ensureContrast(accentSeed, tray)
  const hover = mixColors(accent, ink, 0.13)
  const active = mixColors(accent, ink, 0.25)
  const accentText = dark ? '#0c0d14' : '#ffffff'
  const glow = `0 0 0 3px ${withAlpha(accent, dark ? 0.28 : 0.18)}`

  return {
    '--color-app': bg,
    '--color-canvas': bg,
    '--color-canvas-grid': color(look.canvas.grid, tone(0.16)),
    '--color-sidebar': paper,
    '--color-toolbar': paper,
    '--color-dropdown': paper,
    '--color-panel': tray,
    '--color-surface-50': dark ? mixColors(paper, '#000000', 0.16) : tone(0.03),
    '--color-surface-100': paper,
    '--color-surface-200': tray,
    '--color-surface-300': tone(0.09),
    '--color-surface-400': tone(0.15),
    '--color-surface-hover': mixColors(paper, accent, dark ? 0.11 : 0.06),
    '--segment-pill': dark ? tone(0.14) : paper,
    '--color-fg': fg,
    '--color-fg-strong': tone(0.9),
    '--color-fg-secondary': secondary,
    '--color-fg-muted': muted,
    '--color-fg-subtle': subtle,
    '--color-fg-inverse': base,
    '--color-text-primary': fg,
    '--color-text-secondary': secondary,
    '--color-text-tertiary': subtle,
    '--color-text-inverse': base,
    '--color-line': tone(0.1),
    '--color-line-strong': tone(0.17),
    '--color-line-soft': tone(0.07),
    '--color-line-focus': accent,
    '--color-border-default': tone(0.1),
    '--color-border-light': tone(0.17),
    '--color-border-focus': accent,
    '--color-accent': accent,
    '--color-accent-hover': hover,
    '--color-accent-active': active,
    '--color-accent-subtle': mixColors(paper, accent, dark ? 0.11 : 0.08),
    '--color-accent-text': accentText,
    '--color-inverse': fg,
    '--color-inverse-hover': tone(0.9),
    '--color-on-inverse': base,
    '--color-modal-backdrop': withAlpha(dark ? '#000000' : fg, dark ? 0.55 : 0.42),
    '--color-switch-thumb': dark ? fg : base,
    '--color-c4-actor': secondary,
    '--color-c4-system': mixColors(secondary, accent, 0.35),
    '--color-c4-app': accent,
    '--color-c4-store': secondary,
    '--color-c4-component': muted,
    '--color-connection': muted,
    '--color-connection-highlight': accent,
    '--shadow-glow': glow,
    '--shadow-glow-blue': glow,
  }
}
