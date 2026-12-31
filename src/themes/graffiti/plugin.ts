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
import { panorama, inkBox, leaf, leafOutline } from './scene'
import { type Ctx, paint, line, grad, oval, random, shadow } from '../ink'

// Each icon is drawn in a 64-unit square. Card titles remain real, independent text.
function hand(c: Ctx, id: Glyph, x: number, y: number, s: number, dark: boolean) {
  c.save()
  c.translate(x, y)
  c.scale(s / 64, s / 64)
  c.rotate(id === 'api' ? -0.09 : -0.044)
  const ink = '#302621',
    white = '#fff9e8',
    teal = '#48a196',
    deep = '#246667',
    orange = '#f67c38',
    gold = '#ffc95a'
  const pen = (p: string | Path2D, f: string, w = 2.6) => paint(c, p, f, ink, w)
  if (id === 'actor') {
    pen('M-25 24Q-24 3 1 2Q24 3 26 26L-24 28Z', teal)
    pen('M-15 -13Q-16 -30 0 -29Q16 -29 15 -12Q14 3 0 3Q-16 2 -15 -13Z', gold)
    paint(c, 'M-8 -17l1 -1M6 -17l1 -1M-6 -10Q0 -5 6 -11M-16 21l3 -6M-10 21l2 -4', null, ink, 2.2)
  } else if (id === 'system') {
    pen('M-28 -15L-1 -30L28 -16L1 -1Z', gold)
    pen('M-28 -15L1 -1L0 30L-27 15Z', orange)
    pen('M28 -16L1 -1L0 30L27 15Z', teal)
    paint(c, 'M8 19l6 -13M14 16l6 -13M20 13l4 -9', null, deep, 1.7)
  } else if (id === 'component') {
    pen(inkBox(-17, -25, 47, 54, 4), teal)
    pen(inkBox(-20, -29, 46, 53, 4), white)
    for (const cy of [-19, 4]) pen(inkBox(-30, cy, 24, 13, 3), orange)
  } else if (id === 'api') {
    for (const [i, d] of [
      'M-16 -15L-35 1L-16 16L-12 10L-25 1L-11 -10Z',
      'M5 -21L-11 21L-4 22L12 -21Z',
      'M17 -15L37 0L18 16L13 10L27 0L13 -10Z',
    ].entries()) {
      c.save()
      c.translate(1.4, 2.4)
      pen(d, ink)
      c.restore()
      pen(d, i === 1 ? gold : white, 2.5)
    }
    paint(c, 'M-40 -20l-9 -5M-36 -27l-4 -9M43 16l9 4M37 21l6 8', null, ink, 2.2)
  } else if (id === 'web') {
    pen(inkBox(-27, -19, 59, 44, 4), teal)
    pen(inkBox(-31, -24, 59, 44, 4), white)
    pen('M-31 -13L-31 -21Q-31 -25 -26 -24L24 -24Q29 -24 28 -20L28 -13Z', orange, 2.35)
    for (const x of [-25, -20, -15]) oval(c, x, -18.6, 1.4, 1.4, ink)
    paint(c, 'M-24 -5l34 -1M-23 1l18 -.2M-23 7h13', null, deep, 2.5)
    pen('M5 0L27 10L17 12L23 22L17 26L11 16L5 22Z', gold, 2.3)
    paint(c, 'M-31 23L-34 28M-25 24l-3 5M-20 24l-2 3M-15 25l-2 2', null, ink, 1.2)
  } else if (id === 'mobile') {
    c.rotate(0.147)
    pen(inkBox(-14, -28, 35, 60, 7), orange)
    pen(inkBox(-18, -31, 35, 60, 6), white)
    pen(inkBox(-13, -22, 25, 39, 2), teal, 2.15)
    pen('M-8 -4L6 -4L9 10L-10 10ZM-5 -4C-5 -15 4 -15 4 -4', gold, 1.92)
    oval(c, 0, 23, 2.4, 2.4, ink)
    line(c, [-5, -26, 3, -26], ink, 2)
    paint(c, 'M-27 -14l-6 -3M-24 -20l-5 -5M25 -4l5 -5M26 2l7 -1', null, dark ? '#ffb477' : orange, 2.6)
  } else if (id === 'worker') {
    for (const [y, fill] of [
      [14, teal],
      [1, orange],
      [-12, gold],
    ] as const) {
      c.save()
      c.translate(0, y)
      pen('M-30 -1L0 -15L30 -1L30 4L0 17L-30 3Z', deep, 2.36)
      pen('M-30 -1L-1 -16L30 -1L0 13Z', fill, 2.36)
      c.restore()
    }
    paint(c, 'M-17 -13l17 -8 7 3M12 -16l4 2', null, white, 2.6)
    paint(c, 'M-34 12l9 5M-32 19l14 7M26 12l10 -5', null, ink, 1.48)
  } else {
    for (const y of [11, -2, -15]) {
      c.save()
      c.translate(0, y)
      pen('M-25 -4V9C-24 23 25 22 25 9V-4Z', teal)
      paint(c, 'M-23 -2V9Q-22 13 -15 14V0', deep)
      oval(c, 0, -4, 25, 9, y === -15 ? '#96ded1' : deep, ink, 2.45)
      oval(c, 15, 8, 2, 2, gold, ink, 1.15)
      paint(c, 'M-10 8l-.5 4M-5 9v4', null, white, 1.56)
      c.restore()
    }
    paint(c, 'M-17 -20Q-12 -24 2 -24', null, white, 2.25)
  }
  c.restore()
}

