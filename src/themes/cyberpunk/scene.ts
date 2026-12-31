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
import { drawNeonSign } from '../../skins/neonSigns'
import { type Ctx, box, paint, line, glow, grad, oval, random, tau } from '../ink'

const { cyan, yellow, red, sunrise } = neon

function sky(c: Ctx, w: number, h: number, dark: boolean, mini: boolean) {
  // The visible stage narrows as either sidebar opens.
  const wide = Math.max(0, Math.min(1, (w / h - 1) * 1.6))
  const x = w * (mini ? .37 : .156 + wide * .115), y = h * (mini ? .32 : .145 + wide * .056)
  const r = Math.min(w * .067, h * (mini ? .17 : .062 + wide * .013))
  if (dark) {
    box(c, 0, 0, w, h, 0, grad(c, 0, h, '#020810', '#06364a', '#0d6174', neon.paper))
    glow(c, x, y + r, r * 4.6, '#ffb01480')
    glow(c, w * .82, h * .32, r * 4.5, '#00edff73')
  } else {
    box(c, 0, 0, w, h, 0, grad(c, 0, h * .76, sunrise.zenith, sunrise.horizon, sunrise.haze, sunrise.shade))
    glow(c, x, y, r * 3.7, sunrise.halo + 'e8')
    oval(c, x, y, r, r, grad(c, y - r, 2 * r, '#fffbb1', '#ffbb75', '#ff545a'))
    oval(c, x, y, r * 1.13, r * 1.13, null, '#fffae3e3', 1.6)
    for (let i = 0; i < 80; i++) {
      const dx = r * Math.cos(tau * i / 80), dy = r * Math.sin(tau * i / 80)
      const length = i % 5 === 0 ? 1.27 : 1.21
      line(c, [x + dx * 1.17, y + dy * 1.17, x + dx * length, y + dy * length], '#fffae3ed', 1.5)
    }
  }
  const rng = random(2077)
  for (let i = 0; i < 24; i++) {
    const cy = rng() * h * .46
    const cx = rng() * w
    const cloud = c.createLinearGradient(cx - w * .3, cy, cx + w * .3, cy)
    cloud.addColorStop(0, '#ffffff00')
    cloud.addColorStop(.5, dark ? '#a2ffff08' : '#fff8f246')
    cloud.addColorStop(1, '#ffffff00')
    oval(c, cx, cy, w * .3, 1 + rng() * r * .08, cloud)
  }
}

/** Three depths of glass. Floors in the distance coalesce into strips. */
function skyline(c: Ctx, w: number, h: number, dark: boolean, u: number) {
  const rng = random(301)
  const horizon = h * .89
  const glass = dark ? ['#145267', '#092d40', '#061624'] : ['#a1c6d6', '#6499b5', '#315a78']
  const haze = dark ? '#0a2937' : sunrise.haze
  for (let layer = 0; layer < 3; layer++) {
    for (let x = -12 * u; x < w;) {
      const b = (21 + rng() * 41 + layer * 11) * u
      const side = Math.min(1, Math.abs((x + b / 2) / w - .5) * 2)
      const top = h * (.34 + .13 * layer - side ** 2 * (.16 + .072 * layer) + rng() * .18)
      const roof = Math.min(.056 * h, b * (.12 + .63 * rng()))
      const color = glass[layer]
      const signal = rng() > .64 ? yellow : rng() > .24 ? cyan : red
      const edge = dark ? signal : sunrise.lit
      box(c, x, top, b, horizon - top, 0, grad(c, top, horizon - top, color, color, haze))
      box(c, x + b * .18, top - roof, b * .57, roof, 0, color)
      box(c, x + b * .7, top, b * .3, horizon - top, 0, '#00112236')
      line(c, [x + 1, top + b, x + 1, top, x + b * .69, top], edge + 'b0', 1.9 * u)
      if (rng() > .4) {
        const mast = x + b * .39, high = top - roof - rng() * .084 * h
        line(c, [mast, top, mast, high], color, 1.7 * u)
        oval(c, mast, high, 1.65 * u, 1.65 * u, red)
        if (dark) glow(c, mast, high, 9 * u, red + 'b0')
      }
      const pitch = Math.max(3, (4 + layer * 1.5) * u)
      for (let y = top + pitch; y < horizon; y += pitch) {
        c.fillStyle = dark ? '#4ddaff1c' : '#d2efff59'
        c.fillRect(x, y, b * .69, 1)
        if (!layer) continue
        for (let wx = x + 3; wx < x + b * .6; wx += pitch) {
          if (rng() > .35) continue
          // Consume the same sequence in both modes so towers stay put.
          const lamp = rng() < .76 ? signal : '#fff3c9'
          c.fillStyle = dark ? lamp + '9c' : '#10335263'
          c.fillRect(wx, y + 1, pitch * .63, pitch * .35)
        }
      }
      if (layer > 0) {
        box(c, x + b * .78, top + 4 * u, b * .06, (horizon - top) * .68, 0, signal + 'c6')
        if (b > 55 * u) {
          for (let i = 0; i < 4; i++) {
            const y = top + b * .72 + i * 9 * u
            line(c, [x + b * .18, y, x + b * .3, y - b * .12, x + b * .42, y], signal + 'c9', 2.6 * u)
          }
        }
      }
      x += b + u
    }
    box(c, 0, 0, w, h, 0, grad(c, h * .2, h * .69, haze + '00', haze + '35', haze + 'e8'))
  }
}

