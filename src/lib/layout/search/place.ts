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

// Free placement: every shape sits on one cell of a grid, and simulated annealing
// moves or swaps shapes to lower a cost read on straight lines between centres. ELK
// places in layers and can only reorder inside them; this can put a shape beside,
// above or below the ones it talks to, which is what saves crossings.
//
// The work is counted in moves, never in time, and the random numbers come from a
// fixed seed: a slow or busy machine gives the same placement as a fast one.

import type { Box } from '../geometry'

export interface PlaceNode {
  id: string
  width: number
  height: number
}

/** Room a group box keeps around its members. */
export interface PlaceGroup {
  members: readonly string[]
  padding: { top: number; bottom: number; side: number }
  /** Width of the title centred along the box's top, 0 without one. */
  titleWidth: number
}

export interface PlaceInput {
  nodes: readonly PlaceNode[]
  /** One per pair of shapes, in reading direction (graph.ts `layeringEdges`). */
  edges: ReadonlyArray<{ fromId: string; toId: string }>
  groups: readonly PlaceGroup[]
}

export interface PlaceOptions {
  /** Moves to try. */
  moves: number
  seed: number
  /** What a line going up costs, against 1 for a crossing. */
  upward: number
}

/** The same placement, drawn with this much room between columns and rows. */
export type Spread = (gapX: number, gapY: number) => Map<string, Box>

/** Against 1 for a crossing. */
const COST = {
  /** A line through a shape that is not its own. */
  through: 1.5,
  /** Per cell of line length. */
  length: 0.12,
  /** A line over a group's title, as the score weighs it. */
  title: 2,
  /** A shape inside the box of a group it does not belong to. */
  intruder: 4,
  /** Per free cell inside a group's box, and per cell of the whole diagram. */
  groupCell: 0.05,
  cell: 0.04,
}
/** Closer than this to a line, in cells, a shape is on it. */
const ON_LINE = 0.36
/** A column is wider than a row is high. */
const COLUMN = 1.2

