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

import { type Ctx, paint, glow, tau } from '../ink'

export function studio(c: Ctx, w: number, h: number, dark: boolean, mini: boolean) {
  const u = mini ? 1.6 : 1
  glow(c, w * 0.96, 0.25 * h, w * 0.37 * u, dark ? '#5a497e9c' : '#ddd9fba6')
  glow(c, 0, 0.75 * h, w * 0.37 * u, dark ? '#9152426a' : '#ffc79998')
  glow(c, 0.08 * w, 0.12 * h, w * 0.32 * u, dark ? '#52495872' : '#fdeadef6')
  for (const side of [0, 1]) {
    c.save()
    c.translate(side ? w : 0, side ? 0.81 * h : h * 0.35)
    c.scale(side ? 1 : -1, 1)
    const rad = mini ? h * 0.66 : Math.min(w, h) * 0.35
    for (let j = 0; j < 19; j++) {
      const p = new Path2D()
      for (let k = 0; k <= 120; k++) {
        const t = (k * tau) / 120
        const r = rad * (0.64 + j * 0.053 + 0.18 * Math.sin(3 * t + j * 0.06) + 0.07 * Math.cos(5 * t))
        p.lineTo(r * Math.cos(t) + rad * 0.78, r * Math.sin(t) * 1.4)
      }
      p.closePath()
      paint(c, p, null, (side ? '#8a7bcb' : '#ed8d50') + (mini ? '92' : dark ? '36' : '39'), mini ? 1.4 : 0.87)
    }
    c.restore()
  }
}
