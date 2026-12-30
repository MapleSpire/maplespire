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

/**
 * How a connection's line and arrowhead are drawn: shared by the canvas and the
 * SVG export so the two cannot drift apart.
 */

export interface StrokeSegment {
  x0: number
  y0: number
  cp1x: number
  cp1y: number
  cp2x: number
  cp2y: number
  x1: number
  y1: number
}

export interface Rect { x: number; y: number; width: number; height: number }
export type LineType = 'solid' | 'dashed' | 'dotted'

/** Length of the arrowhead's two slanted sides. */
export const ARROW_SIZE = 14
const ARROW_HALF_ANGLE = Math.PI / 6

/**
 * How far before the tip the line stops: just inside the arrowhead's base. The
 * base is at size·cos 30°, not at `size`, so a line stopped at 14 left a gap.
 */
export const ARROW_TRIM = ARROW_SIZE * Math.cos(ARROW_HALF_ANGLE) - 0.6

/** Tip, then the two ends of the base. */
export function arrowheadPoints(x: number, y: number, angle: number, size = ARROW_SIZE): [number, number][] {
  return [
    [x, y],
    [x - size * Math.cos(angle - ARROW_HALF_ANGLE), y - size * Math.sin(angle - ARROW_HALF_ANGLE)],
    [x - size * Math.cos(angle + ARROW_HALF_ANGLE), y - size * Math.sin(angle + ARROW_HALF_ANGLE)],
  ]
}

/** The box around the arrowhead: what a label must leave in view. */
export function arrowheadBox(x: number, y: number, angle: number): Rect {
  const points = arrowheadPoints(x, y, angle)
  const xs = points.map(([px]) => px)
  const ys = points.map(([, py]) => py)
  const left = Math.min(...xs)
  const top = Math.min(...ys)
  return { x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top }
}

/** What a theme says of its connections, for `plainConnectionColors`. */
interface ConnectionTheme {
  connections: { normal: string; doubleOuterColor?: string; doubleInnerColor?: string }
  renderStyle: { doubleStroke?: { outerColor?: string; innerColor?: string } }
}

/** The two strokes of a connection that nothing but the theme colours. A theme with
 * a single line, and an export, only draw the first. */
export function plainConnectionColors({ connections, renderStyle }: ConnectionTheme): [outer: string, inner: string] {
  const ds = renderStyle.doubleStroke
  return [
    connections.doubleOuterColor ?? ds?.outerColor ?? connections.normal,
    connections.doubleInnerColor ?? ds?.innerColor ?? connections.normal,
  ]
}

/**
 * Dash pattern of a line type, in world px. A round cap adds half the line width
 * at both ends of every dash: with the plain [2, 3] pattern a 2 px round-capped
 * dotted line closed up into a solid one, so the caps are taken out of the pattern.
 */
export function dashPattern(type: LineType | undefined, roundCapWidth = 0): number[] {
  if (type !== 'dashed' && type !== 'dotted') return []
  const [on, off] = type === 'dashed' ? [6, 4] : [2, 3]
  return [Math.max(0.1, on - roundCapWidth), off + roundCapWidth]
}

function unitNormal(dx: number, dy: number): { x: number; y: number } | null {
  const length = Math.hypot(dx, dy)
  return length < 1e-6 ? null : { x: -dy / length, y: dx / length }
}

/**
 * The path moved sideways by `distance`, along its own normal: the second stroke
 * of the double-line themes. Moving it straight down instead, as the canvas did,
 * laid both strokes on top of one another wherever the line runs vertically.
 *
 * `distance > 0` is below a horizontal line and right of a vertical one whatever
 * the direction the connection is read in, so the two colours keep their sides
 * from one connection to the next.
 */
export function offsetSegments(segments: readonly StrokeSegment[], distance: number): StrokeSegment[] {
  if (segments.length === 0 || distance === 0) return [...segments]
  const first = segments[0]
  const last = segments[segments.length - 1]
  const chord = unitNormal(last.x1 - first.x0, last.y1 - first.y0)
  const d = chord && (chord.y < -1e-6 || (Math.abs(chord.y) <= 1e-6 && chord.x < 0)) ? -distance : distance
  let previous = chord ?? { x: 0, y: 1 }
  return segments.map((s) => {
    const start = unitNormal(s.cp1x - s.x0, s.cp1y - s.y0) ?? unitNormal(s.x1 - s.x0, s.y1 - s.y0) ?? previous
    const end = unitNormal(s.x1 - s.cp2x, s.y1 - s.cp2y) ?? start
    previous = end
    return {
      x0: s.x0 + start.x * d,
      y0: s.y0 + start.y * d,
      cp1x: s.cp1x + start.x * d,
      cp1y: s.cp1y + start.y * d,
      cp2x: s.cp2x + end.x * d,
      cp2y: s.cp2y + end.y * d,
      x1: s.x1 + end.x * d,
      y1: s.y1 + end.y * d,
    }
  })
}

export function pointAt(s: StrokeSegment, t: number): { x: number; y: number } {
  const u = 1 - t
  const a = u * u * u
  const b = 3 * u * u * t
  const c = 3 * u * t * t
  const e = t * t * t
  return { x: a * s.x0 + b * s.cp1x + c * s.cp2x + e * s.x1, y: a * s.y0 + b * s.cp1y + c * s.cp2y + e * s.y1 }
}

