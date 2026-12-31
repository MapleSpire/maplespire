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

import { type Ctx, box, paint, line, glow, grad, oval, tau, random } from '../ink'

// A repeatable pencil contour. A second pass uses different pressure and offsets.
export function inkBox(x: number, y: number, w: number, h: number, r = 6, k = 1) {
  const p = new Path2D()
  p.moveTo(x + r, y)
  p.bezierCurveTo(x + w * 0.32, y - 1.7 * k, x + w * 0.72, y + k, x + w - r, y - 0.6 * k)
  p.quadraticCurveTo(x + w + 1.2 * k, y - k, x + w, y + r)
  p.bezierCurveTo(x + w - k, y + h * 0.33, x + w + 1.3 * k, y + h * 0.78, x + w, y + h - r)
  p.quadraticCurveTo(x + w, y + h + 1.8 * k, x + w - r, y + h)
  p.bezierCurveTo(x + w * 0.65, y + h - k, x + w * 0.21, y + h + 1.8 * k, x + r, y + h)
  p.quadraticCurveTo(x - 1.7 * k, y + h, x, y + h - r)
  p.quadraticCurveTo(x + k, y + h * 0.5, x - 0.4 * k, y + r)
  p.quadraticCurveTo(x - 1.2 * k, y - 1.1 * k, x + r, y)
  p.closePath()
  return p
}
export const leafOutline = [
  [0, -10], [2, -5], [4, -6], [3, -1], [7, -5], [7, -2], [10, -2], [8, 1], [9, 2], [4, 4], [5, 6],
  [0, 5], [-5, 6], [-4, 4], [-10, 1], [-8, 0], [-10, -3], [-7, -2], [-6, -5], [-3, -2], [-4, -7], [-2, -5],
]
const contour = 'M' + leafOutline.map(v => v.join(' ')).join('L') + 'Z'

export function leaf(c: Ctx, x: number, y: number, a: number, s: number, fill: string, ink: string) {
  c.save()
  c.translate(x, y)
  c.rotate(a)
  c.scale(s, s)
  paint(
    c,
    contour,
    fill,
    ink,
    0.68,
  )
  paint(c, 'M.3 -6L0 5Q-.1 9 3 10M0 3L-6 0M0 4L6 0', null, ink, 0.56)
  c.restore()
}

