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
import { studio } from './scene'
import { type Ctx, box, paint, grad, oval, shadow } from '../ink'

export const accents = {
  web: '#477bdd', mobile: '#9160d1', api: '#fa6a30', sql: '#0b9a8c', worker: '#ec9a22',
  actor: '#df6c52', system: '#477bdd', component: '#9160d1',
}
function enamel(c: Ctx, id: Glyph, x: number, y: number, s: number, dark: boolean) {
  c.save()
  c.translate(x, y)
  c.scale(s / 64, s / 64)
  const main = accents[id]
  const [light, deep] = {
    web: ['#92c5ff', '#2242ac'],
    mobile: ['#d1aaff', '#503096'],
    api: ['#ffc17c', '#bf3815'],
    sql: ['#74f4da', '#04635e'],
    worker: ['#ffdd70', '#bf5217'],
    actor: ['#ffbe92', '#a32d36'],
    system: ['#97cfff', '#2242ac'],
    component: ['#dbbbff', '#503096'],
  }[id]
  const face = grad(c, -24, 45, light, main, deep)
  const rim = '#ffffffac'
  shadow(c, deep + '52', 9, 6)
  if (id === 'actor') {
    paint(c, 'M-27 24Q-26 4 0 4T27 24Q27 30 20 30H-20Q-27 30-27 24Z', deep)
    shadow(c)
    paint(c, 'M-27 21Q-26 1 0 1T27 21Q27 27 20 27H-20Q-27 27-27 21Z', grad(c, 1, 28, light, main), rim, 1.4)
    oval(c, 0, -11, 16, 16, deep)
    oval(c, 0, -14, 16, 16, grad(c, -30, 32, '#ffe3cc', light, main), rim, 1.4)
  } else if (id === 'system') {
    paint(c, 'M0 -30L27 -16V15L0 31L-27 15V-16Z', deep)
    shadow(c)
    paint(c, 'M-27 -16L0 -30L27 -16L0 -1Z', grad(c, -30, 30, '#e4f6ff', light), rim, 1.3)
    paint(c, 'M-27 -16L0 -1V28L-27 13Z', grad(c, -16, 44, light, main), rim, 1.3)
    paint(c, 'M27 -16L0 -1V28L27 13Z', grad(c, -16, 44, main, deep), rim, 1.3)
  } else if (id === 'component') {
    box(c, -18, -25, 46, 55, 7, deep)
    shadow(c)
    box(c, -18, -28, 46, 55, 7, face, rim, 1.4)
    for (const dy of [-17, 5]) box(c, -29, dy, 25, 12, 3, '#f3eaff', rim, 1.4)
  } else if (id === 'web') {
    box(c, -31, -24, 62, 49, 8, deep)
    shadow(c)
    box(c, -31, -27, 62, 49, 8, face, rim, 1)
    box(c, -26, -14, 52, 31, 4, grad(c, -14, 32, '#ffffff', '#c8ddff'))
    for (let i = 0; i < 3; i++) oval(c, -23 + i * 6, -20, 1.89, 1.89, '#fcffff')
    box(c, -21, -9, 13, 21, 2, main)
    for (let i = 0; i < 3; i++) box(c, -3, -9 + i * 7, i === 2 ? 13 : 23, 3, 1.5, i === 0 ? deep : light)
  } else if (id === 'mobile') {
    box(c, -18, -29, 36, 61, 8, deep)
    shadow(c)
    box(c, -18, -32, 36, 61, 8, face, rim, 1.2)
    box(c, -14, -27, 28, 52, 5, grad(c, -27, 51, '#ebe1ff', '#fcfbff'))
    box(c, -6, -26, 12, 3, 2, deep)
    box(c, -10, -16, 20, 15, 4, face)
    for (let i = 0; i < 2; i++) box(c, -9, 3 + 6 * i, 18 - i * 6, 3, 2, light)
    box(c, -6, 20, 12, 2.5, 1.5, main)
  } else if (id === 'api') {
    const code = 'M-15 -13L-30 0L-15 13M7 -20L-7 20M15 -13L30 0L15 13'
    c.translate(0, 2)
    paint(c, code, null, deep, 9)
    c.translate(0, -3)
    shadow(c)
    paint(c, code, null, dark ? '#fffcef' : main, 8)
  } else if (id === 'sql') {
    for (const yy of [10, -4, -18]) {
      c.save()
      c.translate(0, yy)
      paint(c, 'M-25 -2V10C-25 23 25 23 25 10V-2Z', face, deep, 1.3)
      shadow(c)
      oval(c, 0, -2, 25, 9, yy === -18 ? grad(c, -10, 16, '#d8ffed', light) : deep, rim, 1)
      oval(c, 16, 9, 2.3, 2.3, '#edffee')
      box(c, -16, 7, 5, 7, 2, '#ffffff36')
      c.restore()
      shadow(c)
    }
  } else {
    for (const [yy, fill] of [
      [14, deep],
      [1, main],
      [-12, light],
    ] as const) {
      c.save()
      c.translate(0, yy)
      paint(
        c,
        'M-30 -1Q-31 -3 -25 -6L-3 -17Q0 -19 4 -17L26 -6Q31 -4 30 -1V3Q30 6 25 8L4 18Q0 20 -4 18L-26 8Q-30 6 -30 3Z',
        fill,
      )
      shadow(c)
      paint(
        c,
        'M-27 -5L-4 -17Q0 -19 4 -17L27 -5Q33 -2 27 1L4 13Q0 15 -4 13L-27 1Q-33 -2 -27 -5Z',
        grad(c, -18, 32, '#ffe59b', fill),
        rim,
        1,
      )
      c.restore()
      shadow(c)
    }
  }
  c.restore()
}

