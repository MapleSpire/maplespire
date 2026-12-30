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

import { type Ctx, box, paint, line, glow, grad, oval, random } from '../ink'

export function city(c: Ctx, w: number, h: number, dark: boolean, mini: boolean) {
  const rng = random(301)
  const night = dark ? '#10102c' : '#c3b9fb'
  const colors = dark
    ? ['#070a20', '#241446', '#6c216d', '#ef4d86', '#1b103e']
    : ['#aca9fa', '#f4cfff', '#ffc3d0', '#ffaf96', '#ac92ee']
  box(c, 0, 0, w, h, 0, grad(c, 0, h, ...colors))
  const unit = mini ? h / 260 : Math.min(w / 1020, h / 600, 1.6)
  const sunX = w * (mini ? 0.58 : 0.81),
    sunY = h * (mini ? 0.44 : 0.207),
    r = unit * (mini ? 76 : 63)
  glow(c, sunX, sunY, r * 2.6, '#f555965e')
  c.save()
  c.clip(oval(c, sunX, sunY, r, r))
  const sun = grad(c, sunY - r, r * 2, '#fff8a6', '#ff8372', '#ff2bad')
  for (let i = 0; i < 24; i++)
    box(c, sunX - r, sunY - r + (i * r) / 12, 2 * r, (r / 12) * Math.min(1, 1.63 - i * 0.063), 0, sun)
  c.restore()
  for (let i = 0; i < 140; i++) {
    const x = rng() * w,
      y = rng() * 0.6 * h
    box(c, x, y, rng() * 2, 1.2, 0, '#fffacfaa')
    if (i % 16 === 0) paint(c, 'M' + x + ' ' + y + 'l-26 7', null, '#ff80d999', 0.7)
  }
  // Distant silhouettes. The towers at the outer edges are the closest ones.
  for (let i = 0; i < 3; i++) {
    const buildings = dark ? ['#542664', '#2d1952', '#0d1034'] : ['#c493d8', '#947ed3', '#50499b']
    const horizon = h * (0.75 + i * 0.046)
    for (let x = -5 * unit; x < w; ) {
      const b = (13 + rng() * 48 + i * 10) * unit,
        edge = Math.abs((x + b * 0.5) / w - 0.5) * 2
      const ht = ((mini ? 24 : 74) + rng() * (mini ? 94 : 115)) * unit + Math.pow(edge, 6) * h * (mini ? 0.1 : 0.45)
      const y = horizon - ht
      const trim = rng() > 0.47 ? '#43deff' : '#ff58be'
      const body = buildings[i],
        win = ['#FC62C5', '#ac93f9', '#36daff', '#ffbb79']
      box(c, x, y, b, ht, 0, body)
      if (rng() < 0.77) box(c, x + b * 0.25, y - b * 0.33, b * 0.66, b * 0.42, 0, body)
      if (rng() < 0.63) {
        line(c, [x + 0.44 * b, y + 1, x + 0.44 * b, y - b * 0.9], body, 2 * unit)
        oval(c, x + 0.44 * b, y - b * 0.9, 1.4, 1.4, '#ff69d4')
      }
      if (i > 0) {
        line(c, [x, y + ht * 0.7, x, y, x + b, y], trim + 'a2', 0.95 * unit)
        const d = unit * (5 + i * 2)
        for (let wy = y + d; wy < horizon; wy += d)
          for (let wx = x + d * 0.5; wx < x + b - d * 0.7; wx += d * 0.92) {
            if (rng() > 0.52)
              box(
                c,
                wx,
                wy,
                d * 0.56,
                i === 2 ? 2.7 : 1.55,
                0,
                win[Math.floor(rng() * 4)] + (rng() < 0.5 ? '5b' : 'bb'),
              )
          }
        if (rng() < 0.75) {
          const xx = x + b * 0.77
          for (let j = 0; j < 3; j++) {
            const yy = y + 6 + ht * j * 0.21
            box(c, xx, yy, b * 0.057, ht * 0.19, 0, trim)
          }
        }
      }
      x += b + unit
    }
  }
  const horizon = h * 0.82
  box(c, 0, horizon, w, h - horizon, 0, grad(c, horizon, h - horizon, dark ? '#331947' : '#7d59bb', night))
  const grid = dark ? '#a453f375' : '#ecc6ff99'
  for (let j = -23; j <= 23; j++) line(c, [w * (0.5 + j * 0.025), horizon, w * (0.5 + j * 0.126), h], grid, 1)
  for (let i = 0; i < 15; i++) {
    const y = horizon + (h - horizon) * (i / 15) ** 2.2
    line(c, [0, y, w, y], grid, 0.86)
  }
  if (!mini) {
    for (let i = 0; i < 7; i++) {
      const x = rng() * w,
        y = h * (0.06 + rng() * 0.55)
      line(c, [x, y, x + 130 * unit, y - 14 * unit], '#ff7db154', 1)
      line(c, [x, y, x + 25 * unit, y - 2.6 * unit], '#ffcef4ca', 2)
    }
    const wash = c.createLinearGradient(0, 0, w, 0)
    const mid = dark ? '#0d102d' : '#e3e8ff'
    for (const [t, a] of [
      [0, '00'],
      [0.086, '64'],
      [0.22, 'de'],
      [0.37, 'f8'],
      [0.63, 'f8'],
      [0.78, 'dc'],
      [0.93, '48'],
      [1, '00'],
    ] as const)
      wash.addColorStop(t, mid + a)
    box(c, 0, 0, w, h, 0, wash)
    c.save()
    c.globalAlpha = dark ? 0.81 : 0.5
    c.clip(oval(c, sunX, sunY, r, r))
    for (let i = 0; i < 24; i++)
      box(c, sunX - r, sunY - r + (i * r) / 12, 2 * r, (r / 12) * Math.min(1, 1.54 - i * 0.064), 0, sun)
    c.restore()
    glow(c, w * 0.48, h * 0.52, h * 0.54, dark ? '#642caf72' : '#d18af548')
  }
}
