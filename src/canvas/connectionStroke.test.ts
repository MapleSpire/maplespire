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

import { describe, expect, it } from 'vitest'
import {
  ARROW_SIZE, ARROW_TRIM, arrowheadPoints, dashPattern, offsetSegments, pathLength, pixelArrowhead, pixelRuns, type StrokeSegment,
} from './connectionStroke'

const line = (x0: number, y0: number, x1: number, y1: number): StrokeSegment => ({
  x0, y0, x1, y1,
  cp1x: x0 + (x1 - x0) / 3, cp1y: y0 + (y1 - y0) / 3,
  cp2x: x0 + ((x1 - x0) * 2) / 3, cp2y: y0 + ((y1 - y0) * 2) / 3,
})

describe('the arrowhead', () => {
  it('starts where the line stops: no gap, and the line does not poke through', () => {
    const [, left, right] = arrowheadPoints(100, 0, 0)
    expect(left[0]).toBeCloseTo(right[0])
    const lineEnd = 100 - ARROW_TRIM
    expect(lineEnd).toBeGreaterThanOrEqual(left[0])
    expect(lineEnd - left[0]).toBeLessThan(1)
    expect(ARROW_TRIM).toBeLessThan(ARROW_SIZE)
  })
})

describe('dashPattern', () => {
  it('keeps a dotted line dotted under round caps', () => {
    const [on, off] = dashPattern('dotted', 2)
    // A round cap paints half the width past each end of the dash: what is left
    // of the gap is the gap of a dotted line without caps.
    expect(off - 2).toBeCloseTo(dashPattern('dotted')[1])
    expect(on).toBeGreaterThan(0)
    expect(on + off).toBeCloseTo(5, 0)
  })

  it('has no pattern for a solid line', () => {
    expect(dashPattern('solid')).toEqual([])
    expect(dashPattern(undefined)).toEqual([])
  })
})

describe('offsetSegments', () => {
  it('separates the two strokes of a double line that runs vertically', () => {
    const [moved] = offsetSegments([line(10, 0, 10, 100)], 2)
    expect(moved.x0).toBeCloseTo(12)
    expect(moved.x1).toBeCloseTo(12)
    expect(moved.y0).toBeCloseTo(0)
  })

  it('keeps each colour on its side whichever way the connection goes', () => {
    const [there] = offsetSegments([line(0, 0, 100, 0)], 2)
    const [back] = offsetSegments([line(100, 0, 0, 0)], 2)
    expect(there.y0).toBeCloseTo(2)
    expect(back.y0).toBeCloseTo(2)
  })
})

describe('pathLength', () => {
  it('measures the line across all its segments', () => {
    expect(pathLength([line(0, 0, 100, 0), line(100, 0, 100, 50)])).toBeCloseTo(150)
  })
})

describe('pixelRuns', () => {
  it('draws a level solid line as one row, without a hole or a jump', () => {
    // Halfway between two rows of 2 px: rounding noise made it hop.
    const curve: StrokeSegment = { x0: 0.3, y0: 47, cp1x: 60.1, cp1y: 47, cp2x: 140.7, cp2y: 47, x1: 200.9, y1: 47 }
    const runs = pixelRuns([curve], 2)
    expect(runs).toHaveLength(1)
    expect(runs[0].width).toBeGreaterThan(195)
  })

  it('leaves no hole in a solid curve', () => {
    const curve: StrokeSegment = { x0: 0, y0: 0, cp1x: 120, cp1y: 0, cp2x: 20, cp2y: 160, x1: 200, y1: 160 }
    const runs = pixelRuns([curve], 2)
    for (let i = 1; i < runs.length; i++) {
      const [a, b] = [runs[i - 1], runs[i]]
      const dx = Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width)
      const dy = Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height)
      expect(Math.max(dx, dy), `between runs ${i - 1} and ${i}`).toBeLessThanOrEqual(0)
    }
  })

  it('tells solid, dashed and dotted apart', () => {
    const inked = (type: 'solid' | 'dashed' | 'dotted') => pixelRuns([line(0, 0, 200, 0)], 2, type)
    expect(inked('solid')).toHaveLength(1)
    expect(inked('dashed').length).toBeGreaterThan(5)
    expect(inked('dotted').length).toBeGreaterThan(inked('dashed').length)
    const widest = (type: 'dashed' | 'dotted') => Math.max(...inked(type).map((r) => r.width))
    expect(widest('dotted')).toBeLessThan(widest('dashed'))
  })
})

describe('pixelArrowhead', () => {
  const centre = (rects: ReturnType<typeof pixelArrowhead>) => {
    const area = rects.reduce((sum, r) => sum + r.width * r.height, 0)
    return {
      x: rects.reduce((sum, r) => sum + (r.x + r.width / 2) * r.width * r.height, 0) / area,
      y: rects.reduce((sum, r) => sum + (r.y + r.height / 2) * r.width * r.height, 0) / area,
    }
  }

  it('has its body on the side the line comes from, for the four faces', () => {
    expect(centre(pixelArrowhead(0, 0, 'left', 2)).x).toBeLessThan(0)
    expect(centre(pixelArrowhead(0, 0, 'right', 2)).x).toBeGreaterThan(0)
    expect(centre(pixelArrowhead(0, 0, 'top', 2)).y).toBeLessThan(0)
    expect(centre(pixelArrowhead(0, 0, 'bottom', 2)).y).toBeGreaterThan(0)
  })
})