/** Drawn length of the path, by chords (enough to tell a short line from a long one). */
export function pathLength(segments: readonly StrokeSegment[], perSegment = 12): number {
  let length = 0
  for (const s of segments) {
    let previous = pointAt(s, 0)
    for (let i = 1; i <= perSegment; i++) {
      const next = pointAt(s, i / perSegment)
      length += Math.hypot(next.x - previous.x, next.y - previous.y)
      previous = next
    }
  }
  return length
}

/** The box around the drawn path; its control points reach farther. */
export function pathBounds(segments: readonly StrokeSegment[], perSegment = 16): Rect {
  const points = segments.flatMap((s) => Array.from({ length: perSegment + 1 }, (_, i) => pointAt(s, i / perSegment)))
  const x = Math.min(...points.map((p) => p.x))
  const y = Math.min(...points.map((p) => p.y))
  return { x, y, width: Math.max(...points.map((p) => p.x)) - x, height: Math.max(...points.map((p) => p.y)) - y }
}

/** Sampled ends of a dash, in steps of one pixel: [on, period]. A block is two pixels wide. */
const PIXEL_DASH: Record<LineType, [number, number]> = {
  solid: [Infinity, Infinity],
  dashed: [5, 10],
  dotted: [1, 5],
}

/**
 * The path as pixel-art blocks of two pixels, walked at an even pace along the
 * curve so a solid line has no holes and a dash keeps its length in the bends.
 * Blocks in a row are merged into one rectangle.
 */
export function pixelRuns(segments: readonly StrokeSegment[], pixel: number, type: LineType = 'solid'): Rect[] {
  const [on, period] = PIXEL_DASH[type]
  const block = pixel * 2
  // The nudge keeps a level line that sits halfway between two rows on one of
  // them: the curve's rounding noise made it hop from row to row.
  const snap = (v: number) => Math.round((v - block / 2) / pixel + 1e-6) * pixel
  const runs: Rect[] = []
  let run: Rect | null = null
  let walked = 0
  let step = 0

  const plot = (x: number, y: number) => {
    const index = step++
    if (period !== Infinity && index % period >= on) {
      run = null
      return
    }
    const gx = snap(x)
    const gy = snap(y)
    if (run) {
      const right = run.x + run.width - block
      const bottom = run.y + run.height - block
      if (gy === run.y && run.height === block && gx >= run.x - block && gx <= right + block) {
        const from = Math.min(run.x, gx)
        run.width = Math.max(run.x + run.width, gx + block) - from
        run.x = from
        return
      }
      if (gx === run.x && run.width === block && gy >= run.y - block && gy <= bottom + block) {
        const from = Math.min(run.y, gy)
        run.height = Math.max(run.y + run.height, gy + block) - from
        run.y = from
        return
      }
    }
    run = { x: gx, y: gy, width: block, height: block }
    runs.push(run)
  }

  for (const s of segments) {
    const chord = Math.hypot(s.cp1x - s.x0, s.cp1y - s.y0) + Math.hypot(s.cp2x - s.cp1x, s.cp2y - s.cp1y) + Math.hypot(s.x1 - s.cp2x, s.y1 - s.cp2y)
    const samples = Math.max(8, Math.ceil(chord / pixel))
    let previous = pointAt(s, 0)
    if (step === 0) plot(previous.x, previous.y)
    for (let i = 1; i <= samples; i++) {
      const next = pointAt(s, i / samples)
      const length = Math.hypot(next.x - previous.x, next.y - previous.y)
      // `walked` is what is left over since the last block, so blocks are one
      // pixel apart along the curve whatever the parameter does.
      let at = pixel - walked
      while (at <= length) {
        const k = length === 0 ? 0 : at / length
        plot(previous.x + (next.x - previous.x) * k, previous.y + (next.y - previous.y) * k)
        at += pixel
      }
      walked = length - (at - pixel)
      previous = next
    }
  }
  return runs
}

/** Pixel arrowhead pointing into `face`: one-pixel columns, two pixels taller each. */
export function pixelArrowhead(
  x: number,
  y: number,
  face: 'top' | 'bottom' | 'left' | 'right',
  pixel: number,
  columns = 6,
): Rect[] {
  const snap = (v: number) => Math.round(v / pixel) * pixel
  const tipX = snap(x)
  const tipY = snap(y)
  const rects: Rect[] = []
  for (let i = 0; i < columns; i++) {
    const half = (i + 1) * pixel
    if (face === 'left') rects.push({ x: tipX - (i + 1) * pixel, y: tipY - half, width: pixel, height: half * 2 })
    else if (face === 'right') rects.push({ x: tipX + i * pixel, y: tipY - half, width: pixel, height: half * 2 })
    else if (face === 'top') rects.push({ x: tipX - half, y: tipY - (i + 1) * pixel, width: half * 2, height: pixel })
    else rects.push({ x: tipX - half, y: tipY + i * pixel, width: half * 2, height: pixel })
  }
  return rects
}
