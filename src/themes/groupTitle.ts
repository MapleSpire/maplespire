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


import { diagramFonts as font, diagramText } from './diagramText'
import type { Illustration } from './illustration'
import { line, paint, type Ctx } from './ink'

function folder(c: Ctx, x: number, y: number, size: number, ink: string) {
  c.save()
  c.translate(x, y)
  c.scale(size / 24, size / 24)
  paint(c, 'M2 6Q2 4 4 4H9L12 7H20Q22 7 22 9V18Q22 20 20 20H4Q2 20 2 18ZM3 10H21', null, ink, 2)
  c.restore()
}

/** Return the painted band in world coordinates for double-click and rename. */
export function groupTitle(
  c: Ctx, art: Illustration, dark: boolean, name: string,
  bounds: { x: number; y: number; w: number; h: number }, editing: boolean,
) {
  const { x, y, w, h } = bounds
  const base = Math.min(28, h / 2)
  const ink = (dark ? art.dark : art.light).group
  c.save()
  c.translate(x, y)
  c.lineJoin = c.lineCap = 'round'
  let title
  switch (art.kind) {
    case 'maplespire':
      folder(c, 18, base - 10, 20, dark ? '#e89456' : '#b85e26')
      title = diagramText(c, name, 46, base, w - 54, { size: 15, weight: 640, left: true, spacing: -0.25, ink, editing })
      break
    case 'graffiti':
      title = diagramText(c, name, w / 2, base - 3, w - 23, { family: font.hand, size: 25, weight: 700, ink, editing })
      line(c, [w * 0.28, base + 11, w * 0.52, base + 8, w * 0.76, base + 11], null, 0, dark ? '#f8894d' : '#f68f38')
      break
    case 'cyberpunk':
      title = diagramText(c, name.toUpperCase(), w / 2, base, w - 45,
        { family: font.tech, size: 17.6, weight: 600, spacing: 1.15, ink, editing })
      break
    case 'eightbit':
      title = diagramText(c, name.toUpperCase(), w / 2, base, w - 53,
        { family: font.pixel, size: 23, weight: 400, spacing: 0.6, ink: dark ? '#e9ebff' : '#242243', editing })
      break
    case 'c4':
      title = diagramText(c, name, w / 2, base, w - 22,
        { family: font.mono, size: 15.2, weight: 650, spacing: 0.1, ink, editing })
      break
    case 'studio': {
      c.font = '660 15.5px ' + font.ui
      const width = Math.min(w - 48, Math.max(40, c.measureText(name).width))
      folder(c, w / 2 - width / 2 - 12, base - 9, 19, ink)
      title = diagramText(c, name, w / 2 + 13, base, width, { size: 15.5, weight: 660, ink, editing })
    }
  }
  c.restore()
  return { ...title, x: x + title.x, y: y + title.y }
}
