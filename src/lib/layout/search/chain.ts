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

// One step of the background search that follows a quick Auto-layout: a free
// placement (place.ts), drawn with more or less room, each drawing routed and scored
// like any other candidate. Runs in a layout worker.

import type { Diagram } from '../../../types'
import {
  buildLayoutGraph,
  groupPadding,
  layeringEdges,
  nestGroups,
  splitIsolatedNodes,
  type LayoutContext,
  type LayoutSolution,
} from '../graph'
import { headerTextWidth } from '../metrics'
import { better, completeBoxes, routeAndScore } from '../solution'
import { withinBounds, type SearchBounds } from './judge'
import { placeFreely, type PlaceOptions } from './place'

/** Room between columns and rows: the least that reads well, then more for the
 * labels, one way or both. */
const SPREADS = [[70, 70], [110, 70], [70, 110], [110, 110]] as const

/** The best drawing of one free placement, or null when none stays within `bounds`. */
export function runChain(
  diagram: Diagram,
  ctx: LayoutContext,
  options: PlaceOptions,
  bounds: SearchBounds,
): LayoutSolution | null {
  const objectById = new Map(ctx.objects.map((o) => [o.id, o]))
  const groupById = new Map(ctx.groups.map((g) => [g.id, g]))
  const isActor = (id: string) => objectById.get(id)?.type === 'actor'
  // By id: two people's stores may hold the same connections in another order.
  const connections = [...ctx.connections].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const { nodes, edges } = buildLayoutGraph(diagram, objectById, ctx.groups, connections)
  const nesting = nestGroups(diagram, ctx.groups, new Set(nodes.map((n) => n.id)), ctx.groupDepths)
  const { connected, isolated } = splitIsolatedNodes(nodes, edges, new Set([...nesting.membersOf.values()].flat()))
  const spread = placeFreely({
    nodes: connected,
    edges: layeringEdges(edges, isActor),
    groups: nesting.ids.map((id) => {
      const group = groupById.get(id)!
      return {
        members: nesting.membersOf.get(id)!,
        padding: groupPadding(group),
        // Only a parent wrapper's title is centred; the others sit top-left (graph.ts
        // `modelGroupBoundaries`).
        titleWidth: group.parentObjectId ? headerTextWidth(group.name, group.type, group.description) : 0,
      }
    }),
  }, options)
  let best: LayoutSolution | null = null
  for (const [gapX, gapY] of SPREADS) {
    const objectBoxes = spread(gapX, gapY)
    const placed = completeBoxes(diagram, ctx, nesting, isolated, edges, objectBoxes)
    const drawn = routeAndScore(diagram, ctx, edges, objectBoxes, placed, `search-${options.seed}-${gapX}x${gapY}`)
    if (withinBounds(diagram, ctx, drawn, bounds)) best = best ? better(best, drawn) : drawn
  }
  return best
}
