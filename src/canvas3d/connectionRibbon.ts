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

import * as THREE from 'three'

/** Arc length of a sampled route (world px). */
export function pathLength(pts: readonly { x: number; y: number }[]): number {
  let total = 0
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
  return total
}

/** Flat ribbon (y=0 strip) through `pts` with the given width; optional
 * [dash, gap] pattern measured along arc length. `withT` adds per-vertex
 * `aT` (normalized arc 0=source→1=target) and `aV` (cross-axis −1→+1)
 * attributes for the focus-flow band shaders. */
export function buildRibbon(
  pts: { x: number; y: number }[],
  width: number,
  dash: [number, number] | null,
  withT = false,
): THREE.BufferGeometry | null {
  if (pts.length < 2) return null
  const hw = width / 2
  const positions: number[] = []
  const ts: number[] = []
  const av: number[] = []
  const indices: number[] = []
  let arc = 0
  let vi = 0
  let penDown = true
  const dashLen = dash ? dash[0] : 0
  const gapLen = dash ? dash[1] : 0
  const total = withT ? pathLength(pts) : 0

  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)]
    const next = pts[Math.min(pts.length - 1, i + 1)]
    if (i > 0) arc += Math.hypot(pts[i].x - prev.x, pts[i].y - prev.y)
    if (dash) {
      const phase = arc % (dashLen + gapLen)
      const nowDown = phase <= dashLen
      if (!nowDown) {
        penDown = false
        continue
      }
      if (!penDown) {
        // restart strip
        penDown = true
        vi = positions.length / 3
      }
    }
    let tx = next.x - prev.x
    let ty = next.y - prev.y
    const len = Math.hypot(tx, ty) || 1
    tx /= len
    ty /= len
    const nx = -ty * hw
    const ny = tx * hw
    positions.push(pts[i].x + nx, 0, pts[i].y + ny, pts[i].x - nx, 0, pts[i].y - ny)
    if (withT) {
      const t = total > 0 ? arc / total : 0
      ts.push(t, t)
      av.push(1, -1) // matches the +n / −n vertex order above
    }
    const base = positions.length / 3 - 2
    if (base >= vi + 2) {
      indices.push(base - 2, base - 1, base, base - 1, base + 1, base)
    }
  }
  if (positions.length < 12) return null
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3))
  if (withT) {
    geo.setAttribute('aT', new THREE.BufferAttribute(new Float32Array(ts), 1))
    geo.setAttribute('aV', new THREE.BufferAttribute(new Float32Array(av), 1))
  }
  geo.setIndex(indices)
  return geo
}
