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

import { neonColors as neon } from '../../skins/neonColors'
import type { C4Type } from '../../types'
import { symbol, type CardIllustration } from '../illustration'
import { city } from './scene'
import { box, paint, line, glow, grad, shadow, type Ctx } from '../ink'

// The same type colour carries through to outgoing wires and protocol labels.
const nightInk = { app: '#4cf6ff', system: '#ff6cc5', store: '#aa93ff', actor: '#ffc357', component: '#70f4b4' }
const dayInk = { app: '#13649e', system: '#b21069', store: '#5841b2', actor: '#9b4309', component: '#096450' }
function routeInk(type: C4Type, dark: boolean) {
  return (dark ? nightInk : dayInk)[type]
}

const { paper, ink, yellow, cyan, ceramic } = neon
export function plateColors(type: C4Type, dark: boolean) {
  const top = type === 'system' ? '#552048' : type === 'store' ? '#272051' : '#122c46'
  return dark ? [top, '#0d1028'] : ['#ffffff', '#f1edff']
}

function platePath(w: number, h: number, cut: number) {
  const r = Math.min(cut, w * .15, h * .2)
  return new Path2D(`M0 ${r}L${r} 0H${w - r - 24}l7 6H${w}V${h - r}l-${r} ${r}H24l-7 -6H0Z`)
}

/** A painted kerb, with the hatching confined to its ends so there is room
 * for the editor's title, technology badge and resize handles. */
function stripes(c: Ctx, x: number, y: number, ink: string, count: number) {
  for (let i = 0; i < count; i++, x += 6) line(c, [x, y, x + 3, y - 5], ink, 2.6)
}

export const artwork: CardIllustration = {
  kind: 'cyberpunk',
  motion: (_, dark) => ({
    rim: '#ffffff', glow: 10, trail: true, byType: dark ? nightInk : dayInk,
    scenery: { kind: 'stars', color: dark ? '#71f8ff' : '#fa279b' },
    rate: { electric: 1.2, 'neon-dash': 1.2, 'energy-beam': 1.15 },
  }),
  light: {
    bg: '#deeff5', grid: '#aac9d7', line: dayInk.app, label: '#14364a',
    paper: neon.sunrise.lit, group: ceramic.roof, accent: '#a40037', signal: ceramic.seam,
  },
  dark: {
    bg: paper, grid: neon.grid, line: cyan, label: '#bcf2ff',
    paper: neon.panel, group: ink, accent: yellow, signal: cyan,
  },
  title: 'Refinery, Inter',
  titleSize: 27,
  groupSize: 17,
  radius: 3,
  labelRadius: 1,
  expandInset: { right: 15, top: 26 },
  scene: city,
  connectionInk: routeInk,
  accentHub: true,
  texture(c, w, h, color) {
    for (let y = 12; y < h - 10; y += 4) line(c, [8, y, w - 8, y], color + '0c', 0.8)
  },
  face(type, dark) {
    const accent = routeInk(type, dark)
    return { text: dark ? '#f4fbff' : '#181737', sub: accent, accent }
  },
  icon(c, id, x, y, s, dark, color) {
    symbol(c, id, x, y, s, color, dark)
  },
  plate(c, type, w, h, dark, fast, hub) {
    const color = routeInk(type, dark)
    const shape = platePath(w, h, 16)
    if (!fast) shadow(c, color + (dark ? '88' : '4d'), 15, 1)
    paint(c, shape, grad(c, 0, h, ...plateColors(type, dark)), color, 2.25)
    shadow(c)
    if (w < 76 || h < 52) return
    c.save()
    c.clip(shape)
    if (!fast) glow(c, w / 2, h * 0.18, h * 0.55, color + (dark ? '33' : '17'))
    for (let j = 0; j < 13; j++) line(c, [w - 19 - j * 4, h - 7, w - 13 - j * 4, h - 14], color + 'c4', 2)
    c.restore()
    c.save()
    c.translate(5, 5)
    c.scale((w - 10) / w, (h - 10) / h)
    paint(c, shape, null, color + '6b', 0.83)
    c.restore()
    line(c, [0, 38, 0, 16, 16, 0, 58, 0], color, 3.6)
    line(c, [w - 44, h, w - 16, h, w, h - 16, w, h - 41], color, 3.6)
    if (hub) box(c, w - 40, 11, 27, 9, 1, paper)
    for (let i = 0; i < 3; i++) {
      box(c, w - 37 + i * 8, 14, 5, 3, 0, hub ? yellow : color + (i === 2 ? '44' : 'dd'))
    }
  },
  group(c, a, dark, p) {
    const { w, h } = a.geom
    const edge = a.state.selected ? p.accent : a.stroke
    const width = (a.strokeWidth || 1) + (a.state.selected ? 1 : 0)
    const shape = platePath(w, h, 18)
    if (a.fillAlpha > 0) {
      c.save()
      c.globalAlpha *= a.fillAlpha
      paint(c, shape, a.customColors ? a.fill : dark
        ? grad(c, 0, h, '#092633dc', '#051723c9', '#0c2a37e5')
        : grad(c, 0, h, '#f2fbffdb', '#d5ebf4cb', '#bcdde9e6'))
      c.restore()
    }
    paint(c, shape, null, edge, width)
    if (w < 100 || h < 50) return
    const rail = a.customColors || a.state.selected ? edge : dark ? cyan : ceramic.roof
    line(c, [0, 48, 0, 18, 18, 0, 67, 0], rail, width + 2)
    line(c, [w - 68, h, w - 18, h, w, h - 18, w, h - 47], rail, width + 2)
    if (!a.customColors && w >= 150) {
      line(c, [w - 69, h - 1, w - 22, h - 1, w - 12, h - 11, w - 59, h - 11], null, 0, paper)
      stripes(c, w - 58, h - 3.5, yellow, 6)
      for (let i = 0; i < 3; i++) box(c, w - 31 + 8 * i, 10, 5, 2.7, 0, i === 2 ? neon.red : rail)
    }
  },
}