/** Uniform in [0, 1), from integer arithmetic (mulberry32). */
function randomFrom(seed: number): () => number {
  let state = seed | 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function placeFreely({ nodes, edges, groups }: PlaceInput, { moves, seed, upward }: PlaceOptions): Spread {
  const n = nodes.length
  // Every shape of the diagram is unconnected: they are packed apart (`completeBoxes`).
  if (n === 0) return () => new Map()
  const indexOf = new Map(nodes.map((node, i) => [node.id, i]))
  const lines: Array<[number, number]> = []
  const linesOf: number[][] = nodes.map(() => [])
  for (const e of edges) {
    const a = indexOf.get(e.fromId)
    const b = indexOf.get(e.toId)
    if (a === undefined || b === undefined || a === b) continue
    linesOf[a].push(lines.length)
    linesOf[b].push(lines.length)
    lines.push([a, b])
  }
  /** About how wide a column will be, to size a title in cells. */
  const column = nodes.reduce((sum, node) => sum + node.width, 0) / Math.max(1, n) + 80
  const zones = groups
    .map((g) => {
      const list = g.members.flatMap((id) => indexOf.get(id) ?? [])
      return { list, has: new Set(list), padding: g.padding, halfTitle: g.titleWidth / column / 2 }
    })
    .filter((g) => g.list.length > 0)
  // A group holding every shape has no intruder and adds nothing to the cost.
  const partial = zones.filter((g) => g.list.length < n)

  const cols = Math.max(3, Math.ceil(Math.sqrt(n * 2.2)))
  const rows = Math.max(3, Math.ceil((n * 2.4) / cols))
  const X = new Int32Array(n)
  const Y = new Int32Array(n)
  const cell = new Int32Array(cols * rows).fill(-1)
  // Grouped shapes first, in the diagram's order: the others start outside the groups.
  const grouped = (i: number) => (partial.some((g) => g.has.has(i)) ? 0 : 1)
  nodes
    .map((_, i) => i)
    .sort((a, b) => grouped(a) - grouped(b) || a - b)
    .forEach((v, k) => {
      X[v] = k % cols
      Y[v] = Math.floor(k / cols)
      cell[k] = v
    })

  const side = (a: number, b: number, c: number) =>
    Math.sign((Y[b] - Y[a]) * (X[c] - X[b]) - (X[b] - X[a]) * (Y[c] - Y[b]))
  const crosses = (i: number, j: number): boolean => {
    const [a, b] = lines[i]
    const [c, d] = lines[j]
    if (a === c || a === d || b === c || b === d) return false
    return side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b)
  }
  const onLine = (i: number, v: number): boolean => {
    const [a, b] = lines[i]
    if (v === a || v === b) return false
    const dx = X[b] - X[a]
    const dy = Y[b] - Y[a]
    const t = ((X[v] - X[a]) * dx + (Y[v] - Y[a]) * dy) / (dx * dx + dy * dy)
    if (t <= 0 || t >= 1) return false
    const ex = X[v] - X[a] - t * dx
    const ey = Y[v] - Y[a] - t * dy
    return ex * ex + ey * ey < ON_LINE * ON_LINE
  }
  /** Length and direction: down is right, level is nearly, leftwards less so. */
  const reach = (i: number): number => {
    const [a, b] = lines[i]
    const dx = X[b] - X[a]
    const dy = Y[b] - Y[a]
    const direction = dy > 0 ? 0 : dy < 0 ? upward : upward * (dx < 0 ? 0.5 : 0.25)
    return COST.length * Math.sqrt(dx * dx * COLUMN * COLUMN + dy * dy) + direction
  }
  const boxes = (): number => {
    let cost = 0
    for (const g of partial) {
      let x0 = cols, y0 = rows, x1 = -1, y1 = -1
      for (const m of g.list) {
        if (X[m] < x0) x0 = X[m]
        if (X[m] > x1) x1 = X[m]
        if (Y[m] < y0) y0 = Y[m]
        if (Y[m] > y1) y1 = Y[m]
      }
      for (let v = 0; v < n; v++) {
        if (X[v] >= x0 && X[v] <= x1 && Y[v] >= y0 && Y[v] <= y1 && !g.has.has(v)) cost += COST.intruder
      }
      cost += COST.groupCell * ((x1 - x0 + 1) * (y1 - y0 + 1) - g.list.length)
      if (g.halfTitle === 0) continue
      const middle = (x0 + x1) / 2
      for (const [a, b] of lines) {
        const above = Y[a] < y0 ? a : b
        const below = above === a ? b : a
        if (Y[above] >= y0 || Y[below] < y0) continue
        const at = X[above] + ((X[below] - X[above]) * (y0 - 0.5 - Y[above])) / (Y[below] - Y[above])
        if (at > middle - g.halfTitle && at < middle + g.halfTitle) cost += COST.title
      }
    }
    let x0 = cols, y0 = rows, x1 = -1, y1 = -1
    for (let v = 0; v < n; v++) {
      if (X[v] < x0) x0 = X[v]
      if (X[v] > x1) x1 = X[v]
      if (Y[v] < y0) y0 = Y[v]
      if (Y[v] > y1) y1 = Y[v]
    }
    return cost + COST.cell * (x1 - x0 + 1) * (y1 - y0 + 1)
  }
  const touched = new Uint8Array(lines.length)
  /** Everything a move of `v` (and `w`, when it takes its place) can change. */
  const around = (v: number, w: number): number => {
    const mine = w < 0 ? linesOf[v] : linesOf[v].concat(linesOf[w])
    for (const i of mine) touched[i] = 1
    let cost = boxes()
    for (let i = 0; i < lines.length; i++) {
      if (!touched[i]) {
        if (onLine(i, v)) cost += COST.through
        if (w >= 0 && onLine(i, w)) cost += COST.through
        continue
      }
      cost += reach(i)
      for (let j = 0; j < lines.length; j++) if ((!touched[j] || j > i) && crosses(i, j)) cost += 1
      for (let u = 0; u < n; u++) if (onLine(i, u)) cost += COST.through
    }
    for (const i of mine) touched[i] = 0
    return cost
  }

  const random = randomFrom(seed)
  let cost = 0
  let best = 0
  let bestX = X.slice()
  let bestY = Y.slice()
  for (let k = 0; k < moves; k++) {
    const left = 1 - k / moves
    const heat = 1.2 * left * left + 0.01
    const v = Math.floor(random() * n)
    const near = random() < 0.6
    const x = near ? X[v] + Math.floor(random() * 3) - 1 : Math.floor(random() * cols)
    const y = near ? Y[v] + Math.floor(random() * 3) - 1 : Math.floor(random() * rows)
    if (x < 0 || y < 0 || x >= cols || y >= rows || (x === X[v] && y === Y[v])) continue
    const w = cell[y * cols + x]
    const fromX = X[v]
    const fromY = Y[v]
    const before = around(v, w)
    X[v] = x
    Y[v] = y
    if (w >= 0) {
      X[w] = fromX
      Y[w] = fromY
    }
    const change = around(v, w) - before
    if (change > 0 && random() >= Math.exp(-change / heat)) {
      X[v] = fromX
      Y[v] = fromY
      if (w >= 0) {
        X[w] = x
        Y[w] = y
      }
      continue
    }
    cell[y * cols + x] = v
    cell[fromY * cols + fromX] = w
    cost += change
    if (cost < best - 1e-9) {
      best = cost
      bestX = X.slice()
      bestY = Y.slice()
    }
  }

  return (gapX, gapY) => spread(nodes, zones, bestX, bestY, cols, rows, gapX, gapY)
}

/** From cells to pixels: a column is as wide as its widest shape, an empty one has no
 * width, and a group's border adds its padding where the group starts and ends. */
function spread(
  nodes: readonly PlaceNode[],
  zones: ReadonlyArray<{ list: number[]; padding: PlaceGroup['padding'] }>,
  X: Int32Array,
  Y: Int32Array,
  cols: number,
  rows: number,
  gapX: number,
  gapY: number,
): Map<string, Box> {
  const width = new Array<number>(cols).fill(0)
  const height = new Array<number>(rows).fill(0)
  nodes.forEach((node, i) => {
    width[X[i]] = Math.max(width[X[i]], node.width)
    height[Y[i]] = Math.max(height[Y[i]], node.height)
  })
  const beforeCol = new Array<number>(cols + 1).fill(0)
  const beforeRow = new Array<number>(rows + 1).fill(0)
  for (const { list, padding } of zones) {
    const xs = list.map((i) => X[i])
    const ys = list.map((i) => Y[i])
    beforeCol[Math.min(...xs)] += padding.side
    beforeCol[Math.max(...xs) + 1] += padding.side
    beforeRow[Math.min(...ys)] += padding.top
    beforeRow[Math.max(...ys) + 1] += padding.bottom
  }
  const starts = (sizes: number[], before: number[], gap: number): number[] => {
    let at = 0
    return sizes.map((size, i) => {
      at += before[i]
      const start = at
      if (size > 0) at += size + gap
      return start
    })
  }
  const left = starts(width, beforeCol, gapX)
  const top = starts(height, beforeRow, gapY)
  return new Map(nodes.map((node, i) => [node.id, {
    x: Math.round(left[X[i]] + (width[X[i]] - node.width) / 2),
    y: Math.round(top[Y[i]] + (height[Y[i]] - node.height) / 2),
    width: node.width,
    height: node.height,
  }]))
}