export const artwork: CardIllustration = {
  kind: 'graffiti',
  motion: (palette, dark) => ({
    rim: palette.line, glow: 0, trail: false, rate: { lightning: 0.85, sparkle: 0.8 },
    scenery: { kind: 'leaves', colors: ['#cd4f22', '#f0a234', '#d66d2d'], ink: dark ? '#281f1b' : '#87451f', outline: leafOutline },
  }),
  leaf,
  light: {
    bg: '#fff5df',
    grid: '#ecd7b3',
    line: '#47322a',
    label: '#47322a',
    paper: '#fff3cf',
    group: '#45322a',
    accent: '#bc4215',
    signal: '#fb772c',
  },
  dark: {
    bg: '#282738',
    grid: '#514241',
    line: '#ffd696',
    label: '#ffd696',
    paper: '#393038',
    group: '#fce7c4',
    accent: '#ffc473',
    signal: '#fb772c',
  },
  title: 'Caveat, Inter',
  titleSize: 31,
  groupSize: 21,
  radius: 9,
  scene: panorama,
  doubleLine: true,
  icon: hand,
  iconScale: { api: 0.68 },
  face(type, dark) {
    const hot = type === 'system'
    const text = dark && !hot ? '#fce8bf' : '#382620'
    return { text, sub: hot ? text : dark ? '#ffca91' : '#634531', accent: dark ? '#ffc473' : '#b83f14' }
  },
  plate(c, type, w, h, dark, fast) {
    const hot = type === 'system',
      cx = w / 2
    const pen = dark && !hot ? '#fce8bf' : '#382620'
    const paper = hot ? grad(c, 0, h, '#ff9b53', '#fa7437') : dark ? '#37313a' : '#fffbeb'
    const back = dark ? '#0e101d' : '#bb8350'
    const shape = inkBox(0, 0, w, h, 9, 1.45)
    if (!fast) shadow(c, '#3b241f44', 10, 8, 3)
    paint(c, inkBox(5, 6, w, h, 9), back, '#312323', 2.2)
    shadow(c)
    const rng = random(w * 31 + h)
    for (let j = 10; j < w - 1; j += 4 + rng() * 2) line(c, [j, h + 6, j + 9, h - 4], dark ? '#df945399' : '#462521', 1)
    for (let j = 10; j < h - 2; j += 5) line(c, [w - 2, j + 7, w + 5, j], dark ? '#df945399' : '#462521', 1)
    paint(c, shape, paper, pen, 2.45)
    paint(c, inkBox(-1.1, 0.4, w + 1.3, h + 1, 8, -1.6), null, pen + 'd5', 0.96)
    c.save()
    c.clip(shape)
    if (!fast)
      for (let j = 0; j < 600; j++) {
        const x = rng() * w,
          y = rng() * h
        line(c, [x, y, x - 1.8 * rng(), y + 1.1], pen + '12', 0.65)
      }
    for (let i = 0; i < 7; i++) line(c, [w - 34 + i * 4, h - 3, w - 4, h - 32 + i * 4], pen + '66', 0.84)
    c.restore()
    if (hot) {
      for (const side of [-1, 1]) {
        c.save()
        c.translate(cx, 0)
        c.scale(side, 1)
        for (let j = 0; j < 3; j++)
          line(c, [cx - 12 + j * 6, -7 - j * 3, cx + 1 + j * 10, -23 - j], dark ? '#ffb24e' : pen, 2.4)
        c.restore()
      }
    } else {
      c.save()
      c.translate(cx, h < 140 ? 1 : -1)
      c.rotate(type === 'store' ? 0.055 : -0.064)
      const tape = type === 'app' ? '#efbb69' : '#85c2b5'
      line(
        c,
        [-29, -7, 29, -7, 27, -4, 30, -1, 27, 2, 29, 7, -29, 7, -27, 4, -30, 2, -28, -1, -30, -4],
        tape + 'bf',
        0.75,
        tape + 'ce',
      )
      for (let j = -26; j < 27; j += 4) line(c, [j, -6, j - 3, 6], '#ffffff50', 0.65)
      c.restore()
    }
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
            ? '#443c40bc'
            : '#fff4cba3'
    const width = (a.strokeWidth || 1.72) + (a.state.selected ? 1 : 0)
    c.globalAlpha = a.fillAlpha
    const path = inkBox(0, 0, w, h, 14, 2.2)
    paint(c, path, fill)
    c.globalAlpha = 1
    c.setLineDash([10, 6, 5, 6])
    paint(c, path, null, a.customColors || a.state.selected ? stroke : stroke + 'c5', width)
  },
}
