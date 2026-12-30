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

// What the ELK portfolio and the background search both do once their shapes have a
// place: box the groups, route the connections on the geometry the canvas draws,
// score the result and rank it, so both are judged on the same terms.

import type { Connection, Diagram } from '../../types'
import { connectionProtocol } from '../diagrams/diagramDetails'
import { protocolSize } from '../../canvas/connectionLabelLayout'
import type { Box } from './geometry'
import {
  boundaryGroupsOf,
  contentBounds,
  deriveGroupBoxes,
  groupTextBands,
  makeRoomForLabels,
  measureLaidOut,
  modelGroupBoundaries,
  packIsolatedBelow,
  type EffectiveEdge,
  type GroupNesting,
  type LayoutContext,
  type LayoutLabel,
  type LayoutSolution,
} from './graph'
import type { LayoutNodeInput } from './engine'
import { groupHeaderBandHeight, headerTextWidth, type BoundaryBox, type LayoutMetrics } from './metrics'
import { layEdges, shapePreferenceOf } from './router'

/** What `completeBoxes` adds to the shapes: the group boxes, and how much wider the
 * page became for the labels. */
export interface CompletedBoxes {
  labelById: Map<string, LayoutLabel>
  groupBoxes: Map<string, Box>
  labelRoom: number
}

/** Round the shapes placed so far, make room for the labels, derive the group boxes,
 * and add the unconnected shapes below (`objectBoxes` is completed in place). */
export function completeBoxes(
  diagram: Diagram,
  { groups, connections }: LayoutContext,
  nesting: GroupNesting,
  isolated: LayoutNodeInput[],
  edges: readonly EffectiveEdge[],
  objectBoxes: Map<string, Box>,
): CompletedBoxes {
  // Whole pixels, then every group box from its members, by the rules the canvas
  // draws it with (graph.ts deriveGroupBoxes), shared with the custom engine.
  // ELK's own compound box is fractional (members 30.5px in, width 245.5) and,
  // rounded apart from its members, came back a pixel off on re-import whenever a
  // strategy with fractional offsets won (roundTrip.test: no-views Containers-2
  // -54,-95 vs -55,-95; big-bank SystemLandscape -54,-23 vs -54,-24).
  for (const b of objectBoxes.values()) {
    b.x = Math.round(b.x)
    b.y = Math.round(b.y)
  }
  // Here and not in one engine: the background search spaces its columns without
  // looking at the labels, and would put them back under the shapes.
  const labelById = layoutLabels(diagram, connections)
  const labelRoom = makeRoomForLabels(objectBoxes, edges, labelById)
  // Every group with a member on the diagram gets a box — a one-member model group
  // too. The legacy two-member rule left it out of the result, so the canvas kept
  // drawing its PRE-layout box (imported groups are autoSize:false) around a member
  // that had moved: 12 of 13 deployment nodes on big-bank LiveDeployment.
  const groupBoxes = deriveGroupBoxes(nesting, groups, objectBoxes)

  // The isolated field: a uniform grid below the wired content, sized so the whole
  // page approaches the 1.6 target aspect. Grid boxes join objectBoxes so routing
  // obstacles, persisted layouts and metrics all see them.
  if (isolated.length > 0) {
    packIsolatedBelow(isolated, contentBounds(objectBoxes, groupBoxes), objectBoxes)
  }
  return { groupBoxes, labelRoom, labelById }
}

/** Layout jobs and the preview reserve space for the text the diagram draws.
 * Never shorten a shared relationship in the model to lay out a single view. */
export function layoutLabels(diagram: Diagram, connections: readonly Connection[]) {
  const labels = new Map<string, LayoutLabel>()
  const compact = diagram.detailsOnHover === true
  for (const connection of connections) {
    const label = compact ? connectionProtocol(connection) : connection.label
    if (!label) continue
    if (compact && !label.includes('\n')) {
      const { width, height } = protocolSize(label)
      labels.set(connection.id, { label, labelSize: { width, height } })
    } else labels.set(connection.id, { label })
  }
  return labels
}

