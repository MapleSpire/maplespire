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


import { pointAt, type LineType, type StrokeSegment } from '../canvas/connectionStroke'
import { neonColors } from '../skins/neonColors'
import { diagramFonts as font, diagramText } from './diagramText'
import { box, line, oval, paint, shadow, type Ctx } from './ink'
import type { Illustration } from './illustration'

type Kind = Illustration['kind']

// The engine replaces the segment list whenever a port or waypoint moves.
const paths = new WeakMap<StrokeSegment[], Path2D>()
function curve(segments: StrokeSegment[]) {
  let path = paths.get(segments)
  if (!path) {
    path = new Path2D()
    path.moveTo(segments[0].x0, segments[0].y0)
    for (const s of segments) path.bezierCurveTo(s.cp1x, s.cp1y, s.cp2x, s.cp2y, s.x1, s.y1)
    paths.set(segments, path)
  }
  return path
}

interface PixelCable {
  type: LineType
  size: number
  path: Path2D[]
  ends: Path2D[]
}

const cables = new WeakMap<StrokeSegment[], PixelCable>()

function pixelCable(segments: StrokeSegment[], type: LineType, size: number): PixelCable {
  const cached = cables.get(segments)
  if (cached?.type === type && cached.size === size) return cached
  const path: Path2D[] = [], ends: Path2D[] = []
  const first = segments[0], last = segments[segments.length - 1]
  for (const s of segments) {
    const count = Math.min(4096, Math.ceil(Math.max(Math.abs(s.x1 - s.x0), Math.abs(s.y1 - s.y0),
      Math.abs(s.cp2x - s.cp1x), Math.abs(s.cp2y - s.cp1y)) / 3))
    for (let i = 0; i < count; i++) {
      if ((type === 'dashed' && i % 5 > 2) || (type === 'dotted' && i % 3)) continue
      const at = pointAt(s, i / count)
      const x = Math.round(at.x / 3) * 3, y = Math.round(at.y / 3) * 3
      const square = new Path2D()
      square.roundRect(x - size / 2, y - size / 2, size, size, 0)
      path.push(square)
      if ((Math.abs(x - first.x0) <= 12 && Math.abs(y - first.y0) <= 12) ||
          (Math.abs(x - last.x1) <= 22 && Math.abs(y - last.y1) <= 22)) ends.push(square)
    }
  }
  const cable = { type, size, path, ends }
  cables.set(segments, cable)
  return cable
}

/** Paint the same path the engine uses for picking, traffic and label placement.
 * The second pass restores only the ports covered by the cards' cast shadows. */
export function drawRoute(
  c: Ctx, kind: Kind, dark: boolean, segments: StrokeSegment[], type: LineType,
  color: string, bold: boolean, ports: boolean, fast: boolean,
) {
  const { x0: x, y0: y } = segments[0]
  const { x1: endX, y1: endY, cp2x, cp2y } = segments[segments.length - 1]
  const angle = Math.atan2(endY - cp2y, endX - cp2x)
  const neon = kind === 'cyberpunk', pixel = kind === 'eightbit', sketch = kind === 'graffiti'
  c.save()
  if (ports) {
    const clip = new Path2D()
    clip.rect(x - 7, y - 7, 15, 15)
    clip.rect(endX - (Math.cos(angle) >= 0 ? 18 : 10), endY - (Math.sin(angle) >= 0 ? 18 : 10), 28, 28)
    c.clip(clip)
  }
  c.lineCap = pixel ? 'butt' : 'round'
  c.lineJoin = pixel ? 'miter' : 'round'
  c.setLineDash([])
  if (pixel) {
    const cable = pixelCable(segments, type, bold ? 6 : 4.2)
    c.fillStyle = color
    for (const block of ports ? cable.ends : cable.path) c.fill(block)
    box(c, x - 5, y - 5, 10, 10, 0, '#ffbb53', color, 3)
  } else {
    const path = curve(segments)
    if (neon && !fast) {
      if (dark) shadow(c, color, 7)
      else paint(c, path, null, '#f4fcffcb', bold ? 6.2 : 5)
    }
    if (kind === 'studio') paint(c, path, null, dark ? '#272835' : '#f9f8f8', 7)
    if (type !== 'solid') c.setLineDash(type === 'dashed' ? [7, 6] : [0.2, 5.2])
    if (sketch) {
      c.save()
      c.translate(0.9, 1.3)
      c.globalAlpha *= 165 / 255
      paint(c, path, null, color, 1)
      c.restore()
    }
    paint(c, path, null, color, bold ? 3.55 : sketch ? 2.84 : neon ? 2.5 : 2.25)
    if (neon && dark) paint(c, path, null, '#ffffffcc', 0.8)
    c.setLineDash([])
    oval(c, x, y, 4.7, 4.7, dark ? '#1d2132' : '#fffaf2', color, 2.5)
    if (neon || sketch) oval(c, x, y, 2, 2, neon ? color : '#f07e29')
  }
  c.translate(endX, endY)
  c.rotate(angle)
  if (pixel) {
    for (let i = 0; i < 4; i++) box(c, -(i + 1) * 4, -2 - i * 2, 4, 4 + i * 4, 0, color)
  } else if (sketch) {
    paint(c, 'M-1 0L-16 -7L-11 .2L-16 7Z', bold ? color : dark ? '#ffe191' : '#f78932', color, 2.15)
  } else {
    paint(c, 'M-1 0L-14 -6L-11 0L-14 6Z', color, color, 1.1)
  }
  c.restore()
}

export function drawProtocol(
  c: Ctx, kind: Kind, dark: boolean, color: string, text: string, width: number, rising: boolean,
) {
  const pixel = kind === 'eightbit', studio = kind === 'studio', maple = kind === 'maplespire'
  c.lineCap = c.lineJoin = 'round'
  const half = width / 2
  if (kind === 'graffiti') {
    c.rotate(rising ? -0.054 : 0.034)
    box(c, -half, -12.5, width, 25, 4, dark ? '#393038' : '#fff3cf')
    line(c, [-width * 0.45, 6, width * 0.44, 3, width * 0.48, 9, -width * 0.44, 10], null, 0, dark ? '#c7793177' : '#ffc54980')
    diagramText(c, text, 0, 0.6, width, { size: 15.5, ink: color, family: font.mono, weight: 720 })
    return
  }
  const fill = maple ? (dark ? '#211f1c' : '#fff') : kind === 'cyberpunk' ? (dark ? neonColors.panel : neonColors.sunrise.lit)
    : pixel ? (dark ? '#242049' : '#fffddd') : dark ? '#202935' : '#fff'
  if (studio) shadow(c, '#26264512', 6, 2)
  const border = maple ? (dark ? '#50473d' : '#d6d1c9') : pixel || !/^#[0-9a-f]{6}$/i.test(color)
    ? color : color + (studio ? '55' : 'bb')
  box(c, -half, -12.5, width, 25, pixel ? 0 : studio ? 13 : kind === 'cyberpunk' ? 1 : 5, fill, border, pixel ? 2.6 : 1.1)
  shadow(c)
  if (maple) {
    diagramText(c, text, 0, 0, width, { size: 13.1, ink: dark ? '#f2f0ec' : '#3a362f', weight: 620 })
  } else {
    const ink = studio ? (dark ? '#f1f4ff' : '#464b5f') : color
    diagramText(c, text, 0, 0, width - 9, {
      size: pixel ? 20 : 13.5, family: pixel ? font.pixel : font.mono, ink, weight: pixel ? 400 : 660, spacing: pixel ? 1.2 : 0,
    })
  }
}