let grain: HTMLCanvasElement
function paper(c: Ctx, w: number, h: number, dark: boolean) {
  if (!grain) {
    grain = document.createElement('canvas')
    grain.width = grain.height = 192
    const gc = grain.getContext('2d')!,
      rng = random(253)
    const img = gc.createImageData(192, 192)
    for (let i = 0; i < img.data.length; i += 4) {
      const v = rng()
      img.data.set([90 + v * 160, 50 + v * 200, 30 + v * 200, Math.floor(rng() * 70)], i)
    }
    gc.putImageData(img, 0, 0)
    for (let j = 0; j < 600; j++) {
      const x = rng() * 192,
        y = rng() * 192
      line(gc, [x, y, x + rng() * 8 - 4, y + 2 * rng() - 1], '#6b3b1b25', rng() * 0.8)
    }
  }
  c.save()
  c.globalCompositeOperation = dark ? 'soft-light' : 'multiply'
  c.globalAlpha = dark ? 0.7 : 0.51
  c.fillStyle = c.createPattern(grain, 'repeat')!
  c.fillRect(0, 0, w, h)
  c.restore()
}
export function panorama(c: Ctx, w: number, h: number, dark: boolean, mini: boolean = false) {
  const rng = random(420),
    ink = dark ? '#131823' : '#54362a',
    milk = dark ? '#45475a' : '#fff7dc'
  const rust = dark ? '#c4613a' : '#df6429',
    green = dark ? '#27555b' : '#56807a',
    gold = dark ? '#ce813c' : '#efac45'
  const base = dark ? '#252633' : '#fff7e3'
  box(
    c,
    0,
    0,
    w,
    h,
    0,
    grad(c, 0, h, ...(dark ? ['#121824', '#353346', '#93574e'] : ['#ffeaba', '#fff7e3', '#f8d29e'])),
  )
  if (!mini) {
    glow(c, w * 0.5, h * 0.3, Math.max(w * 0.55, h * 0.69), dark ? '#343241ff' : '#fffff4ff')
    glow(c, w * 0.5, h * 0.6, w * 0.51, base + 'cf')
  }
  const u = mini ? h / 310 : Math.min(w / 960, h / 580, 1.7)
  c.save()
  const sunX = mini ? w * 0.65 : w * 0.133,
    sunY = h * (mini ? 0.35 : 0.243),
    rad = (mini ? 65 : 55) * u
  glow(c, sunX, sunY, rad * 3, dark ? '#ffba6550' : '#ffb64555')
  oval(c, sunX, sunY, rad, rad, dark ? '#ffd397' : '#fbb14d')
  if (dark) oval(c, sunX + 0.27 * rad, sunY - 0.18 * rad, 0.9 * rad, 0.91 * rad, '#2a2938')
  if (!mini) {
    for (let j = 0; j < 22; j++) {
      const a = (j * tau) / 22
      const p = rad + 5 + rng() * 4,
        q = p + 3 + rng() * 10
      line(
        c,
        [sunX + p * Math.cos(a), sunY + p * Math.sin(a), sunX + q * Math.cos(a), sunY + q * Math.sin(a)],
        dark ? '#fac57799' : '#c68636aa',
        1,
      )
    }
    for (let i = 0; i < 12; i++) {
      const x = (i % 2 ? 1 - rng() * 0.36 : rng() * 0.36) * w,
        y = h * (0.03 + rng() * 0.38)
      c.save()
      c.translate(x, y)
      c.scale((0.35 + rng() * 0.73) * u, u * 0.73)
      paint(
        c,
        'M-98 8Q-90 -1 -72 0Q-41 -26 -25 -16C-8 -60 34 -51 49 -13Q72 -18 84 1L116 4Q39 10 -98 8',
        dark ? '#987e8038' : '#fffefa94',
        dark ? '#fbd3aa33' : '#b785564d',
        0.9,
      )
      paint(c, 'M-92 11L-6 10M30 14L79 12M61 18l35 -2', null, dark ? '#fbd3aa35' : '#a36e4655', 0.85)
      c.restore()
    }
  }
  c.restore()
  // Layered mountain ridges and the distant town.
  const wash = dark ? ['#474051', '#674856', '#ad6860'] : ['#f4deba', '#efc391', '#db9b67']
  for (let j = 0; j < 3; j++) {
    const step = mini ? w / 26 : 43 * u
    const path = []
    let off = 0
    for (let x = -step; x <= w + step; x += step) {
      off = 0.47 * off + rng() - 0.48
      const y =
        h *
        ((mini ? 0.42 : 0.37) +
          0.136 * j +
          0.19 * Math.sin((x / w) * Math.PI) +
          0.038 * Math.sin(x / u / 52 + j) +
          off * 0.145)
      path.push(x, y)
    }
    line(c, [...path, w + step, h, -step, h], ink + '25', 0.9, wash[j])
    for (let i = 0; i < path.length - 2; i += 2) {
      const [x, y, x2, y2] = path.slice(i, i + 4)
      for (let k = 0; k < 7; k++) {
        const a = rng(),
          cx = x + a * (x2 - x),
          cy = y + a * (y2 - y)
        line(c, [cx, cy, cx - u * 18, cy + u * (12 + rng() * 26)], milk + '69', 0.66)
      }
    }
  }
  function house(x: number, y: number, b: number, ht: number, detail: boolean, spire: boolean) {
    c.save()
    c.translate(x, y)
    const hue = detail
      ? [milk, rust, gold, green, dark ? '#76605c' : '#edac70'][Math.floor(rng() * 5)]
      : dark
        ? '#4c4051'
        : '#c88e61'
    const roof = detail ? (rng() < 0.4 ? rust : green) : dark ? '#423447' : '#b77c57'
    const pen = detail ? ink : ink + '48'
    const lw = detail ? 1.15 : 0.55
    paint(c, inkBox(0, -ht, b, ht, 1, 0.65), hue, pen, lw)
    const top = spire ? -ht - b * 1.53 : -ht - b * (0.24 + rng() * 0.28)
    if (spire || rng() > 0.44) {
      line(c, [-2, -ht, b * 0.52, top, b + 2, -ht + 1], pen, lw, roof)
      line(c, [-4, -ht, b * 0.5, top - 2, b + 4, -ht + 1], pen, lw * 0.6)
      if (spire) {
        line(c, [b * 0.52, top + 3, b * 0.52, top - 16], pen, 1.1)
        oval(c, b * 0.5, -ht + 10, 4, 4, '#ffe3a3', pen, 0.75)
      }
    } else {
      line(c, [-3, -ht, 0, top, b, top - 1, b + 3, -ht], pen, lw, roof)
      line(c, [b * 0.73, top, b * 0.73, top - 10, b * 0.87, top - 10, b * 0.87, top], pen, 0.78, hue)
      line(c, [-4, -ht + 3, b + 4, -ht + 1], pen, 1.2)
    }
    const count = Math.max(1, Math.floor(b / 10))
    for (let i = 0; i < count; i++)
      for (let j = spire ? 22 : 6; j < ht - 6; j += 15) {
        const wx = ((i + 0.5) * b) / count - 2.5,
          wy = -ht + j + rng()
        box(c, wx, wy, 5, 8, 1, dark && rng() < 0.65 ? '#ffcd73' : pen, pen, 0.66)
        if (detail) line(c, [wx - 1, wy + 4, wx + 5, wy + 4], milk, 0.82)
      }
    if (detail) {
      for (let k = 0; k < ht / 4; k++) line(c, [b - 2, -ht + k * 4, b - 5 - rng() * 7, -ht + k * 4 + 6], pen, 0.47)
      line(c, [2, -ht, 1, 0], pen, 0.6)
    }
    c.restore()
  }
  c.save()
  c.translate(0, h * (mini ? 0.81 : 0.87))
  c.scale(u, u)
  for (let x = -1; x < w / u; ) {
    const b = 12 + rng() * 29
    house(x, mini ? 0 : 60 * Math.sin(((x * u) / w) * Math.PI), b, 42 + rng() * 82, false, rng() > 0.94)
    x += b
  }
  c.restore()
  box(c, 0, h * 0.85, w, h * 0.15, 0, grad(c, h * 0.85, h * 0.15, dark ? '#67505a' : '#ffe0a5', green))
  for (let j = 0; j < 70; j++) {
    const x = rng() * w,
      y = (0.85 + rng() * 0.15) * h
    line(c, [x, y, x + 50 * rng() * u, y + u], milk + 'c9', rng() * 1.5)
  }
  function tree(x: number, y: number, H: number, lush: boolean) {
    c.save()
    c.translate(x, y)
    c.scale(H * 0.01, H * 0.01)
    const co = lush ? [green, rust, gold, '#aa4924'][Math.floor(rng() * 4)] : green
    if (lush) {
      const p = []
      for (let j = 0; j < 38; j++) {
        const a = (j * tau) / 38,
          r = 23 + rng() * 7
        p.push(Math.sin(a) * r, Math.cos(a) * r * 1.45 - 60)
      }
      line(c, p, ink, 1.05, co)
      for (let i = 0; i < 80; i++) {
        const a = rng() * tau,
          r = rng() * 25
        const X = r * Math.cos(a),
          Y = -64 + 1.36 * r * Math.sin(a)
        line(c, [X - 2, Y, X, Y + 1.75, X + 1.4, Y - 1], rng() > 0.4 ? ink + '88' : milk + 'aa', 0.82)
      }
    } else {
      for (let i = 0; i < 4; i++) {
        const y = -104 + i * 19,
          w = 11 + i * 4
        line(c, [0, y, w, y + 32, w * 0.5, y + 31, w * 0.72, y + 35, -w, y + 33], ink, 1.12, co)
        for (let j = 0; j < 6; j++) line(c, [2, y + j * 4, 6 + j * 0.95, y + 10 + j * 4], ink, 0.76)
      }
    }
    paint(c, 'M-2 0L0 -73L2 0ZM0 -42L12 -64M0 -31L-14 -59M1 -23L15 -39', ink, ink, 1.28)
    c.restore()
  }
  // Water tower, stair-stepped roofs, cables and foreground trees in the margins.
  for (const sign of [1, -1]) {
    c.save()
    c.translate(sign === 1 ? 0 : w, h)
    c.scale(sign * u, u)
    for (let j = 0; j < 8; j++)
      house(j * 40 - 4, -44 + j * 5, 34 + rng() * 12, 58 + rng() * 105, true, j === 1 && sign === 1)
    if (sign < 0) {
      c.save()
      c.translate(88, -156)
      paint(c, 'M-19 12L-27 73M19 12L27 76M-21 21L23 57M22 23L-24 57M0 12V69', null, ink, 2.3)
      box(c, -26, -43, 52, 56, 2, rust, ink, 1.55)
      for (let i = -24; i < 26; i += 5) line(c, [i, -42, i, 11], ink + '88', 0.85)
      for (const y of [-36, -14, 6]) box(c, -28, y, 56, 3, 1, ink)
      paint(c, 'M-33 -41L1 -65L33 -42Q-2 -38 -33 -41Z', green, ink, 2)
      paint(c, 'M0 -65V-87L-21 -84L0 -76', rust, ink, 1.15)
      c.restore()
    }
    line(c, [0, -94, 160, -50, 325, -12, 380, 18, 0, 22], ink, 1.6, dark ? '#343a44' : '#b4a571')
    for (let i = 0; i < 11; i++) tree(5 + i * 28, -74 + 6.2 * i, 30 + rng() * 90, i % 3 !== 1)
    if (!mini) {
      const ph = Math.min(395, (h * 0.57) / u)
      paint(c, 'M39 0L42 -' + ph + 'h6L48 0Z', ink, ink, 1.5)
      for (let j = 0; j < 2; j++) {
        const Y = -ph + 10 + j * 24
        line(c, [21, Y, 70, Y + 1], ink, 3.5)
        for (const x of [22, 63]) box(c, x, Y - 8, 5, 7, 0.3, green, ink, 1.3)
        paint(
          c,
          'M-35 ' + (Y - 62) + ' Q-5 ' + (Y - 22) + ' 64 ' + (Y - 6) + ' Q150 ' + (Y + 88) + ' 298 ' + (Y + 104),
          null,
          ink,
          1.15,
        )
      }
      tree(6, -5, 188, true)
      tree(84, -3, 113, false)
      tree(168, -3, 72, true)
    }
    c.restore()
  }
  if (!mini) {
    const wash = c.createLinearGradient(0, 0, w, 0)
    const shade = dark ? '#292938' : '#fff6de'
    for (const [t, a] of [
      [0, '00'],
      [0.082, '26'],
      [0.19, 'c8'],
      [0.33, 'ec'],
      [0.66, 'ef'],
      [0.84, 'bc'],
      [0.95, '20'],
      [1, '00'],
    ] as const)
      wash.addColorStop(t, shade + a)
    box(c, 0, 0, w, h, 0, wash)
    c.save()
    c.translate(w * 0.84, h * 0.144)
    c.scale(u * 0.84, u * 0.84)
    for (const [x, y, s] of [
      [0, 0, 1],
      [32, -24, 0.78],
      [65, 4, 0.63],
      [94, -17, 0.45],
      [-49, -31, 0.58],
    ]) {
      c.save()
      c.translate(x, y)
      c.scale(s, s)
      paint(c, 'M-15 -4Q-4 -5 0 1Q6 -8 15 -7Q4 -2 0 4Q-6 -3 -15 -4', dark ? '#f2b789' : ink)
      c.restore()
    }
    c.restore()
  }
  paper(c, w, h, dark)
}
