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

import { type Glyph, type CardIllustration } from '../illustration'
import { retro } from './scene'
import { type Ctx, box, line } from '../ink'

const blue = ['#4e95ff', '#a3d4ff'], violet = ['#ab7aff', '#e7beff'], orange = ['#fd663e', '#ffb55f']
const mint = ['#31c6a2', '#89f3c9'], coral = ['#ef7a59', '#ffd49a']
const frames = { app: blue, store: mint, system: orange, actor: coral, component: violet }
const spriteColors = {
  web: blue, mobile: violet, api: orange, sql: mint, worker: ['#ffbc3f', '#ffe58a'],
  actor: coral, system: blue, component: violet,
}
function pixelBox(c: Ctx, w: number, h: number, p: number, fill: string | null, stroke: string | null, lw = 3) {
  c.save()
  c.lineJoin = 'miter'
  c.lineCap = 'butt'
  line(
    c,
    [
      0,
      2 * p,
      p,
      2 * p,
      p,
      p,
      2 * p,
      p,
      2 * p,
      0,
      w - 2 * p,
      0,
      w - 2 * p,
      p,
      w - p,
      p,
      w - p,
      2 * p,
      w,
      2 * p,
      w,
      h - 2 * p,
      w - p,
      h - 2 * p,
      w - p,
      h - p,
      w - 2 * p,
      h - p,
      w - 2 * p,
      h,
      2 * p,
      h,
      2 * p,
      h - p,
      p,
      h - p,
      p,
      h - 2 * p,
      0,
      h - 2 * p,
      0,
      2 * p,
    ],
    stroke,
    lw,
    fill,
  )
  c.restore()
}
const sprites = {
  actor: [
    '     111111     ',
    '    15555551    ',
    '   1555555551   ',
    '   1551551551   ',
    '   1555555551   ',
    '   1255115521   ',
    '    12255221    ',
    '     111111     ',
    '   1122552211   ',
    '  122225522221  ',
    ' 12222222222221 ',
    ' 12212222221221 ',
    ' 13313333331331 ',
    ' 11111111111111 ',
  ],
  system: [
    '       11       ',
    '     115511     ',
    '   1155555511   ',
    ' 11555555555511 ',
    '1221155555511331',
    '1222211551133331',
    '1222222113333331',
    '1222222113333331',
    '1222222113333331',
    '1222222113333331',
    '1222222113333331',
    ' 11222211333311 ',
    '   1122113311   ',
    '     111111     ',
    '       11       ',
  ],
  component: [
    '   111111111111 ',
    '   1555555555531',
    ' 111111115222231',
    ' 144444415222231',
    ' 111111115222231',
    '   1522222222231',
    '   1522222222231',
    ' 111111115222231',
    ' 144444415222231',
    ' 111111115222231',
    '   1522222222231',
    '   1333333333331',
    '   111111111111 ',
  ],
  web: [
    '1111111111111111',
    '1222222222222221',
    '1343444444444441',
    '1111111111111111',
    '1555555555555521',
    '1555555555555521',
    '1555335555444521',
    '1553333554444521',
    '1533333344444521',
    '1533333444444521',
    '1555555555555521',
    '1222222222222221',
    '1111111111111111',
  ],
  mobile: [
    ' 11111111 ',
    '1555115551',
    '1511111151',
    '1513223151',
    '1513223151',
    '1513333151',
    '1513333151',
    '1513413151',
    '1513413151',
    '1513333151',
    '1513333151',
    '1511111151',
    '1555555551',
    '1222112221',
    ' 11111111 ',
  ],
  api: [
    '         11       ',
    '         11       ',
    '   11   112  11   ',
    '  112   11   211  ',
    ' 112    11    211 ',
    '112    112     211',
    '211    11      112',
    ' 211   11     112 ',
    '  211 112    112  ',
    '   22 11     22   ',
    '      11          ',
    '     112          ',
  ],
  sql: [
    '   11111111   ',
    ' 115555555511 ',
    '15555555555551',
    '13355555555331',
    '12211111111221',
    '12223333334421',
    '12222222222221',
    '11122222222111',
    '12211111111221',
    '12223333334421',
    '12222222222221',
    ' 112222222211 ',
    '   11111111   ',
  ],
  worker: [
    '      1111      ',
    '    11555511    ',
    '  115555555511  ',
    '1155555555555511',
    '1222555555553331',
    ' 11222555533311 ',
    '12 1122223311 31',
    '1222211111133331',
    ' 11222222333311 ',
    '12 1122223311 31',
    '1222211111133331',
    ' 11222222333311 ',
    '   1122223311   ',
    '     111111     ',
  ],
}
function sprite(c: Ctx, id: Glyph, x: number, y: number, s: number, colors: string[]) {
  const lines = sprites[id],
    u = s / 16
  c.save()
  c.translate(x - (u * lines[0].length) / 2, y - (u * lines.length) / 2)
  for (let j = 0; j < lines.length; j++)
    for (let i = 0; i < lines[j].length; i++) {
      const v = Number(lines[j][i])
      if (v) {
        c.fillStyle = colors[v - 1]
        c.fillRect(i * u, j * u, u + 0.24, u + 0.24)
      }
    }
  c.restore()
}