/** Route every connection of the diagram around these boxes, and score the drawing. */
export function routeAndScore(
  diagram: Diagram,
  ctx: LayoutContext,
  edges: readonly EffectiveEdge[],
  objectBoxes: Map<string, Box>,
  { groupBoxes, labelRoom, labelById }: CompletedBoxes,
  source: string,
): LayoutSolution {
  const boundaries = boundaryGroupsOf(diagram, ctx.groups, new Set(objectBoxes.keys()))
  const groupById = new Map(ctx.groups.map((g) => [g.id, g]))

  // Boundary descriptors (with their reserved top header bands) — computed BEFORE
  // routing so the soft zones can steer detours clear of the group's centered header,
  // as `measureDiagram` does on the persisted state. Deliberately NOT identical to
  // it: candidates are also scored on the MODEL-level groups (modelGroupBoundaries),
  // which measureDiagram leaves out because imported deployment views overlap by
  // design — see that function's note.
  const boundaryDescs: BoundaryBox[] = boundaries
    .map((b) => {
      const box = groupBoxes.get(b.id)
      const group = groupById.get(b.id)
      return box && group
        ? {
            ...box,
            memberIds: new Set(b.memberIds),
            headerBandHeight: groupHeaderBandHeight(group),
            headerTextWidth: headerTextWidth(group.name, group.type, group.description),
          }
        : null
    })
    .filter((b): b is NonNullable<typeof b> => b !== null)
  boundaryDescs.push(...modelGroupBoundaries(diagram, ctx.groups, (id) => groupBoxes.get(id)))
  const softZones = groupTextBands(boundaryDescs)

  const { laid, connPatches } = layEdges(edges, objectBoxes, softZones, shapePreferenceOf(diagram))

  const { edgeGeoms, metrics, labelPlacements } = measureLaidOut(objectBoxes, laid, labelById, boundaryDescs)
  // Persist the de-collided label positions onto the connections so the canvas draws
  // each label exactly where the metric scored it (clear of other labels/nodes).
  for (const [id, pl] of labelPlacements) {
    const patch = connPatches[id]
    if (patch) {
      patch.labelPosition = pl.t
      patch.labelOffset = pl.offset
    }
  }

  const layouts: LayoutSolution['layouts'] = {}
  for (const [id, b] of objectBoxes) {
    layouts[id] = { position: { x: Math.round(b.x), y: Math.round(b.y) }, size: { width: b.width, height: b.height } }
  }
  for (const [id, b] of groupBoxes) {
    layouts[id] = {
      position: { x: Math.round(b.x), y: Math.round(b.y) },
      size: { width: Math.round(b.width), height: Math.round(b.height) },
    }
  }

  return { source, layouts, connPatches, edgeGeoms, metrics: { ...metrics, labelRoom } }
}

/** A laid-out result passes the hard "no overlaps / no spaghetti" gates.
 *
 * `labelOverlaps` is deliberately NOT a gate: labels are actively de-collided
 * (`placeLabels`) and otherwise governed by the weighted score (label weight 15 ≪
 * descBand 150). Making it a gate let a label-clean candidate beat a lower-score one
 * REGARDLESS of score — so de-collision could flip selection onto a layout that
 * sacrificed the description band (descBand 0→3) just to clear residual labels. Let
 * the score arbitrate label vs. band vs. bends instead. */
export function passesGates(m: LayoutMetrics): boolean {
  return (
    m.nodeOverlaps === 0 &&
    m.minGap > 0 &&
    m.edgeNodeOverlaps === 0 &&
    m.boundaryViolations === 0 &&
    m.hubSpread >= 0.5 &&
    m.edgeCrossings <= Math.max(1, Math.ceil(m.edgeCount * 0.35))
  )
}

/** Hard, non-negotiable violations: overlapping shapes, edges through shapes, or
 * external nodes trapped inside a system/container boundary box. */
export function hardViolations(m: LayoutMetrics): number {
  return m.nodeOverlaps + m.edgeNodeOverlaps + m.boundaryViolations + (m.minGap <= 0 ? 1 : 0)
}

/** Rank: fewest hard violations first, then gate-passers, then lowest score. */
export function better(a: LayoutSolution, b: LayoutSolution): LayoutSolution {
  const ha = hardViolations(a.metrics)
  const hb = hardViolations(b.metrics)
  if (ha !== hb) return ha < hb ? a : b
  const pa = passesGates(a.metrics)
  const pb = passesGates(b.metrics)
  if (pa !== pb) return pa ? a : b
  return a.metrics.score <= b.metrics.score ? a : b
}
