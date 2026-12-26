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
 * Where the lawns and trees of the district go. On the site the plan is
 * drawn by hand around five buildings; here it fills what a diagram leaves
 * free: never under a shape, a group or a connection. The site also stands a
 * few nameless towers behind its buildings; a diagram does not, since every
 * building here is an element of the architecture. Pure, no three.
 */

export interface Plot { x: number; y: number; w: number; h: number }
export interface Tree { x: number; z: number; size: number; kind: 'leaf' | 'pine' | 'maple' | 'gold' }
export interface Parks { lawns: Plot[]; paths: Plot[]; trees: Tree[]; benches: { x: number; z: number }[] }

export function random(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface ParkInput {
  /** The ground inside the pavement. */
  ground: Plot
  /** Shapes and groups, already grown by the margin they need. */
  taken: readonly Plot[]
  /** Names that float over the ground: a lawn may pass under them, nothing
   * that stands may hide them. They grow on a small view. */
  names?: readonly Plot[]
  /** Routes of the connections. */
  lines: readonly (readonly { x: number; z: number }[])[]
  /** Clearance on each side of a route. */
  verge: number
  /** Side of one unit of the buildings. */
  unit: number
  seed: number
  /** Most trees the diagram may carry. */
  trees: number
  /** How thickly the lawns are planted; 1 when absent. */
  density?: number
}

export function planParks({ ground, taken, names = [], lines, verge, unit, seed, trees: most, density = 1 }: ParkInput): Parks {
  const parks: Parks = { lawns: [], paths: [], trees: [], benches: [] }
  if (ground.w < unit || ground.h < unit) return parks
  // a grid fine enough for a strip beside the pavement, bounded on huge boards
  const cell = Math.max(unit * 0.5, Math.sqrt((ground.w * ground.h) / 16000))
  const cols = Math.floor(ground.w / cell), rows = Math.floor(ground.h / cell)
  const stepX = ground.w / cols, stepY = ground.h / rows
  const busy = new Uint8Array(cols * rows)
  const mark = (x0: number, y0: number, x1: number, y1: number) => {
    const a = Math.max(0, Math.floor((x0 - ground.x) / stepX)), b = Math.min(cols - 1, Math.floor((x1 - ground.x) / stepX))
    const c = Math.max(0, Math.floor((y0 - ground.y) / stepY)), d = Math.min(rows - 1, Math.floor((y1 - ground.y) / stepY))
    for (let j = c; j <= d; j++) for (let i = a; i <= b; i++) busy[j * cols + i] = 1
  }
  for (const r of taken) mark(r.x, r.y, r.x + r.w, r.y + r.h)
  for (const line of lines) {
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1], b = line[i]
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / (cell * 0.5)))
      for (let k = 0; k <= steps; k++) {
        const x = a.x + ((b.x - a.x) * k) / steps, z = a.z + ((b.z - a.z) * k) / steps
        mark(x - verge, z - verge, x + verge, z + verge)
      }
    }
  }
  const next = random(seed)
  const limit = Math.max(3, Math.round((unit * 4.4) / cell))
  const free = (i: number, j: number, w: number, h: number) => {
    if (i + w > cols || j + h > rows) return false
    for (let y = j; y < j + h; y++) for (let x = i; x < i + w; x++) if (busy[y * cols + x]) return false
    return true
  }
  const least = Math.max(1, Math.ceil((unit * 0.9) / cell))
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      if (!free(i, j, least, least)) continue
      // grow the lawn alternately to the right and to the front
      let w = least, h = least, wider = true, taller = true
      while (wider || taller) {
        wider = wider && w < limit && free(i + w, j, 1, h)
        if (wider) w++
        taller = taller && h < limit && free(i, j + h, w, 1)
        if (taller) h++
      }
      for (let y = j; y < j + h; y++) for (let x = i; x < i + w; x++) busy[y * cols + x] = 1
      const gap = unit * 0.09
      parks.lawns.push({ x: ground.x + i * stepX + gap, y: ground.y + j * stepY + gap, w: w * stepX - 2 * gap, h: h * stepY - 2 * gap })
    }
  }
  const area = parks.lawns.reduce((sum, { w, h }) => sum + w * h, 0) || 1
  // a tree for every 2.1 square units: the parks cover far more ground than
  // those of the site, and as dense a wood hid the front of the buildings
  const wanted = Math.min(most, (density * area) / (2.1 * unit * unit))
  /** Whether something `reach` wide may stand here without hiding a name. The
   * board is first seen from its near corner (+x, +z): a tree also covers
   * what lies a little behind it on that diagonal. */
  const open = (x: number, z: number, reach: number) =>
    !names.some((r) => [0, 0.45, 0.9, 1.35, 1.8].some((k) => {
      const a = x - k * unit, b = z - k * unit
      return a > r.x - reach && a < r.x + r.w + reach && b > r.y - reach && b < r.y + r.h + reach
    }))
  const kinds = ['leaf', 'pine', 'gold', 'leaf', 'maple', 'pine', 'leaf', 'maple'] as const
  let turn = Math.floor(next() * kinds.length)
  for (const lawn of parks.lawns) {
    const share = (lawn.w * lawn.h * wanted) / area
    let count = Math.floor(share) + (next() < share % 1 ? 1 : 0)
    // two walks cross a real park, a little off its centre; benches face them
    const crossed = lawn.w > unit * 2.3 && lawn.h > unit * 2.3
    const walk = unit * 0.17, crossX = lawn.x + lawn.w * 0.53, crossZ = lawn.y + lawn.h * 0.5
    if (crossed) {
      parks.paths.push({ x: lawn.x, y: crossZ - walk / 2, w: lawn.w, h: walk }, { x: crossX - walk / 2, y: lawn.y, w: walk, h: lawn.h })
      if (parks.benches.length < 40 && open(lawn.x + lawn.w * 0.28, crossZ - unit * 0.32, unit * 0.3)) parks.benches.push({ x: lawn.x + lawn.w * 0.28, z: crossZ - unit * 0.32 })
    }
    const seat = parks.benches[parks.benches.length - 1]
    const clear = (x: number, z: number) => !crossed || (Math.abs(x - crossX) > unit * 0.24 && Math.abs(z - crossZ) > unit * 0.24
      && (!seat || Math.abs(x - seat.x) > unit * 0.55 || Math.abs(z - seat.z) > unit * 0.4))
    // best of a few throws keeps the crowns apart
    const mine: Tree[] = []
    for (; count > 0; count--) {
      let best: Tree | null = null, distance = -1
      for (let k = 0; k < 6; k++) {
        const margin = unit * 0.36
        const x = lawn.x + margin + next() * Math.max(0, lawn.w - 2 * margin)
        const z = lawn.y + margin + next() * Math.max(0, lawn.h - 2 * margin)
        const size = 0.8 + next() * 0.5
        if (!clear(x, z) || !open(x, z, unit * 0.3)) continue
        const near = Math.min(1e9, ...mine.map((t) => Math.hypot(t.x - x, t.z - z)))
        if (near > distance) {
          distance = near
          best = { x, z, size, kind: kinds[turn % kinds.length] }
        }
      }
      // the draw goes on alike without this one: a name that moves takes its
      // own trees away and leaves the rest of the board where it stands
      turn++
      if (best && parks.trees.length + mine.length < most && !(mine.length && distance < unit * 0.5)) mine.push(best)
    }
    parks.trees.push(...mine)
  }
  return parks
}
