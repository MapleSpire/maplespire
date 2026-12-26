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

import type { BufferGeometry } from 'three'
import { convexOverlap } from './screenClearance'
import type { InkHead } from './inkLine'

type Pixel = { x: number; y: number }
type Hull = readonly Pixel[]
type Point = { x: number; z: number }

/** Use the same projected solids as label placement. A marker sits on the
 * nearest exposed part of the curve when the destination hides its own
 * arrow. The route, actual endpoint and edit handles never move. */
export function inkDirectionFinder(hulls: Hull[], width: number, height: number) {
  const obstacles = hulls.map(hull => {
    const xs = hull.map(p => p.x), ys = hull.map(p => p.y)
    return { hull, left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) }
  })
  function covered(triangle: Hull, margin: number) {
    const [a,b,c] = triangle
    const x0 = Math.min(a.x,b.x,c.x) - margin, x1 = Math.max(a.x,b.x,c.x) + margin
    const y0 = Math.min(a.y,b.y,c.y) - margin, y1 = Math.max(a.y,b.y,c.y) + margin
    for (const box of obstacles) {
      if (x0 > box.right || x1 < box.left || y0 > box.bottom || y1 < box.top) continue
      if (convexOverlap(triangle, box.hull, margin)) return true
    }
    return false
  }
  return (head: Hull, line: readonly Point[], project: (h: InkHead) => Hull): InkHead | null => {
    if (head.length !== 3) return null
    const [a,b,c] = head
    const centre = { x: (a.x+b.x+c.x)/3, y: (a.y+b.y+c.y)/3 }
    if (!covered([centre,centre,centre], -.75)) return null
    // Walk back along the sampled route. Bound the extra work on very long
    // routes and use the same camera-facing triangle as the ink shader.
    let budget = 48
    for (let i = line.length - 1; i > 0 && budget > 0; i--) {
      const end = line[i], start = line[i-1]
      const dx = end.x - start.x, dz = end.z - start.z
      if (Math.abs(dx) + Math.abs(dz) < .01) continue
      const angle = Math.atan2(dz, dx)
      const steps = Math.min(12, Math.ceil(Math.hypot(dx,dz)/12))
      for (let j = 0; j < steps && budget-- > 0; j++) {
        const candidate = { x: end.x - dx*j/steps, z: end.z - dz*j/steps, y: 0, angle }
        const triangle = project(candidate)
        if (triangle.some(p => p.x < 0 || p.x > width || p.y < 0 || p.y > height)) continue
        if (!covered(triangle, 1)) return candidate
      }
    }
    return null
  }
}

/** Last three vertices of a core or casing built with inlineDirection.
 * No second draw or new buffers when the camera settles. */
export function setInkDirection(geometry: BufferGeometry, mark: InkHead | null) {
  const count = geometry.index!.count
  const next = mark ? count : count - 3
  const changed = geometry.drawRange.count !== next
  if (changed) geometry.setDrawRange(0, next)
  if (!mark) return changed
  const pos = geometry.getAttribute('position'), dir = geometry.getAttribute('aDir')
  const first = pos.count - 3
  const x = Math.fround(mark.x), z = Math.fround(mark.z)
  const dx = Math.fround(Math.cos(mark.angle)), dz = Math.fround(Math.sin(mark.angle))
  if (pos.getX(first) === x && pos.getZ(first) === z && dir.getX(first) === dx && dir.getY(first) === dz) return changed
  for (let i = first; i < pos.count; i++) {
    pos.setXYZ(i, x, 0, z)
    dir.setXY(i, dx, dz)
  }
  pos.needsUpdate = dir.needsUpdate = true
  return true
}
