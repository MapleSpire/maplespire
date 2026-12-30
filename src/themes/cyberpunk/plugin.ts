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

import { symbol, type Glyph, type CardIllustration } from '../illustration'
import { city } from './scene'
import { box, paint, line, glow, grad, shadow, type Ctx } from '../ink'

function scanLines(c: Ctx, w: number, h: number, color: string) {
  for (let j = 0; j < h; j += 4) line(c, [0, j, w, j], color + '0c', 0.8)
}

const neonDark = { web: '#4cf6ff', mobile: '#4cf6ff', api: '#ff6cc5', sql: '#aa93ff', worker: '#ffc357' }
const neonDay = { web: '#13649e', mobile: '#13649e', api: '#b21069', sql: '#5841b2', worker: '#9b4309' }
function neonInk(id: Glyph, dark: boolean) {
  const colors = dark ? neonDark : neonDay
  return colors[id === 'system' || id === 'component' || id === 'actor' ? 'web' : id]
}
const clipped = (w: number, h: number, r: number) =>
  'M0 ' + r + 'L' + r + ' 0H' + (w - r - 24) + 'l7 6H' + w + 'V' + (h - r) + 'l-' + r + ' ' + r + 'H24l-7 -6H0Z'
export const artwork: CardIllustration = {
  kind: 'cyberpunk',
  light: {
    bg: '#e6e7ff',
    grid: '#cccfee',
    line: '#23578f',
    label: '#183c70',
    paper: '#f4efff',
    group: '#172852',
    accent: '#b21069',
    signal: '#f01684',
  },
  dark: {
    bg: '#0a0b23',
    grid: '#22284b',
    line: '#4cf6ff',
    label: '#8af7ff',
    paper: '#13112e',
    group: '#d2eaff',
    accent: '#ff6cc5',
    signal: '#55f9ff',
  },
  title: 'Refinery, Inter',
  titleSize: 27,
  groupSize: 16,
  radius: 4,
  expandInset: { right: 15, top: 26 }, // below the three status lights
  scene: city,
  connectionInk: neonInk,
  texture: scanLines,
  face(id, dark) {
    const accent = neonInk(id, dark)
    return { text: dark ? '#f4fbff' : '#181737', sub: accent, accent }
  },
  icon(c, id, x, y, s, dark, ink) {
    symbol(c, id, x, y, s, ink, dark)
  },
  plate(c, id, w, h, dark, fast, _name, wrapped) {
    const cx = w / 2,
      hot = id === 'api'
    const color = neonInk(id, dark)
    const violet = id === 'sql'
    const plate = dark
      ? grad(c, 0, h, hot ? '#552048' : violet ? '#272051' : '#122c46', '#0d1028')
      : grad(c, 0, h, '#ffffff', '#f1edff')
    const shape = new Path2D(clipped(w, h, 16))
    if (!fast) shadow(c, color + (dark ? '88' : '4d'), 15, 1)
    paint(c, shape, plate, color, 2.25)
    shadow(c)
    c.save()
    c.clip(shape)
    glow(c, cx, h * 0.18, h * 0.55, color + (dark ? '33' : '17'))
    if (!fast && !wrapped) scanLines(c, w, h, color)
    for (let j = 0; j < 13; j++) line(c, [w - 19 - j * 4, h - 7, w - 13 - j * 4, h - 14], color + 'c4', 2)
    c.restore()
    c.save()
    c.translate(5, 5)
    c.scale((w - 10) / w, (h - 10) / h)
    paint(c, shape, null, color + '6b', 0.83)
    c.restore()
    paint(c, 'M0 38V16L16 0H58M' + (w - 44) + ' ' + h + 'h28l16 -16v-25', null, color, 3.6)
    for (let i = 0; i < 3; i++) box(c, w - 37 + i * 8, 14, 5, 3, 0, color + (i === 2 ? '44' : 'dd'))
  },
  group(c, a, dark, p) {
    const { w, h } = a.geom
    const edge = a.state.selected ? p.accent : a.stroke
    const fill =
      a.fillAlpha === 0
        ? null
        : a.customColors
          ? a.fill
          : dark
            ? '#161934a3'
            : '#e9eeffb0'
    const width = (a.strokeWidth || 1) + (a.state.selected ? 1 : 0)
    c.globalAlpha = a.fillAlpha
    paint(c, clipped(w, h, 19), fill)
    c.globalAlpha = 1
    paint(c, clipped(w, h, 19), null, a.customColors || a.state.selected ? edge : edge + '91', width)
    paint(c, 'M0 62V19L19 0H67M' + (w - 65) + ' ' + h + 'h46l19 -19v-55', null, edge, width + 1.3)
    for (let i = 0; i < 4; i++) line(c, [w - 54 + i * 7, 10, w - 50 + i * 7, 10], edge, 1.6)
    for (let i = 0; i < 3; i++) line(c, [30 + i * 6, h - 5, 34 + i * 6, h - 10], edge, 1.9)
  },
}
