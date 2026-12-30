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

// Shared layout helpers used by BOTH the custom engine path (index.ts) and the
// ELK path (elk/). Kept separate to avoid an index↔elk import cycle.
//
// - buildLayoutGraph: the diagram's object nodes + the *effective* edge set
//   (declared connections among visible nodes, plus connections rolled up to a
//   visible ancestor — mirrors runtime lower-connections).
// - measureLaidOut: score a set of placed boxes + styled edges using the FAITHFUL
//   canvas geometry (so metrics see the same curves the canvas draws).

import type { C4Object, Connection, Diagram, Group, Position, Size } from '../../types'
import { autoSizedInnerGroupIds, isAutoSized } from '../groupNesting'
import { besideOffset, fitsOnLine, LABEL_OFFSET_LIMIT, settleLabelOffset } from '../../canvas/connectionLabelLayout'
import { connectionLanes, laneEnds, type Lane } from '../../canvas/connectionLanes'
import { arrowheadBox, pathLength } from '../../canvas/connectionStroke'
import type { LayoutEdgeInput, LayoutNodeInput } from './engine'
import {
  buildSegments,
  connectionGeometry,
  edgePoint,
  pathPointAt,
  pathTangentAt,
  polylineLength,
  resolveEndpoints,
  type Box,
  type CubicSeg,
  type EdgeStyle,
  type LineShape,
  type Pt,
} from './geometry'
import {
  computeMetrics,
  GROUP_FOOTER_PAD,
  GROUP_SIDE_PAD,
  GROUP_STD_PAD_TOP,
  groupHeaderBandHeight,
  groupTitleMinWidth,
  headerBandRect,
  headerTextWidth,
  labelRect,
  polylineExtent,
  rectsOverlap,
  segmentIntersectsRect,
  type BoundaryBox,
  type EdgeGeom,
  type LayoutMetrics,
  type Rect,
} from './metrics'

/** A per-connection style patch produced by a layout (applied to the model). */
export interface ConnPatch {
  waypoints?: Pt[]
  fromAnchor?: number
  toAnchor?: number
  lockedToAnchors?: boolean
  shape?: LineShape
  /** De-collided label placement (t along path, perpendicular offset) so the canvas
   * draws the label where the layout scored it clear of other labels/nodes. */
  labelPosition?: number
  labelOffset?: number
}

/** A full layout candidate for one diagram (from ELK or the custom engine). */
export interface LayoutSolution {
  /** Strategy id (e.g. 'ortho-ns-down') or 'custom'. */
  source: string
  layouts: Record<string, { position: Position; size: Size }>
  /** real connection id → style patch. */
  connPatches: Record<string, ConnPatch>
  edgeGeoms: EdgeGeom[]
  metrics: LayoutMetrics
}

export interface LayoutContext {
  objects: C4Object[]
  connections: Connection[]
  groups: Group[]
  /** Nesting depth per group, when the caller knows it (the Structurizr JSON
   *  importer does: deployment nodes, group paths). Decides which of two groups
   *  with the SAME members is the outer one — see {@link nestGroups}. */
  groupDepths?: Readonly<Record<string, number>>
}

export interface EffectiveEdge extends LayoutEdgeInput {
  /** True when `id` is a real Connection id (so styling can be written back). */
  real: boolean
}

/** A placed + styled edge ready for faithful measurement / rendering. */
export interface LaidEdge {
  id: string
  fromId: string
  toId: string
  real: boolean
  waypoints?: Pt[]
  shape?: LineShape
  fromAnchor?: number
  toAnchor?: number
  lockedToAnchors?: boolean
}

// ── graph complexity + disconnected-field handling ───────────────────────────

/** Structural profile of one diagram's layout graph — computed BEFORE layout so the
 * ELK parameters (and the isolated-node handling) adapt to what they're laying out
 * instead of one-size-fits-all. */
export interface GraphComplexity {
  nodeCount: number
  edgeCount: number
  /** Degree-0 nodes — no effective edge touches them. */
  isolatedCount: number
  /** Connected components among the non-isolated nodes. */
  componentCount: number
  maxDegree: number
  /** Effective edges per CONNECTED node (wiring density). */
  density: number
}

export function analyzeGraphComplexity(nodes: LayoutNodeInput[], edges: LayoutEdgeInput[]): GraphComplexity {
  const degree = new Map<string, number>()
  for (const n of nodes) degree.set(n.id, 0)
  const adj = new Map<string, string[]>()
  for (const e of edges) {
    if (e.fromId === e.toId || !degree.has(e.fromId) || !degree.has(e.toId)) continue
    degree.set(e.fromId, degree.get(e.fromId)! + 1)
    degree.set(e.toId, degree.get(e.toId)! + 1)
    ;(adj.get(e.fromId) ?? adj.set(e.fromId, []).get(e.fromId)!).push(e.toId)
    ;(adj.get(e.toId) ?? adj.set(e.toId, []).get(e.toId)!).push(e.fromId)
  }
  let isolatedCount = 0
  let maxDegree = 0
  for (const d of degree.values()) {
    if (d === 0) isolatedCount++
    maxDegree = Math.max(maxDegree, d)
  }
  // BFS component count over non-isolated nodes.
  let componentCount = 0
  const seen = new Set<string>()
  for (const n of nodes) {
    if (degree.get(n.id) === 0 || seen.has(n.id)) continue
    componentCount++
    const queue = [n.id]
    seen.add(n.id)
    while (queue.length) {
      const cur = queue.pop()!
      for (const nb of adj.get(cur) ?? []) {
        if (!seen.has(nb)) {
          seen.add(nb)
          queue.push(nb)
        }
      }
    }
  }
  const connectedCount = nodes.length - isolatedCount
  return {
    nodeCount: nodes.length,
    edgeCount: edges.length,
    isolatedCount,
    componentCount,
    maxDegree,
    density: connectedCount > 0 ? Math.round((edges.length / connectedCount) * 100) / 100 : 0,
  }
}

/**
 * Split a diagram's nodes into the CONNECTED subgraph (fed to the layered engine)
 * and the ISOLATED field (degree-0 nodes, packed into a grid afterwards). Nodes in
 * `keepIds` (members of any on-diagram group) are never extracted even at degree 0:
 * group boxes are derived from member positions, so pulling a member into the grid
 * would drag its group's box over the field.
 *
 * Why: both engines string degree-0 nodes into one long trailing row, so a diagram
 * with a large unconnected population (e.g. a component gallery) lays out as an
 * unusable ~8:1 sliver. ELK's component packing does NOT fix this — measured on a
 * 60-node/31-edge view, every combination of separateConnectedComponents /
 * model-order / wrapping options still rowed the singletons (aspect 7.5–9). A
 * deterministic aspect-aware grid below the wired content is both readable and
 * perfectly aligned.
 */