function sign(c: Ctx, x: number, y: number, width: number, index: 0 | 1 | 2 | 3, angle: number, dark: boolean) {
  c.save()
  c.translate(x, y)
  c.transform(1, angle, 0, 1, 0, 0)
  const light = [red, cyan, '#ab63ff', '#ff711e'][index]
  glow(c, 0, width, width * 1.45, light + (dark ? '99' : '38'))
  c.scale(width / 256, width / 256)
  c.translate(-128, 0)
  box(c, -12, -16, 280, 548, 2, neon.paper, light, 5)
  drawNeonSign(c, index)
  for (let y = 0; y < 512; y += 14) box(c, 0, y, 256, 4, 0, '#01112a44')
  c.restore()
}

function taxi(c: Ctx, x: number, y: number, scale: number, direction: number, paintwork: string) {
  c.save()
  c.translate(x, y)
  c.rotate(-.09 * direction)
  c.scale(scale * direction, scale)
  const trail = c.createLinearGradient(-150, 0, -18, 0)
  trail.addColorStop(0, '#ff305500')
  trail.addColorStop(1, '#ff3055d9')
  for (const dy of [0, 3]) line(c, [-150, dy, 0, dy], trail, 1.6)
  paint(c, 'M-24 3V-5L-15 -7L-9 -13H9L17 -6L25 -3V4L19 7H-17Z', neon.paper)
  paint(c, 'M-24 -5L-15 -7L-9 -13H9L17 -6L25 -3V1H-24Z', paintwork)
  paint(c, 'M-12 -6L-8 -11H7L14 -6Z', '#094260')
  box(c, -24, -2, 5, 3, 0, red)
  box(c, 16, -3, 9, 3, 0, '#ffffff')
  box(c, -18, 5, 36, 2, 0, cyan)
  glow(c, 0, 8, 23, cyan + 'aa')
  c.restore()
}

/** The editor caches this layer separately from the live diagram. */
export function city(c: Ctx, w: number, h: number, dark: boolean, mini: boolean) {
  const u = Math.max(.32, Math.min(w / 890, h / 740, 1.8))
  sky(c, w, h, dark, mini)
  skyline(c, w, h, dark, u)
  const size = Math.min(w * .078, 68 * u)
  sign(c, w * .14, h * .635, size, 0, -.14, dark)
  sign(c, w * .888, h * .294, size, 1, .13, dark)
  if (!mini) {
    sign(c, w * .143, h * .255, size * .51, 3, .12, dark)
    sign(c, w * .917, h * .655, size * .6, 2, -.09, dark)
    taxi(c, w * .835, h * .144, .9 * u, -1, yellow)
    taxi(c, w * .174, h * .49, .55 * u, 1, red)
    taxi(c, w * .878, h * .556, .66 * u, -1, cyan)
  }
  const rng = random(733)
  const fog = dark ? neon.paper : '#e4f5fc'
  box(c, 0, h * .68, w, h * .32, 0, grad(c, h * .68, h * .32, fog + '00', fog + '80', fog, fog))
  for (let i = 0; i < (mini ? 38 : 310); i++) {
    const x = rng() * w, y = rng() * h, len = (5 + rng() * 23) * u
    line(c, [x, y, x - len * .27, y + len], dark ? '#b7fff928' : '#ffffff6b', .78 * u)
  }
  // Light through the middle of the skyline leaves the graph legible even
  // on an ungrouped diagram. The sun and the far edges remain in focus.
  c.save()
  c.scale(w, h)
  const veil = c.createRadialGradient(.5, .56, .15, .5, .56, .43)
  veil.addColorStop(0, fog + 'f5')
  veil.addColorStop(.43, fog + 'd1')
  veil.addColorStop(1, fog + '18')
  box(c, 0, 0, 1, 1, 0, veil)
  c.restore()
}