export const artwork: CardIllustration = {
  kind: 'eightbit',
  motion: () => ({
    rim: '#261c40', glow: 0, trail: false, steps: 38,
    scenery: { kind: 'stars', color: '#fffac3' },
  }),
  light: {
    bg: '#a6e4ff',
    grid: '#94d0e7',
    line: '#28224e',
    label: '#28224e',
    paper: '#fffddd',
    group: '#242243',
    accent: '#2a224d',
    signal: '#ffda42',
  },
  dark: {
    bg: '#171947',
    grid: '#33326b',
    line: '#fff794',
    label: '#fff794',
    paper: '#242049',
    group: '#e9ebff',
    accent: '#fff384',
    signal: '#ffda42',
  },
  title: '"Jersey 10", monospace',
  titleSize: 30,
  groupSize: 19,
  radius: 3,
  expandInset: { right: 32, top: 19 }, // beside the square corner stud
  scene: retro,
  pixel: true,
  face(type, dark) {
    const hot = type === 'system'
    return {
      text: hot || !dark ? '#201939' : '#fff9e6',
      sub: hot ? '#201939' : dark ? '#dddcff' : '#413762',
      accent: dark ? '#fff384' : '#502076',
    }
  },
  icon(c, id, x, y, s, dark) {
    // The code glyph consists of strokes alone.
    const pen = id === 'api' && dark ? '#fff384' : '#201939'
    const [main, light] = spriteColors[id]
    sprite(c, id, x, y, s, [pen, main, '#3b53a2', '#ffd364', light])
  },
  plate(c, type, w, h, dark) {
    const hot = type === 'system'
    const pen = '#201939'
    const [main, light] = frames[type]
    const fill = hot ? main : dark ? '#39316a' : '#fff9e6'
    c.save()
    c.translate(4, 6)
    pixelBox(c, w, h, 5, pen, pen, 4)
    c.restore()
    pixelBox(c, w, h, 5, main, pen, 4)
    c.save()
    c.translate(6, 6)
    pixelBox(c, w - 12, h - 12, 3, fill, pen, 2)
    c.restore()
    c.save()
    c.lineCap = 'butt'
    line(c, [10, 4, w - 10, 4], light, 3)
    line(c, [10, h - 4, w - 10, h - 4], pen + '55', 3)
    for (const x of [17, w - 22]) {
      for (const y of [17, h - 21]) box(c, x, y, 5, 5, 0, hot ? '#ffeca2' : main)
    }
    c.restore()
  },
  group(c, a, dark, p) {
    const { w, h } = a.geom
    const stroke = a.state.selected ? p.accent : a.customColors ? a.stroke : p.group
    const fill =
      a.fillAlpha === 0
        ? null
        : a.customColors
          ? a.fill
          : dark
            ? '#26265be0'
            : '#eefaffaa'
    const width = (a.strokeWidth || 3.4) + (a.state.selected ? 1 : 0)
    c.globalAlpha = a.fillAlpha
    const edge = a.customColors || a.state.selected ? stroke : '#242243'
    if (a.fillAlpha === 1) pixelBox(c, w, h, 5, fill, edge, width)
    else {
      pixelBox(c, w, h, 5, fill, null)
      c.globalAlpha = 1
      pixelBox(c, w, h, 5, null, edge, width)
    }
    for (const x of [13, w - 20]) {
      for (const y of [14, h - 18]) box(c, x, y, 7, 7, 0, dark ? '#9191db' : '#4e78ad')
    }
  },
}
