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

export type Ctx = CanvasRenderingContext2D
export type Pigment = string | CanvasGradient | null

export const tau = Math.PI * 2
export function random(seed: number) {
  return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296
}

export function paint(c: Ctx, p: Path2D | string, fill?: Pigment, line?: Pigment, width = 1) {
  if (typeof p === 'string') p = new Path2D(p)
  if (fill) {
    c.fillStyle = fill
    c.fill(p)
  }
  if (line) {
    c.strokeStyle = line
    c.lineWidth = width
    c.stroke(p)
  }
  return p
}
export function box(
  c: Ctx,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill?: Pigment,
  line?: Pigment,
  lw?: number,
) {
  const p = new Path2D()
  p.roundRect(x, y, w, h, r)
  return paint(c, p, fill, line, lw)
}
export function oval(c: Ctx, x: number, y: number, w: number, h: number, fill?: Pigment, line?: Pigment, lw?: number) {
  const p = new Path2D()
  p.ellipse(x, y, w, h, 0, 0, tau)
  return paint(c, p, fill, line, lw)
}
export function line(c: Ctx, points: number[], ink: Pigment, lw = 1, fill?: Pigment) {
  const p = new Path2D()
  p.moveTo(points[0], points[1])
  for (let i = 2; i < points.length; i += 2) p.lineTo(points[i], points[i + 1])
  if (fill) p.closePath()
  return paint(c, p, fill, ink, lw)
}
export function grad(c: Ctx, y: number, h: number, ...colors: string[]) {
  const g = c.createLinearGradient(0, y, 0, y + h)
  colors.forEach((col, i) => g.addColorStop(i / (colors.length - 1), col))
  return g
}
export function glow(c: Ctx, x: number, y: number, r: number, color: string) {
  const g = c.createRadialGradient(x, y, 0, x, y, r)
  g.addColorStop(0, color)
  g.addColorStop(1, color.slice(0, 7) + '00')
  oval(c, x, y, r, r, g)
}
export function shadow(c: Ctx, color?: string, size = 0, y = 0, x = 0) {
  const tr = c.getTransform?.()
  const scale = tr ? Math.hypot(tr.a, tr.b) : 1
  c.shadowColor = color || 'transparent'
  c.shadowBlur = (size || 0) * scale
  c.shadowOffsetX = x * scale
  c.shadowOffsetY = y * scale
}
