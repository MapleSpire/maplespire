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

import { type Ctx, grad, random } from '../ink'

export function retro(c: Ctx, width: number, height: number, dark: boolean, mini: boolean) {
  const rng = random(117)
  const p = mini ? 0.49 : Math.max(2, Math.round(height / 214))
  const w = Math.ceil(width / p),
    h = Math.ceil(height / p)
  const sky = dark ? ['#151246', '#39226c', '#c15387', '#ffad84'] : ['#69bdf5', '#9adffb', '#ffedb2', '#fff2d6']
  c.save()
  c.scale(p, p)
  const rect = (x: number, y: number, b: number, d: number, col: string | CanvasGradient) => {
    c.fillStyle = col
    c.fillRect(Math.round(x), Math.round(y), Math.ceil(b), Math.ceil(d))
  }
  rect(0, 0, w, h, grad(c, 0, h, ...sky))
  const sunX = w * (mini ? 0.56 : 0.12),
    sunY = h * (mini ? 0.38 : 0.22),
    r = h * (mini ? 0.19 : 0.067)
  for (let j = -Math.floor(r); j <= r; j++) {
    const span = Math.round(Math.sqrt(r * r - j * j))
    rect(sunX - span, sunY + j, span * 2, 1, dark ? '#fff7db' : j < -r * 0.4 ? '#fff497' : '#ffcf4a')
  }
  if (dark)
    for (let j = 0; j < 110; j++) {
      const x = rng() * w,
        y = rng() * h * 0.7
      rect(x, y, 1, 1, '#fff8dd')
      if (j % 11 === 0) {
        rect(x - 1, y, 3, 1, '#fffdd3')
        rect(x, y - 1, 1, 3, '#fffdd3')
      }
    }
  for (let i = 0; i < (mini ? 5 : 17); i++) {
    const x = rng() * w - 24,
      y = h * (0.07 + rng() * 0.55)
    const cloud = dark ? '#9977b8' : '#fffaee'
    const col = dark ? '#754ea0' : '#daeffe'
    rect(x, y, 33, 3, cloud)
    rect(x + 6, y - 3, 12, 4, cloud)
    rect(x + 11, y - 5, 6, 2, cloud)
    rect(x + 16, y - 4, 10, 6, cloud)
    rect(x + 18, y - 7, 5, 3, cloud)
    rect(x + 3, y + 2, 27, 2, col)
    rect(x + 7, y + 4, 16, 1, col)
    rect(x + 36, y + 2, 3, 1, cloud)
  }
  const ranges = dark ? ['#7453ae', '#55438e', '#332c70', '#1e1c53'] : ['#8ecfdf', '#76b8cc', '#4e9e9b', '#277b74']
  for (let i = 0; i < 4; i++) {
    let off = 0
    for (let x = 0; x < w; x++) {
      off = 0.81 * off + rng() * 1.6 - 0.8
      const z = x / 23 + i * 7
      const Y = (0.53 + i * 0.109 + 0.073 * Math.sin(z) + 0.029 * Math.sin(z * 2.76) + 0.06 * Math.cos(z * 0.7)) * h
      const y = Y + off
      rect(x, y, 1, h, ranges[i])
      if (i < 2 && Math.sin(z) < -0.68) rect(x, y, 1, 1 + (-Math.sin(z) - 0.68) * 11, dark ? '#ba9bd6' : '#e4fff4')
      if (i > 1 && rng() < 0.18)
        for (let t = 0; t < 7; t++)
          rect(x - Math.floor(t * 0.55), y - 6 + t, 1 + 2 * Math.floor(t * 0.55), 2, ranges[i])
    }
  }
  // Pixel pine groves and a grassy platform.
  for (let i = 0; i < 37; i++) {
    const x = rng() * w,
      y = h - rng() * 9,
      scale = 1 + Math.floor(rng() * 3)
    const pine = dark ? '#17173f' : '#20635b'
    rect(x - 1, y - 11 * scale, 2, 12 * scale, pine)
    for (let t = 0; t < 15; t++) {
      const rad = Math.floor((t % 5) * 0.52 + t * 0.25) * scale
      rect(x - rad, y - 17 * scale + t * scale, rad * 2 + 1, scale, pine)
      if (t % 5 === 0) rect(x - rad, y - 17 * scale + t * scale, rad + 1, 1, dark ? '#646699' : '#5ad978')
    }
  }
  rect(0, h - 10, w, 10, dark ? '#281941' : '#693f53')
  rect(0, h - 10, w, 3, dark ? '#5958af' : '#7ddd5a')
  rect(0, h - 10, w, 1, dark ? '#b9a6ec' : '#dbfe78')
  for (let i = 0; i < w; i += 2) rect(i, h - 7, 2, rng() * 3, dark ? '#474681' : '#45a659')
  if (!mini) {
    for (const x of [9, 23, w - 14, w - 32]) {
      rect(x, h - 14, 1, 4, '#246453')
      rect(x - 1, h - 15, 3, 3, '#ff6651')
      rect(x, h - 14, 1, 1, '#ffdb69')
    }
    const fade = c.createLinearGradient(0, 0, w, 0)
    const color = dark ? '#201b50' : '#cff5ff'
    for (const [t, a] of [
      [0, '00'],
      [0.29, 'a9'],
      [0.5, 'ea'],
      [0.71, 'a9'],
      [1, '00'],
    ] as const)
      fade.addColorStop(t, color + a)
    rect(0, 0, w, h, fade)
  }
  c.restore()
}