export const artwork: CardIllustration = {
  kind: 'studio',
  motion: () => ({ rim: '#ffffff', glow: 6, trail: true }),
  light: {
    bg: '#f4f3ef',
    grid: '#d6d3d0',
    line: '#65697d',
    label: '#464b5f',
    paper: '#ffffff',
    group: '#414453',
    accent: '#d8541f',
    signal: '#fe7634',
  },
  dark: {
    bg: '#1e2027',
    grid: '#3c3f4b',
    line: '#b6b8ca',
    label: '#f1f4ff',
    paper: '#282935',
    group: '#dcddea',
    accent: '#ff9d68',
    signal: '#fe7634',
  },
  title: 'Inter',
  titleSize: 22,
  groupSize: 14,
  radius: 17,
  scene: studio,
  labelRadius: 13,
  icon: enamel,
  plateIcon: (w, h) => ({ x: w / 2, y: h * 0.31, size: Math.min(w * 0.46, h * 0.405, 92) }),
  face(type, dark) {
    if (type === 'system') return { text: '#271406', sub: '#271406', accent: '#371b0c' }
    return {
      text: dark ? '#fffdfc' : '#252733',
      sub: dark ? '#cccbd7' : '#66636a',
      accent: dark ? '#ff9d68' : '#c54b1c',
    }
  },
  plate(c, type, w, h, dark, fast) {
    const hot = type === 'system',
      r = Math.min(21, w * 0.11, h * 0.16)
    const fill = hot
      ? grad(c, 0, h, '#ff9455', '#f7723a', '#e45725')
      : dark
        ? grad(c, 0, h, '#393c47', '#292a33')
        : grad(c, 0, h, '#ffffff', '#fcfbf8')
    const pen = hot ? '#9e3612' : dark ? '#090a11' : '#c6c4c0'
    if (!fast) shadow(c, dark ? '#00000066' : '#42342a24', 17, 10, 1)
    box(c, 0, 3, w, h, r, hot ? '#bd4210' : dark ? '#161619' : '#e1deda', pen, 1.1)
    shadow(c)
    box(c, 0, 0, w, h, r, fill, hot ? '#e85f1b' : dark ? '#50505d' : '#d8d5cf', 1.1)
    box(c, 1, 1, w - 2, h - 2, r - 1, null, hot ? '#ffb385' : dark ? '#50515a' : 'white', 1.25)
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
            ? '#29395763'
            : '#fbfdff88'
    const width = (a.strokeWidth || 1.5) + (a.state.selected ? 1 : 0)
    c.globalAlpha = a.fillAlpha
    box(c, 0, 0, w, h, 23, fill)
    c.globalAlpha = 1
    c.setLineDash([5, 5])
    box(c, 0, 0, w, h, 23, null, a.customColors || a.state.selected ? stroke : stroke + '7e', width)
  },
}
