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

// What the background search looks for, and what it may put in place of the quick
// result.

import type { Diagram } from '../../../types'
import { buildLayoutGraph, layeringEdges, type LayoutContext, type LayoutSolution } from '../graph'
import type { LayoutMetrics } from '../metrics'
import { better } from '../solution'

/** Two centres closer than this are on one row, or in one column. */
const LEVEL = 20

/** What a reader sees as wrong in a drawing. */
export function visibleDefects(m: LayoutMetrics): number {
  return m.edgeCrossings + m.mergedEdges + m.selfOverlaps + m.edgeNodeOverlaps + m.labelOverlaps
    + m.headerBandHits + m.groupStraddles + m.boundaryViolations + m.nodeOverlaps
}

/** Fewer shapes leave nothing to rearrange; more were not measured. */
const SHAPES = { least: 3, most: 60 }
/** A step must end well before a layout worker is given up for stuck (30 s,
 * layoutRunner.ts), on a slow computer too. The slowest measured, 20 shapes with 120
 * lines, took 7.4 s of CPU on a busy Mac (2026-12-24); with 80 lines, 4.3 s. */
const MOST_LINES = 100
/** Points a better layout must save, besides leaving fewer defects: one crossing less can
 * be paid with a much larger page. */
const WORTH_MOVING = 10
/** One more line may read against the page for this many lines. */
const LINES_PER_UPTURN = 20
/** How long the lines of a better layout may be, all together, for those of the quick one.
 * Without this limit big-bank-plc "Components" lost two crossings of three for lines twice
 * as long, in twice the room. Measured 2026-12-25 on the 50 example views, over six
 * simulated imports that did not serve to choose the limit (each draws other ids, which
 * changes both layouts): 23.8 crossings become 18.2, or 12.3 without the limit. Most of
 * the difference is that one view, which three of the files hold. */
const LINE_LENGTH = 1.1

export function worthSearching(diagram: Diagram, quick: LayoutSolution): boolean {
  const n = diagram.objectIds.length
  return n >= SHAPES.least && n <= SHAPES.most && quick.metrics.edgeCount <= MOST_LINES && visibleDefects(quick.metrics) > 0
}

/** What the search may not make worse, whatever the score says. */
export interface SearchBounds {
  crossings: number
  against: number
  lineLength: number
}

const crossings = (m: LayoutMetrics): number => m.edgeCrossings + m.mergedEdges

export function searchBounds(diagram: Diagram, ctx: LayoutContext, quick: LayoutSolution): SearchBounds {
  return {
    crossings: crossings(quick.metrics),
    against: againstReading(diagram, ctx, quick.layouts) + Math.floor(quick.metrics.edgeCount / LINES_PER_UPTURN),
    lineLength: quick.metrics.totalEdgeLength * LINE_LENGTH,
  }
}

export function withinBounds(diagram: Diagram, ctx: LayoutContext, found: LayoutSolution, bounds: SearchBounds): boolean {
  return crossings(found.metrics) <= bounds.crossings
    && found.metrics.totalEdgeLength <= bounds.lineLength
    && againstReading(diagram, ctx, found.layouts) <= bounds.against
}

/** Every shape moves again under the user's eyes: only for something they can see. */
export function clearlyBetter(found: LayoutSolution, quick: LayoutSolution): boolean {
  return visibleDefects(found.metrics) < visibleDefects(quick.metrics)
    && better(found, quick) === found
    && quick.metrics.score - found.metrics.score >= WORTH_MOVING
}

/** How many pairs of shapes read against the page: upwards, or leftwards when the
 * drawing runs that way better. People come first, as in every layout (graph.ts
 * `layeringEdges`). */
export function againstReading(diagram: Diagram, ctx: LayoutContext, layouts: LayoutSolution['layouts']): number {
  const objectById = new Map(ctx.objects.map((o) => [o.id, o]))
  const { edges } = buildLayoutGraph(diagram, objectById, ctx.groups, ctx.connections)
  let up = 0
  let left = 0
  for (const e of layeringEdges(edges, (id) => objectById.get(id)?.type === 'actor')) {
    const from = layouts[e.fromId]
    const to = layouts[e.toId]
    if (!from || !to || e.fromId === e.toId) continue
    if (from.position.y + from.size.height / 2 > to.position.y + to.size.height / 2 + LEVEL) up++
    if (from.position.x + from.size.width / 2 > to.position.x + to.size.width / 2 + LEVEL) left++
  }
  return Math.min(up, left)
}