export function splitIsolatedNodes(
  nodes: LayoutNodeInput[],
  edges: LayoutEdgeInput[],
  keepIds: Set<string>,
): { connected: LayoutNodeInput[]; isolated: LayoutNodeInput[] } {
  const degree = new Map<string, number>()
  for (const n of nodes) degree.set(n.id, 0)
  for (const e of edges) {
    if (e.fromId === e.toId) continue
    if (degree.has(e.fromId)) degree.set(e.fromId, degree.get(e.fromId)! + 1)
    if (degree.has(e.toId)) degree.set(e.toId, degree.get(e.toId)! + 1)
  }
  const connected: LayoutNodeInput[] = []
  const isolated: LayoutNodeInput[] = []
  for (const n of nodes) {
    if (degree.get(n.id) === 0 && !keepIds.has(n.id)) isolated.push(n)
    else connected.push(n)
  }
  return { connected, isolated }
}

/** Union bounding box over any number of box maps (null when all empty). */
export function contentBounds(...maps: Array<Map<string, Box>>): Box | null {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const m of maps) {
    for (const b of m.values()) {
      x0 = Math.min(x0, b.x)
      y0 = Math.min(y0, b.y)
      x1 = Math.max(x1, b.x + b.width)
      y1 = Math.max(y1, b.y + b.height)
    }
  }
  if (!Number.isFinite(x0)) return null
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

// Grid cell gaps for the isolated field (match the root nodeNode spacing feel) and
// the clear corridor between the wired content and the field below it.
const GRID_GAP_X = 40
const GRID_GAP_Y = 40
const ISOLATED_FIELD_GAP = 80
/** The aspect the packed page aims for — same target as `elk.aspectRatio`. */
const TARGET_ASPECT = 1.6

/**
 * Pack the isolated nodes into a uniform-cell grid placed BELOW the laid-out
 * content (`bounds`, or at the origin when there is none), writing their boxes into
 * `out`. The column count is chosen so the OVERALL page (content + gap + grid)
 * lands as close as possible to the 1.6 target aspect — never a one-row sliver.
 * Uniform cells mean every row and column shares exact axes (aligned by
 * construction).
 */
export function packIsolatedBelow(
  isolated: LayoutNodeInput[],
  bounds: Box | null,
  out: Map<string, Box>,
): void {
  if (isolated.length === 0) return
  const cellW = Math.max(...isolated.map((n) => n.width))
  const cellH = Math.max(...isolated.map((n) => n.height))
  const count = isolated.length
  const gridW = (c: number) => c * cellW + (c - 1) * GRID_GAP_X
  const gridH = (c: number) => {
    const rows = Math.ceil(count / c)
    return rows * cellH + (rows - 1) * GRID_GAP_Y
  }
  let cols = 1
  let bestDelta = Infinity
  for (let c = 1; c <= count; c++) {
    const w = bounds ? Math.max(bounds.width, gridW(c)) : gridW(c)
    const h = bounds ? bounds.height + ISOLATED_FIELD_GAP + gridH(c) : gridH(c)
    const delta = Math.abs(w / h - TARGET_ASPECT)
    if (delta < bestDelta - 1e-9) {
      bestDelta = delta
      cols = c
    }
  }
  const x0 = bounds ? bounds.x : 24
  const y0 = (bounds ? bounds.y + bounds.height + ISOLATED_FIELD_GAP : 24)
  isolated.forEach((n, i) => {
    const col = i % cols
    const row = Math.floor(i / cols)
    out.set(n.id, {
      x: Math.round(x0 + col * (cellW + GRID_GAP_X) + (cellW - n.width) / 2),
      y: Math.round(y0 + row * (cellH + GRID_GAP_Y) + (cellH - n.height) / 2),
      width: n.width,
      height: n.height,
    })
  })
}

/**
 * Snap nearly-aligned boxes onto shared axes: row centres within `threshold` px of
 * each other collapse to their mean (then the same for column centres). Fixes the
 * "shapes are not aligned when they could be" defect — near-miss rows/columns from
 * balanced placement or mixed node heights land on ONE crisp axis.
 *
 * Guard rails: a cluster only snaps when its total spread is within `threshold`
 * (no chain drift), only boxes in the same `zoneOf` partition snap together (a
 * boundary member can't be dragged toward an outside row — zones are the compound
 * id or root), and a whole axis pass is reverted if it introduces any new overlap.
 */
export function snapAlignBoxes(
  boxes: Map<string, Box>,
  zoneOf: (id: string) => string,
  threshold = 10,
): void {
  const overlapCount = (): number => {
    const list = [...boxes.values()]
    let n = 0
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]
        const b = list[j]
        if (a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y) n++
      }
    }
    return n
  }

  for (const axis of ['y', 'x'] as const) {
    const before = overlapCount()
    const saved = new Map<string, number>()
    const entries = [...boxes.entries()]
      .map(([id, b]) => ({ id, b, c: axis === 'y' ? b.y + b.height / 2 : b.x + b.width / 2, zone: zoneOf(id) }))
      .sort((p, q) => p.c - q.c || (p.id < q.id ? -1 : 1))
    let i = 0
    while (i < entries.length) {
      // Grow a same-zone cluster while the TOTAL spread stays within the threshold.
      let j = i + 1
      while (
        j < entries.length &&
        entries[j].zone === entries[i].zone &&
        entries[j].c - entries[i].c <= threshold
      ) j++
      if (j - i >= 2) {
        const cluster = entries.slice(i, j)
        const mean = Math.round(cluster.reduce((s, e) => s + e.c, 0) / cluster.length)
        for (const e of cluster) {
          if (axis === 'y') {
            saved.set(e.id, e.b.y)
            e.b.y = Math.round(mean - e.b.height / 2)
          } else {
            saved.set(e.id, e.b.x)
            e.b.x = Math.round(mean - e.b.width / 2)
          }
        }
      }
      i = j
    }
    if (saved.size && overlapCount() > before) {
      // The snap collided something — revert this axis pass entirely.
      for (const [id, v] of saved) {
        const b = boxes.get(id)!
        if (axis === 'y') b.y = v
        else b.x = v
      }
    }
  }
}

/**
 * The edges a layered engine should RANK on — not the edges it draws. Both engines
 * only place nodes here (every connection is re-routed afterwards), so the ranking
 * graph is free to encode C4 reading conventions instead of raw arrow direction:
 *
 * - People come first. An edge INTO an actor from a non-actor ("the system notifies
 *   the agent") is ranked actor → system, so people are SOURCES of the ranking graph
 *   and an unwrapped layered layout puts them in its first layer (top in DOWN, left
 *   in RIGHT) — the canonical C4 context arrangement. Ranking on arrow direction put
 *   a notified person BELOW the system and split the people across rows (PRET
 *   `FSSystemContext`: Animatrice and Agent ended up under Microsoft Power Platform,
 *   Programmeur and Employé above it). This is a ranking input, not a guarantee:
 *   row wrapping or a compound can still move a person, and no score term rewards
 *   people-first, so such a candidate can win.
 * - A reciprocal pair (A→B and B→A) is one relationship for placement. Keeping both
 *   hands the engine a 2-cycle whose arbitrary break decides which of the two nodes
 *   goes first; collapsing it lets the rest of the graph (and rule 1) decide.
 */
