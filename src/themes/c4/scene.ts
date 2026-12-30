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

import { type Ctx, box, line, grad, oval, tau, random } from '../ink'

export function blueprint(c: Ctx, w: number, h: number, dark: boolean, mini: boolean, grid = true) {
  const col = dark ? '#7acbff' : '#3e8bcd'
  const step = mini ? 14 : 28
  box(
    c,
    0,
    0,
    w,
    h,
    0,
    grad(c, 0, h, ...(dark ? ['#051a3d', '#0a356c', '#092550'] : ['#d3eaff', '#f9fcff', '#d6ebff'])),
  )
  if (grid) {
    for (let x = 0; x < w; x += step) line(c, [x, 0, x, h], col + (x % (step * 5) === 0 ? '3b' : '19'), 1)
    for (let y = 0; y < h; y += step) line(c, [0, y, w, y], col + (y % (step * 5) === 0 ? '3b' : '19'), 1)
  }
  const rng = random(41)
  c.save()
  c.translate(0, h)
  const u = mini ? h / 175 : Math.min(h / 570, w / 925, 1.7)
  c.scale(u, u)
  for (let x = -4; x <= w / u; ) {
    const b = 22 + Math.floor(rng() * 33)
    const height = (mini ? 32 : 64) + Math.pow((2 * x * u) / w - 1, 4) * (mini ? 21 : 220) + rng() * (mini ? 60 : 128)
    const a = mini ? 0.86 : Math.min(1, Math.pow(Math.abs((x * u) / w - 0.5) * 2, 5))
    c.globalAlpha = 0.94 * a
    const pen = col + 'bd'
    box(c, x, -height, b, height, 0, col + '10', pen)
    for (let j = 5; j < height; j += 7) line(c, [x, -j, x + b, -j], pen, 0.55)
    for (let j = 5; j < b; j += 7) line(c, [x + j, -height, x + j, 0], pen, 0.55)
    line(c, [x + b * 0.5, -height - 39, x + b * 0.5, -height], pen)
    box(c, x + b * 0.25, -height - 14, b * 0.5, 14, 0, null, pen)
    if (rng() > 0.5) {
      line(c, [x, -height, x + b, 0, x + b, -height, x, 0], pen, 0.6)
      line(c, [x - 3, -height - 26, x + b + 4, -height - 26], pen, 0.74)
      for (const left of [x, x + b]) line(c, [left, -height - 33, left, -height - 19], pen, 0.8)
    }
    x += b + 3
  }
  c.restore()
  if (!mini) {
    c.save()
    c.translate(w * 0.9, h * 0.199)
    c.rotate(-0.31)
    const r = Math.min(w * 0.1, h * 0.159)
    for (const scale of [0.32, 0.47, 0.79, 0.85, 1, 1.32]) oval(c, 0, 0, r * scale, r * scale, null, col + '4d', 0.9)
    for (let j = 0; j < 100; j++) {
      c.rotate(tau / 100)
      line(c, [0, r * 0.85, 0, r * (j % 5 ? 0.9 : 0.96)], col + '78', 0.9)
      if (j % 25 === 0) line(c, [0, 0, 0, r * 1.57], col + '88', 1)
    }
    c.restore()
    for (let j = 0; j < w; j += 12) {
      const m = j % 60 ? 4 : 10
      line(c, [j, 0, j, m], col + '88', 1)
    }
  }
}