export function layeringEdges(edges: LayoutEdgeInput[], isActor: (id: string) => boolean): LayoutEdgeInput[] {
  const out: LayoutEdgeInput[] = []
  const seen = new Set<string>()
  for (const e of edges) {
    let fromId = e.fromId
    let toId = e.toId
    if (isActor(toId) && !isActor(fromId)) [fromId, toId] = [toId, fromId]
    const key = fromId < toId ? `${fromId}|${toId}` : `${toId}|${fromId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ id: e.id, fromId, toId })
  }
  return out
}

export function buildLayoutGraph(
  diagram: Diagram,
  objectById: Map<string, C4Object>,
  groups: Group[],
  connections: Connection[],
): { nodes: LayoutNodeInput[]; edges: EffectiveEdge[] } {
  const nodeSet = new Set(diagram.objectIds.filter((id) => objectById.has(id)))

  // Map each object to a boundary/group it belongs to on this diagram (clustering).
  const groupOf = new Map<string, string>()
  for (const gid of diagram.groupIds) {
    const g = groups.find((x) => x.id === gid)
    if (!g) continue
    for (const oid of g.objectIds) {
      if (nodeSet.has(oid) && !groupOf.has(oid)) groupOf.set(oid, gid)
    }
  }

  const nodes: LayoutNodeInput[] = []
  for (const id of nodeSet) {
    const o = objectById.get(id)!
    nodes.push({ id, width: o.size.width, height: o.size.height, groupId: groupOf.get(id) })
  }

  const visible = (objId: string): string | null => {
    let cur: string | undefined = objId
    const guard = new Set<string>()
    while (cur && !nodeSet.has(cur)) {
      if (guard.has(cur)) return null
      guard.add(cur)
      cur = objectById.get(cur)?.parentId
    }
    return cur && nodeSet.has(cur) ? cur : null
  }

  const edges: EffectiveEdge[] = []
  const pairSeen = new Map<string, number>()
  const drawn = new Set(diagram.connectionIds)
  for (const c of connections) {
    const vf = visible(c.fromId)
    const vt = visible(c.toId)
    if (!vf || !vt || vf === vt) continue
    const real = vf === c.fromId && vt === c.toId
    const key = `${vf}→${vt}`
    const existing = pairSeen.get(key)
    if (existing != null) {
      const prev = edges[existing]
      // A real edge replaces an implied one, and a DRAWN real edge replaces one this
      // diagram does not draw — the slot belongs to a line the canvas shows.
      if (real && (!prev.real || (!drawn.has(prev.id) && drawn.has(c.id)))) {
        edges[existing] = { id: c.id, fromId: vf, toId: vt, real: true }
      }
      // A second connection DRAWN on the same pair — typically a direct connection and
      // the store's rolled-up `lower` twin (PRET permit containers: Angular Web App -
      // Employé → Node.js API, twice) — is its own line on the canvas. Dropping it here
      // left it un-laid-out: never anchored, never re-routed, drawn over its twin with
      // whatever routing it last had. Kept as a parallel edge, it gets its own lane.
      // Only when both are drawn: an undrawn twin would push a lane for no line.
      else if (real && prev.real && drawn.has(prev.id) && drawn.has(c.id)) {
        edges.push({ id: c.id, fromId: vf, toId: vt, real: true })
      }
      continue
    }
    pairSeen.set(key, edges.length)
    edges.push({ id: real ? c.id : `implied:${c.id}`, fromId: vf, toId: vt, real })
  }

  return { nodes, edges }
}

/**
 * The part of a layout context one diagram's layout can read — what a layout
 * worker is sent instead of the whole model (which can hold tens of thousands
 * of objects). Kept: the diagram's objects; every connection whose two ends roll
 * up (parentId chain) to two different objects of the diagram, as
 * {@link buildLayoutGraph} rolls them; the objects on those chains; the
 * diagram's groups. Everything else is invisible to the layout.
 */
export function trimLayoutContext(diagram: Diagram, ctx: LayoutContext): LayoutContext {
  const objectById = new Map(ctx.objects.map((o) => [o.id, o]))
  const nodeSet = new Set(diagram.objectIds.filter((id) => objectById.has(id)))
  const keepObjects = new Set(nodeSet)
  const chainTo = (objId: string): string[] | null => {
    const chain: string[] = []
    let cur: string | undefined = objId
    const guard = new Set<string>()
    while (cur && !nodeSet.has(cur)) {
      if (guard.has(cur) || !objectById.has(cur)) return null
      guard.add(cur)
      chain.push(cur)
      cur = objectById.get(cur)?.parentId
    }
    return cur && nodeSet.has(cur) ? chain : null
  }
  const connections: Connection[] = []
  for (const c of ctx.connections) {
    const from = chainTo(c.fromId)
    const to = chainTo(c.toId)
    if (!from || !to) continue
    connections.push(c)
    for (const id of from) keepObjects.add(id)
    for (const id of to) keepObjects.add(id)
  }
  const groupIds = new Set(diagram.groupIds)
  return {
    objects: ctx.objects.filter((o) => keepObjects.has(o.id)),
    connections,
    groups: ctx.groups.filter((g) => groupIds.has(g.id)),
    ...(ctx.groupDepths ? { groupDepths: ctx.groupDepths } : {}),
  }
}

/**
 * Obstacle-avoiding routing on the FAITHFUL curved geometry: returns intermediate
 * waypoints so the drawn curve between `style`'s endpoints clears every obstacle
 * node (not the two endpoints). Tries the direct curve first, then a single
 * perpendicular bend at growing offsets on both sides.
 */
export function repairRoute(
  fromBox: Box,
  toBox: Box,
  style: EdgeStyle,
  obstacles: Rect[],
  softZones: Rect[] = [],
): Pt[] {
  const shrunk = obstacles
    .map((r) => ({ id: r.id, x: r.x + 2, y: r.y + 2, width: r.width - 4, height: r.height - 4 }))
    .filter((r) => r.width > 0 && r.height > 0)
  const clipCountOf = (pl: Pt[]): number => {
    // Once a shape is in the way, 145 candidates and more are counted against every
    // shape of the diagram, and few of the shapes are anywhere near one candidate.
    const [x0, y0, x1, y1] = polylineExtent(pl)
    let n = 0
    for (const r of shrunk) {
      if (r.x > x1 || r.x + r.width < x0 || r.y > y1 || r.y + r.height < y0) continue
      for (let k = 0; k + 1 < pl.length; k++) {
        if (segmentIntersectsRect(pl[k], pl[k + 1], r)) {
          n++
          break
        }
      }
    }
    return n
  }
  // Soft zones (e.g. a boundary's bottom description band) aren't hard obstacles — an
  // edge may pass through them — but a detour that avoids them reads cleaner (the
  // description stays legible). Counted as a tie-breaker AFTER clip-freedom + bounds,
  // BEFORE length, so we never fail to route but prefer routes clear of the text.
  const softHitsOf = (pl: Pt[]): number => {
    let n = 0
    for (const z of softZones) {
      for (let k = 0; k + 1 < pl.length; k++) {
        if (segmentIntersectsRect(pl[k], pl[k + 1], z)) {
          n++
          break
        }
      }
    }
    return n
  }
  const poly = (wps: Pt[]) => connectionGeometry(fromBox, toBox, { ...style, waypoints: wps }).polyline

  const directPoly = poly([])
  // The straight route wins outright only when it clears BOTH hard obstacles AND the
  // soft text zones (group titles / description bands). If it's clip-free but cuts
  // through a group's title or description text, fall through to the candidate search:
  // a gentle detour clear of the text is preferred, and the straight route still
  // competes (added as the empty-waypoint candidate below) so it wins back when no
  // clean detour exists — routing never fails.
  if (clipCountOf(directPoly) === 0 && softHitsOf(directPoly) === 0) return []

  const g0 = connectionGeometry(fromBox, toBox, { ...style, waypoints: [] })
  const a = g0.fromEdge
  const b = g0.toEdge
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len = Math.hypot(dx, dy) || 1
  const nx = -dy / len
  const ny = dx / len
  const at = (t: number): Pt => ({ x: a.x + dx * t, y: a.y + dy * t })
  const offsets = [40, 70, 100, 140, 190, 250, 320, 400]
  const round = (p: Pt): Pt => ({ x: Math.round(p.x), y: Math.round(p.y) })
  // Per-waypoint penalty (px) added to a candidate's length when ranking clip-free
  // routes: a route with an extra bend must be at least this much shorter to win, so a
  // gentle one-bend detour beats a marginally-shorter two-bend "channel". Kills the
  // "connections more complex than they should be" defect — the layout prefers the
  // straightest route that still clears every obstacle. Tuned: < a typical edge length
  // so it never overrides clearing a real obstacle (clip-freedom is gated first).
  const WAYPOINT_PENALTY = 70

  // Obstacles geometrically RELEVANT to this edge: those near the corridor between
  // its endpoints. A node on the far side of the diagram (e.g. an external sitting
  // bottom-left while this edge runs top-right) must not influence routing — if it
  // did, "route around the whole field" and the content-bounds test would both stretch
  // to enclose it, producing an absurd swoop down/around the distant node. We expand
  // the endpoints' bbox by a margin and keep only obstacles that intersect it.
  const RX0 = Math.min(fromBox.x, toBox.x) - 80
  const RY0 = Math.min(fromBox.y, toBox.y) - 80
  const RX1 = Math.max(fromBox.x + fromBox.width, toBox.x + toBox.width) + 80
  const RY1 = Math.max(fromBox.y + fromBox.height, toBox.y + toBox.height) + 80
  const relevant = obstacles.filter(
    (r) => r.x < RX1 && r.x + r.width > RX0 && r.y < RY1 && r.y + r.height > RY0,
  )

  // Content bounds = bbox of the relevant nodes (+ the two endpoints). A detour whose
  // drawn curve stays within this box (plus a small margin) reads as "routed around the
  // boxes"; one that escapes it is the "edge flies off the canvas and re-enters" defect.
  // We prefer in-bounds routes.
  let bx0 = Math.min(fromBox.x, toBox.x)
  let by0 = Math.min(fromBox.y, toBox.y)
  let bx1 = Math.max(fromBox.x + fromBox.width, toBox.x + toBox.width)
  let by1 = Math.max(fromBox.y + fromBox.height, toBox.y + toBox.height)
  for (const r of relevant) {
    bx0 = Math.min(bx0, r.x)
    by0 = Math.min(by0, r.y)
    bx1 = Math.max(bx1, r.x + r.width)
    by1 = Math.max(by1, r.y + r.height)
  }
  const M = 60
  const polyInBounds = (pl: Pt[]): boolean =>
    pl.every((p) => p.x >= bx0 - M && p.x <= bx1 + M && p.y >= by0 - M && p.y <= by1 + M)

  // The straight route competes too: we only reach here when it grazes a soft text zone
  // (it's clip-free), so it stays the fallback the ranking returns to when no detour
  // clears the text more cleanly at acceptable cost.
  const candidates: Pt[][] = [[]]

  // Which obstacles does the direct curve actually hit? Used both for targeted
  // corner detours and to route around the whole blocking *cluster* (a column of
  // stacked boxes can't be cleared by one perpendicular bend without a huge — often
  // off-canvas — offset; going around the cluster's near edge keeps the route tight).
  const blocking = shrunk.filter((r) => {
    for (let k = 0; k + 1 < directPoly.length; k++) {
      if (segmentIntersectsRect(directPoly[k], directPoly[k + 1], r)) return true
    }
    return false
  })

  // Targeted detours around each blocking node's corners / sides.
  const C = 26
  for (const r of blocking) {
    const L = r.x - C
    const R = r.x + r.width + C
    const T = r.y - C
    const B = r.y + r.height + C
    const tl = { x: L, y: T }
    const tr = { x: R, y: T }
    const bl = { x: L, y: B }
    const br = { x: R, y: B }
    candidates.push([tl], [tr], [bl], [br], [tl, tr], [bl, br], [tl, bl], [tr, br])
  }

  // Route around the whole blocking cluster: hug just past its top/bottom (for a
  // roughly-horizontal edge) or left/right (for a vertical one) so the curve clears
  // every box in the column at once, staying near the content instead of arcing far.
  if (blocking.length) {
    let ox0 = Infinity
    let oy0 = Infinity
    let ox1 = -Infinity
    let oy1 = -Infinity
    for (const r of blocking) {
      ox0 = Math.min(ox0, r.x)
      oy0 = Math.min(oy0, r.y)
      ox1 = Math.max(ox1, r.x + r.width)
      oy1 = Math.max(oy1, r.y + r.height)
    }
    const G = 28
    const topY = oy0 - G
    const botY = oy1 + G
    const leftX = ox0 - G
    const rightX = ox1 + G
    const mid = at(0.5)
    // Two-waypoint "go up/over and back down" (and the vertical analogues).
    candidates.push([{ x: a.x, y: topY }, { x: b.x, y: topY }])
    candidates.push([{ x: a.x, y: botY }, { x: b.x, y: botY }])
    candidates.push([{ x: leftX, y: a.y }, { x: leftX, y: b.y }])
    candidates.push([{ x: rightX, y: a.y }, { x: rightX, y: b.y }])
    // Single-waypoint version (cheaper curve) past each near edge.
    candidates.push([{ x: mid.x, y: topY }], [{ x: mid.x, y: botY }])
    candidates.push([{ x: leftX, y: mid.y }], [{ x: rightX, y: mid.y }])
  }

  // Route around the whole RELEVANT obstacle field (bbox of the near-corridor nodes,
  // not just the boxes the direct line hits). Going around the blocking *subset* often
  // clips a neighbour that wasn't in the subset (dense grids box every node in on all
  // sides), leaving only enormous perpendicular offsets that escape the canvas as the
  // sole clip-free routes. A path that clears the relevant field's near edge is clip-free
  // by construction (nothing relevant lies above the field's top, etc.) and stays in
  // content bounds, so a cross-cluster edge hugs the inside of the drawing instead of
  // arcing off it. Using `relevant` (not all obstacles) keeps the loop from detouring
  // around a distant node. (Only wins when no shorter detour is clean: selection still
  // prefers the shortest in-bounds clip-free route.)
  if (relevant.length) {
    let fx0 = Infinity
    let fy0 = Infinity
    let fx1 = -Infinity
    let fy1 = -Infinity
    for (const r of relevant) {
      fx0 = Math.min(fx0, r.x)
      fy0 = Math.min(fy0, r.y)
      fx1 = Math.max(fx1, r.x + r.width)
      fy1 = Math.max(fy1, r.y + r.height)
    }
    const G = 28
    const fTop = fy0 - G
    const fBot = fy1 + G
    const fLeft = fx0 - G
    const fRight = fx1 + G
    const mid = at(0.5)
    // The riser/descender that leaves `from` (and enters `to`) must rise in a CLEAR
    // corridor — the anchor x often hugs the box's own column (clipping a stacked
    // neighbour), so we also try just past either side of each endpoint box. One of the
    // combinations threads the gap between columns (rise), runs above/below the field,
    // then drops past the grid (descend). Same idea rotated 90° for the L/R detours.
    const xsA = [a.x, fromBox.x - G, fromBox.x + fromBox.width + G]
    const xsB = [b.x, toBox.x - G, toBox.x + toBox.width + G]
    const ysA = [a.y, fromBox.y - G, fromBox.y + fromBox.height + G]
    const ysB = [b.y, toBox.y - G, toBox.y + toBox.height + G]
    for (const xa of xsA) {
      for (const xb of xsB) {
        candidates.push([{ x: xa, y: fTop }, { x: xb, y: fTop }])
        candidates.push([{ x: xa, y: fBot }, { x: xb, y: fBot }])
      }
    }
    for (const ya of ysA) {
      for (const yb of ysB) {
        candidates.push([{ x: fLeft, y: ya }, { x: fLeft, y: yb }])
        candidates.push([{ x: fRight, y: ya }, { x: fRight, y: yb }])
      }
    }
    // Single-waypoint versions (cheaper curve) for the easy cases.
    candidates.push([{ x: mid.x, y: fTop }], [{ x: mid.x, y: fBot }])
    candidates.push([{ x: fLeft, y: mid.y }], [{ x: fRight, y: mid.y }])
  }

  // Single perpendicular bend at several positions.
  for (const t of [0.5, 0.4, 0.6, 0.3, 0.7]) {
    for (const off of offsets) {
      for (const side of [1, -1]) {
        const m = at(t)
        candidates.push([{ x: m.x + nx * off * side, y: m.y + ny * off * side }])
      }
    }
  }
  // Two-bend "channel" detours (shift the middle out and back).
  for (const off of offsets) {
    for (const side of [1, -1]) {
      const p1 = at(0.28)
      const p2 = at(0.72)
      candidates.push([
        { x: p1.x + nx * off * side, y: p1.y + ny * off * side },
        { x: p2.x + nx * off * side, y: p2.y + ny * off * side },
      ])
    }
  }

  // Selection priority:
  //   1. clip-free route that stays IN content bounds, ranked by (softZone hits,
  //      length) — among in-bounds clip-free routes, prefer the one that grazes the
  //      fewest soft zones (group description bands), then the shortest,
  //   2. else shortest clip-free route (better a long detour than cutting a node),
  //   3. else the fewest-clip route.
  // (1) before (2) is what kills the off-canvas arcs: a tight in-bounds detour is
  // preferred even when a marginally shorter route would escape the canvas. The
  // soft-zone tie-break keeps a detour from diving through a group's bottom
  // description band when an equally-good route sits clear of it.
  // `cost` = drawn length + WAYPOINT_PENALTY per bend, so among equally-clean routes a
  // gentle one-bend detour beats a marginally-shorter two-bend channel (defect #1:
  // "connections more complex than they should be"). softHits stays the FIRST key, so
  // adding the penalty never re-opens the description-band masking the soft zones fixed.
  let best: Pt[] = []
  let bestClips = clipCountOf(directPoly)
  let zeroIn: Pt[] | null = null
  let zeroInSoft = Infinity
  let zeroInCost = Infinity
  let zeroAny: Pt[] | null = null
  let zeroAnyCost = Infinity
  for (const c of candidates) {
    const pl = poly(c)
    const n = clipCountOf(pl)
    if (n === 0) {
      const cost = polylineLength(pl) + WAYPOINT_PENALTY * c.length
      if (cost < zeroAnyCost) {
        zeroAnyCost = cost
        zeroAny = c
      }
      if (polyInBounds(pl)) {
        const s = softHitsOf(pl)
        if (s < zeroInSoft || (s === zeroInSoft && cost < zeroInCost)) {
          zeroInSoft = s
          zeroInCost = cost
          zeroIn = c
        }
      }
      continue
    }
    if (n < bestClips) {
      bestClips = n
      best = c
    }
  }
  return (zeroIn ?? zeroAny ?? best).map(round)
}

/** Boundary groups (system/container) on a diagram, with their on-diagram members. */
export function boundaryGroupsOf(
  diagram: Diagram,
  groups: Group[],
  nodeSet: Set<string>,
): Array<{ id: string; memberIds: string[] }> {
  const out: Array<{ id: string; memberIds: string[] }> = []
  for (const gid of diagram.groupIds) {
    const g = groups.find((x) => x.id === gid)
    if (!g || !g.parentObjectId) continue
    const memberIds = g.objectIds.filter((id) => nodeSet.has(id))
    if (memberIds.length > 0) out.push({ id: gid, memberIds })
  }
  return out
}

/** A faithful, de-collided edge-label placement. */
export interface LabelPlacement {
  /** Box CENTRE (faithful: pathPoint(t) + normal·offset) where the label is drawn. */
  at: Pt
  /** `labelPosition` (t along the path) to persist on the connection. */
  t: number
  /** `labelOffset` (perpendicular, within the canvas ±40 clamp) to persist. */
  offset: number
}

// Candidate (t, offset) placements, ordered default-first then by increasing
// deviation. Offsets stay inside the canvas ±40 clamp. Sliding t spreads the labels
// of near-parallel edges along their own paths (the dominant collision on dense
// hubs); the perpendicular offset nudges a label off a neighbour or off a node.
// On the line (0) comes first, unless the label would hide the line.
const LABEL_TS = [0.5, 0.42, 0.58, 0.36, 0.64, 0.3, 0.7, 0.25, 0.75]
const LABEL_OFFSETS = [0, 12, -12, 22, -22, 32, -32]
const LABEL_OFFSETS_BESIDE = [22, -22, 32, -32, 0]

export interface LayoutLabel {
  label: string
  labelSize?: Size
}

/**
 * Deterministic edge-label de-collision. For each labelled edge it picks the
 * (labelPosition, labelOffset) whose faithful label box (centre = pathPoint(t) +
 * normal·offset) least collides with already-placed labels, with nodes, and with the
 * `avoid` zones (boundary description bands), preferring the canvas default (0.5, 0).
 *
 * Run at the single `measureLaidOut` chokepoint so the metric, the SVG preview, and
 * the connection patches written to the model all see the SAME label positions —
 * pixels == numbers == canvas. Order-independent: edges are processed sorted by id.
 */
export function placeLabels(
  /** `outward`: away from the other connections of the same two shapes. */
  items: Array<LayoutLabel & { id: string; segments: CubicSeg[]; outward?: Pt }>,
  nodeRects: Rect[],
  avoid: Rect[] = [],
): Map<string, LabelPlacement> {
  const out = new Map<string, LabelPlacement>()
  const placed: Rect[] = []
  const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const arrows = sorted.flatMap(({ id, segments }): Rect[] => {
    const end = segments[segments.length - 1]
    return end ? [{ id, ...arrowheadBox(end.x1, end.y1, Math.atan2(end.y1 - end.cp2y, end.x1 - end.cp2x)) }] : []
  })
  for (const it of sorted) {
    if (it.segments.length === 0 || !it.label) continue
    let bestPl: LabelPlacement | null = null
    let bestPenalty = Infinity
    let bestDev = Infinity
    const size = labelRect(it.id, { x: 0, y: 0 }, it.label, it.labelSize)
    const onLine = fitsOnLine(pathLength(it.segments), size, pathTangentAt(it.segments, 0.5))
    for (let ti = 0; ti < LABEL_TS.length; ti++) {
      const t = LABEL_TS[ti]
      const pt = pathPointAt(it.segments, t)
      const tan = pathTangentAt(it.segments, t)
      const nx = -tan.y
      const ny = tan.x
      // Just clear of the line, whichever way it runs: 12 is on it when it goes down.
      const beside = Math.max(12, besideOffset(size, tan))
      const offsets = onLine ? LABEL_OFFSETS : [beside, -beside, ...LABEL_OFFSETS_BESIDE]
      const side = it.outward && nx * it.outward.x + ny * it.outward.y < 0 ? -1 : 1
      for (let oi = 0; oi < offsets.length; oi++) {
        // Where the canvas will draw it: on the line or clear of it, never across.
        const off = settleLabelOffset(side * offsets[oi], size, tan)
        const c = { x: pt.x + nx * off, y: pt.y + ny * off }
        const box = labelRect(it.id, c, it.label, size)
        let penalty = 0
        for (const p of placed) if (rectsOverlap(box, p)) penalty += 100
        for (const r of nodeRects) if (rectsOverlap(box, r)) penalty += 40
        for (const z of avoid) if (rectsOverlap(box, z)) penalty += 25
        const dev = ti + oi
        // Looked at last: most places have lost by now, and there is one arrowhead per edge.
        if (penalty < bestPenalty || (penalty === bestPenalty && dev < bestDev)) {
          for (const a of arrows) if (rectsOverlap(box, a)) penalty += 25
        }
        if (penalty < bestPenalty || (penalty === bestPenalty && dev < bestDev)) {
          bestPenalty = penalty
          bestDev = dev
          bestPl = { at: c, t, offset: Math.max(-LABEL_OFFSET_LIMIT, Math.min(LABEL_OFFSET_LIMIT, off)) }
        }
      }
    }
    if (bestPl) {
      out.set(it.id, bestPl)
      placed.push(labelRect(it.id, bestPl.at, it.label, size))
    }
  }
  return out
}

/** Beyond this, a label may still go under a shape: the columns would drift too far apart. */
const LABEL_ROOM_MAX = 260

/**
 * Moves columns apart, in place, where the label of a connection is wider than the
 * space between its two shapes: the canvas draws shapes over labels, so both ends of
 * such a label are hidden. The order of the shapes and their rows do not change.
 *
 * Done on the positions, before group boxes and routes are derived from them. ELK's
 * own spacing is not the lever: see the note on the root values in elk/elkConfig.ts.
 * Gives how much wider the whole became.
 */
export function makeRoomForLabels(
  boxes: Map<string, Box>, edges: ReadonlyArray<{ id: string; fromId: string; toId: string }>, labelById: ReadonlyMap<string, LayoutLabel>,
): number {
  let added = 0
  const sideBySide = edges.flatMap(({ id, fromId, toId }) => {
    const label = labelById.get(id), from = boxes.get(fromId), to = boxes.get(toId)
    if (!label || !from || !to) return []
    const [left, right] = from.x <= to.x ? [from, to] : [to, from]
    // Far enough apart in height, the label sits between the rows.
    const apart = Math.abs(left.y + left.height / 2 - right.y - right.height / 2)
    if (left.x + left.width > right.x || apart > Math.max(left.height, right.height) + (label.labelSize?.height ?? LABEL_HEIGHT)) return []
    const width = label.labelSize?.width ?? labelWidth(label.label)
    return [{ id, left, right, needed: Math.min(LABEL_ROOM_MAX, width + 2 * LABEL_CLEARANCE) }]
  }).sort((a, b) => a.left.x - b.left.x || a.right.x - b.right.x || (a.id < b.id ? -1 : 1))
  for (const { left, right, needed } of sideBySide) {
    const missing = Math.ceil(needed - (right.x - left.x - left.width))
    if (missing <= 0) continue
    // Where no shape stands, on any row: nothing is cut in two, and what is aligned stays so.
    let cut = left.x + left.width
    for (const box of [...boxes.values()].sort((a, b) => a.x - b.x)) if (box.x < cut && box.x + box.width > cut) cut = box.x + box.width
    if (cut > right.x) continue
    for (const box of boxes.values()) if (box.x >= cut) box.x += missing
    added += missing
  }
  return added
}

/** As the canvas draws it: 10 px text, 8 px of padding on each side. `labelRect` (metrics.ts), which scores the layouts, stops at 168 px. */
const labelWidth = (label: string): number => Math.max(...label.split('\n').map((line) => line.length)) * 5.5 + 16
const LABEL_HEIGHT = 20
const LABEL_CLEARANCE = 6

/** The line of an edge that shares it with another one, where the canvas draws it (CanvasEngine.getConnectionGeometry). */
function laneSegments(from: Box, to: Box, edge: LaidEdge, lane: Lane): CubicSeg[] {
  const ends = resolveEndpoints(from, to, edge)
  const source = { edge: ends.fromEdge, cx: from.x + from.width / 2, cy: from.y + from.height / 2, width: from.width, height: from.height }
  const target = { edge: ends.toEdge, cx: to.x + to.width / 2, cy: to.y + to.height / 2, width: to.width, height: to.height }
  const at = laneEnds(source, target, lane)
  return buildSegments(
    edgePoint(from, at.from),
    edgePoint(to, at.to),
    [],
    edge.shape ?? 'curved',
  )
}

/**
 * Faithful measurement: build the real canvas geometry for each edge, place its label
 * (de-collided), and score it. `objectBoxes` are the object rectangles (the only ones
 * counted for node overlap); edges carry their styling (waypoints/anchors/shape).
 *
 * Returns `labelPlacements` (real edge id → {t, offset}) so the ELK / custom layout
 * paths can persist the de-collided label positions onto the connections — the SVG
 * preview and the canvas then draw labels exactly where the metric scored them.
 */
export function measureLaidOut(
  objectBoxes: Map<string, Box>,
  edges: LaidEdge[],
  labelById: ReadonlyMap<string, LayoutLabel>,
  boundaries: BoundaryBox[] = [],
): { rects: Rect[]; edgeGeoms: EdgeGeom[]; metrics: LayoutMetrics; labelPlacements: Map<string, LabelPlacement> } {
  const rects: Rect[] = []
  for (const [id, b] of objectBoxes) rects.push({ id, x: b.x, y: b.y, width: b.width, height: b.height })

  const edgeGeoms: EdgeGeom[] = []
  const labelItems: Parameters<typeof placeLabels>[0] = []
  const lanes = connectionLanes(edges.filter((e) => e.real), (e) => {
    const from = objectBoxes.get(e.fromId)
    const to = objectBoxes.get(e.toId)
    if (!from || !to) return null
    const { fromEdge, toEdge } = resolveEndpoints(from, to, e)
    return { from: fromEdge, to: toEdge }
  })
  for (const e of edges) {
    const fromBox = objectBoxes.get(e.fromId)
    const toBox = objectBoxes.get(e.toId)
    if (!fromBox || !toBox) continue
    const geom = connectionGeometry(fromBox, toBox, {
      waypoints: e.waypoints,
      shape: e.shape,
      fromAnchor: e.fromAnchor,
      toAnchor: e.toAnchor,
      lockedToAnchors: e.lockedToAnchors,
    })
    const label = e.real ? labelById.get(e.id) : undefined
    edgeGeoms.push({ id: e.id, fromId: e.fromId, toId: e.toId, points: geom.polyline, ...label })
    const lane = lanes.get(e.id)
    if (label && lane) {
      const segments = laneSegments(fromBox, toBox, e, lane)
      const [own, alone] = [segments[0], geom.segments[0]]
      labelItems.push({ id: e.id, segments, ...label, outward: { x: own.x0 - alone.x0, y: own.y0 - alone.y0 } })
    } else if (label) labelItems.push({ id: e.id, segments: geom.segments, ...label })
  }

  const labelPlacements = placeLabels(labelItems, rects, groupTextBands(boundaries))
  for (const g of edgeGeoms) {
    const pl = labelPlacements.get(g.id)
    if (pl) g.labelAt = pl.at
  }

  return { rects, edgeGeoms, metrics: computeMetrics(rects, edgeGeoms, 0, boundaries), labelPlacements }
}

/**
 * A boundary group's text region, as a soft routing zone: its reserved TOP header band
 * (the centered identity stack — icon/title/type/description).
 *
 * The header band mirrors the band `metrics.ts` scores in `headerBandHits` (the shared
 * {@link headerBandRect}: a strip spanning the reserved top band height, sized to the
 * ACTUAL widest centered header line). Passed to {@link repairRoute} (and `placeLabels`)
 * as a soft zone so a route/label prefers to stay clear of the group's header text when
 * an equally clean alternative exists, without ever failing to route.
 */
export function groupTextBands(boundaries: BoundaryBox[]): Rect[] {
  const out: Rect[] = []
  for (const b of boundaries) {
    const header = headerBandRect(b)
    if (header) out.push(header)
  }
  return out
}

/** BoundaryBox descriptors for a diagram's MODEL-LEVEL groups (no parent object), for
 * the auto-layout's candidate scoring: a non-member inside or straddling the box
 * (`boundaryViolations` / `groupStraddles`) counts exactly as for a system boundary.
 * No header band — their title sits top-left, not centred — so they add no masking
 * zone. */
export function modelGroupBoundaries(
  diagram: Diagram,
  groups: Group[],
  boxOf: (id: string) => Box | undefined,
): BoundaryBox[] {
  const out: BoundaryBox[] = []
  for (const gid of new Set(diagram.groupIds)) {
    const g = groups.find((x) => x.id === gid)
    if (!g || g.parentObjectId) continue
    const b = boxOf(gid)
    if (!b) continue
    out.push({ x: b.x, y: b.y, width: b.width, height: b.height, memberIds: new Set(g.objectIds), headerBandHeight: GROUP_STD_PAD_TOP, headerTextWidth: 0 })
  }
  return out
}

/**
 * How a diagram's groups nest, read from membership — a Group has no parent
 * pointer. `a` encloses `b` when b's on-diagram members are a subset of a's.
 * Equal sets put auto-sized groups outside the rest, by id among themselves, as
 * the canvas draws them (lib/groupNesting.ts). The rest — stored boxes and
 * wrappers, like a deployment node whose only child is another node: big-bank's
 * "Amazon Web Services" → "US-East-1" — are ordered by the caller's depth hint
 * when it has one (the JSON importer), else by the current box, larger outside —
 * an imported view's boxes already nest, so a later Auto-layout keeps them — then
 * by `diagram.groupIds` order, earlier outside. One total order, so every chain
 * is strict (placement.test.ts, "three groups with equal members").
 *
 * A group sharing members with another while neither encloses the other cannot
 * be an ELK compound (a node has one parent): it is `loose`, laid out as plain
 * nodes, and still boxed around its members.
 */
export interface GroupNesting {
  /** Groups on the diagram with at least one on-diagram member, diagram order. */
  ids: string[]
  membersOf: Map<string, string[]>
  /** The groups each group encloses, at any depth. */
  enclosed: Map<string, string[]>
  /** How many groups enclose each group. */
  depth: Map<string, number>
  loose: Set<string>
  /** Immediate compound parent: the deepest non-loose group enclosing it. */
  compoundParent: Map<string, string>
  /** The innermost non-loose group holding each object. */
  compoundOf: Map<string, string>
}

export function nestGroups(
  diagram: Diagram,
  groups: Group[],
  nodeSet: Set<string>,
  depthHint: Readonly<Record<string, number>> = {},
): GroupNesting {
  const byId = new Map(groups.map((g) => [g.id, g]))
  const ids: string[] = []
  const membersOf = new Map<string, string[]>()
  const sets = new Map<string, Set<string>>()
  for (const gid of diagram.groupIds) {
    const g = byId.get(gid)
    if (!g || sets.has(gid)) continue
    const members = [...new Set(g.objectIds.filter((id) => nodeSet.has(id)))]
    if (members.length === 0) continue
    ids.push(gid)
    membersOf.set(gid, members)
    sets.set(gid, new Set(members))
  }
  const order = new Map(ids.map((id, i) => [id, i]))
  const area = (id: string) => {
    const size = diagram.layouts?.[id]?.size
    return size ? size.width * size.height : 0
  }
  const encloses = (a: string, b: string): boolean => {
    const outer = sets.get(a)!
    const inner = sets.get(b)!
    if (inner.size > outer.size) return false
    for (const m of inner) if (!outer.has(m)) return false
    if (inner.size < outer.size) return true
    // Equal members, in the order the canvas draws them (lib/groupNesting.ts):
    // auto-sized groups outside the others, by id among themselves; the rest by
    // the layout's own key below. Two keys, one after the other — a total order.
    const autoA = isAutoSized(byId.get(a)!)
    const autoB = isAutoSized(byId.get(b)!)
    if (autoA !== autoB) return autoA
    if (autoA) return a < b
    const hinted = (depthHint[a] ?? 0) - (depthHint[b] ?? 0)
    return (hinted || area(b) - area(a) || order.get(a)! - order.get(b)!) < 0
  }
  const enclosed = new Map(ids.map((id) => [id, [] as string[]]))
  const depth = new Map(ids.map((id) => [id, 0]))
  const loose = new Set<string>()
  for (const a of ids) {
    for (const b of ids) {
      if (a === b) continue
      if (encloses(a, b)) {
        enclosed.get(a)!.push(b)
        depth.set(b, depth.get(b)! + 1)
      } else if (!encloses(b, a)) {
        // A partial overlap cannot nest. A system boundary stays a compound — it
        // always was one — and the model group gives way; two overlapping
        // boundaries both stay (a shared member goes to the first, as before).
        const outer = sets.get(a)!
        for (const m of sets.get(b)!) {
          if (outer.has(m)) {
            if (!byId.get(a)!.parentObjectId) loose.add(a)
            if (!byId.get(b)!.parentObjectId) loose.add(b)
            break
          }
        }
      }
    }
  }
  const compoundParent = new Map<string, string>()
  for (const a of ids) {
    if (loose.has(a)) continue
    for (const b of enclosed.get(a)!) {
      if (loose.has(b)) continue
      const cur = compoundParent.get(b)
      if (!cur || depth.get(a)! > depth.get(cur)!) compoundParent.set(b, a)
    }
  }
  const compoundOf = new Map<string, string>()
  for (const gid of ids) {
    if (loose.has(gid)) continue
    for (const m of membersOf.get(gid)!) {
      const cur = compoundOf.get(m)
      if (!cur || depth.get(gid)! > depth.get(cur)!) compoundOf.set(m, gid)
    }
  }
  return { ids, membersOf, enclosed, depth, loose, compoundParent, compoundOf }
}

/** The padding a group box reserves around its content — the canvas's: a parent
 *  wrapper's centred header band and slim footer, a standard group's top-left
 *  title row and symmetric sides. */
export function groupPadding(g: Group): { top: number; bottom: number; side: number; titleFloor: number } {
  const wrapper = !!g.parentObjectId
  return {
    top: wrapper ? groupHeaderBandHeight(g) : GROUP_STD_PAD_TOP,
    bottom: wrapper ? GROUP_FOOTER_PAD : GROUP_SIDE_PAD,
    side: GROUP_SIDE_PAD,
    titleFloor: groupTitleMinWidth(g.name, wrapper ? 13 : 11),
  }
}

/**
 * Every group's box, inner boxes first, by the rules the canvas DRAWS it with
 * (CanvasEngine.computeGroupBounds; Scene3D.groupRect applies the same
 * stored-versus-hugged rule, with its own padding and no inner wrappers): a
 * standard group with `autoSize: false` is drawn at its stored box, so that box
 * encloses every group nested in it — a node's header band then sits inside its
 * parent instead of on the parent's border; a parent wrapper hugs its members
 * plus the wrappers named in `innerWrapperIds`; an auto-sized group hugs its
 * members and the groups nested in it by the canvas's own rule
 * (lib/groupNesting.ts). Scoring a nesting the canvas will not draw ranks a
 * layout nobody sees.
 * Whole pixels, each box rounded before its parent reads it (the JSON importer's
 * `sizeGroupBoxes` does the same, so a re-import's expand pass finds nothing to
 * grow).
 */
export function deriveGroupBoxes(
  nesting: GroupNesting,
  groups: Group[],
  objectBoxes: Map<string, Box>,
): Map<string, Box> {
  const byId = new Map(groups.map((g) => [g.id, g]))
  const onDiagram = new Set(nesting.ids)
  const onDiagramGroups = nesting.ids.map((id) => byId.get(id)!)
  const out = new Map<string, Box>()
  const sizing = new Set<string>()
  // On demand, inner boxes first. A depth order is not enough: `innerWrapperIds`
  // is an explicit nesting that membership may order the other way (an inner
  // wrapper with the same members as its outer one, listed first).
  const boxOf = (gid: string): Box | undefined => {
    if (out.has(gid)) return out.get(gid)
    if (sizing.has(gid) || !onDiagram.has(gid)) return undefined // a cycle, or not on this diagram
    sizing.add(gid)
    const g = byId.get(gid)!
    const content: Box[] = []
    for (const m of nesting.membersOf.get(gid)!) {
      const b = objectBoxes.get(m)
      if (b) content.push(b)
    }
    const inners = g.parentObjectId
      ? (g.innerWrapperIds ?? [])
      : g.autoSize === false
        ? nesting.enclosed.get(gid)!
        : autoSizedInnerGroupIds(g, onDiagramGroups, (id) => objectBoxes.has(id))
    for (const inner of inners) {
      const b = boxOf(inner)
      if (b) content.push(b)
    }
    sizing.delete(gid)
    if (content.length === 0) return undefined
    const minX = Math.min(...content.map((b) => b.x))
    const minY = Math.min(...content.map((b) => b.y))
    const maxX = Math.max(...content.map((b) => b.x + b.width))
    const maxY = Math.max(...content.map((b) => b.y + b.height))
    const pad = groupPadding(g)
    const bboxW = maxX - minX + pad.side * 2
    const width = Math.max(bboxW, pad.titleFloor)
    const box = {
      x: Math.round(minX - pad.side - (width - bboxW) / 2),
      y: Math.round(minY - pad.top),
      width: Math.round(width),
      height: Math.round(maxY - minY + pad.top + pad.bottom),
    }
    out.set(gid, box)
    return box
  }
  for (const gid of nesting.ids) boxOf(gid)
  return out
}

/** Build BoundaryBox descriptors for a diagram's system/container boundary groups. The
 * reserved top-band height + widest header line are derived from the group exactly as
 * the canvas/layout do, so the masking band the metric checks is the space the box
 * actually reserves for the centered header.
 *
 * Model-level groups are NOT included: this also measures persisted layouts the
 * auto-layout never produced (a Structurizr JSON view keeps the source tool's
 * coordinates, and its deployment-node boxes overlap their neighbours' shapes —
 * big-bank `LiveDeployment`). The auto-layout adds {@link modelGroupBoundaries} to
 * its own candidate scoring instead. */
export function boundaryBoxes(
  diagram: Diagram,
  groups: Group[],
  layoutOf: (id: string) => { position: { x: number; y: number }; size: { width: number; height: number } } | undefined,
): BoundaryBox[] {
  const out: BoundaryBox[] = []
  for (const gid of diagram.groupIds) {
    const g = groups.find((x) => x.id === gid)
    if (!g || !g.parentObjectId) continue
    const l = layoutOf(gid)
    if (!l) continue
    out.push({
      x: l.position.x,
      y: l.position.y,
      width: l.size.width,
      height: l.size.height,
      memberIds: new Set(g.objectIds),
      headerBandHeight: groupHeaderBandHeight(g),
      headerTextWidth: headerTextWidth(g.name, g.type, g.description),
    })
  }
  return out
}
