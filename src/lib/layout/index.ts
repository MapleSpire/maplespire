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

// High-level auto-layout. Each diagram is laid out by a PORTFOLIO of ELK
// strategies (org.eclipse.elk.layered with orthogonal/spline routing, network-
// simplex / Brandes-Köpf placement, compound boundary nodes, distributed ports),
// scored by faithful visual metrics; the best candidate wins. A dependency-free
// custom Sugiyama engine is the synchronous fallback. See docs.

import type { Diagram, LowerConnectionRouting, Position, Size } from '../../types'
import { applyLayoutRoutingPatch, cleanLowerRouting, connectionRouteKey, lowerPairKey } from '../diagrams/lowerRouting'
import { layoutGraph, type Direction } from './engine'
import { layEdges, shapePreferenceOf } from './router'
import { type Box } from './geometry'
import {
  boundaryBoxes,
  buildLayoutGraph,
  contentBounds,
  deriveGroupBoxes,
  groupTextBands,
  layeringEdges,
  makeRoomForLabels,
  measureLaidOut,
  modelGroupBoundaries,
  nestGroups,
  packIsolatedBelow,
  snapAlignBoxes,
  splitIsolatedNodes,
  trimLayoutContext,
  type ConnPatch,
  type LayoutContext,
  type LayoutSolution,
} from './graph'
import { type EdgeGeom, type LayoutMetrics, type Rect } from './metrics'
import { better, hardViolations, layoutLabels, passesGates } from './solution'
import { strategiesFor } from './elk/elkConfig'
import { layoutDiagramElk } from './elk/elkLayout'
import { layoutWorkerPool } from './layoutRunner'
import { DeadlineError, WorkerDiedError } from './workerPool'

export type { LayoutMetrics, Rect, EdgeGeom, Point } from './metrics'
export type { LayoutContext, LayoutSolution, ConnPatch } from './graph'
export { computeMetrics } from './metrics'
export { passesGates } from './solution'

// Group padding (a standard group's title row, a parent wrapper's centred header band
// and footer, the title-width floor) comes from graph.ts `groupPadding`, shared with
// the ELK engine; the numbers themselves live in metrics.ts, mirrored by CanvasEngine.

// ── custom (fallback) engine ─────────────────────────────────────────────────

/** Synchronous custom layered layout (the ELK fallback). Returns a LayoutSolution. */
export function layoutDiagram(diagram: Diagram, ctx: LayoutContext, direction: Direction = 'tb'): LayoutSolution {
  const objectById = new Map(ctx.objects.map((o) => [o.id, o]))
  const { nodes, edges } = buildLayoutGraph(diagram, objectById, ctx.groups, ctx.connections)

  // Same disconnected-field treatment as the ELK path: degree-0 nodes (except group
  // members) skip the layered engine — which would string them into one trailing row —
  // and grid-pack below the wired content instead.
  const groupedIds = new Set<string>()
  for (const gid of diagram.groupIds) {
    const g = ctx.groups.find((x) => x.id === gid)
    if (g) for (const oid of g.objectIds) groupedIds.add(oid)
  }
  const { connected, isolated } = splitIsolatedNodes(nodes, edges, groupedIds)
  // Rank on the C4 layering edges (people first, reciprocal pairs once) — the same
  // ranking graph the ELK path uses; the drawn edges are routed separately below.
  const result = layoutGraph(connected, layeringEdges(edges, (id) => objectById.get(id)?.type === 'actor'), { direction })

  const objectBoxes = new Map<string, Box>()
  for (const [id, n] of result.nodes) objectBoxes.set(id, { x: Math.round(n.x), y: Math.round(n.y), width: n.width, height: n.height })

  // Snap near-miss rows/columns to shared axes (guarded), then pack the isolated
  // field below everything the diagram draws (incl. group boxes — a wrapper's header
  // band extends past its members, so bounds come from the full pre-layouts).
  const zoneOf = new Map(nodes.map((n) => [n.id, n.groupId ?? '__root']))
  snapAlignBoxes(objectBoxes, (id) => zoneOf.get(id) ?? '__root')
  const labelById = layoutLabels(diagram, ctx.connections)
  const labelRoom = makeRoomForLabels(objectBoxes, edges, labelById)
  if (isolated.length > 0) {
    const pre = groupAndObjectLayouts(diagram, ctx, objectBoxes)
    const preBoxes = new Map(Object.entries(pre).map(([id, l]) => [id, { x: l.position.x, y: l.position.y, width: l.size.width, height: l.size.height }]))
    packIsolatedBelow(isolated, contentBounds(preBoxes), objectBoxes)
  }

  // Boundary boxes (and their title/description soft zones) are needed at ROUTING time
  // so the fallback steers edges clear of group text too — exactly as the ELK path does.
  const layouts = groupAndObjectLayouts(diagram, ctx, objectBoxes)
  const boundaries = boundaryBoxes(diagram, ctx.groups, (id) => layouts[id])
  const softZones = groupTextBands(boundaries)
  // Score non-members inside/straddling a model-level group box too, as the ELK
  // candidates are scored (see modelGroupBoundaries).
  boundaries.push(
    ...modelGroupBoundaries(diagram, ctx.groups, (id) => {
      const l = layouts[id]
      return l ? { x: l.position.x, y: l.position.y, width: l.size.width, height: l.size.height } : undefined
    }),
  )

  const { laid, connPatches } = layEdges(edges, objectBoxes, softZones, shapePreferenceOf(diagram))

  const { edgeGeoms, metrics, labelPlacements } = measureLaidOut(objectBoxes, laid, labelById, boundaries)
  for (const [id, pl] of labelPlacements) {
    const patch = connPatches[id]
    if (patch) {
      patch.labelPosition = pl.t
      patch.labelOffset = pl.offset
    }
  }
  return { source: 'custom', layouts, connPatches, edgeGeoms, metrics: { ...metrics, labelRoom } }
}

/** Object layouts + group boundary boxes (bbox of members + padding). */
function groupAndObjectLayouts(
  diagram: Diagram,
  ctx: LayoutContext,
  objectBoxes: Map<string, Box>,
): Record<string, { position: Position; size: Size }> {
  const layouts: Record<string, { position: Position; size: Size }> = {}
  for (const [id, b] of objectBoxes) layouts[id] = { position: { x: b.x, y: b.y }, size: { width: b.width, height: b.height } }
  // Nested groups enclose their inner groups' boxes (header bands included), exactly
  // as the ELK engine derives them — graph.ts deriveGroupBoxes.
  const nesting = nestGroups(diagram, ctx.groups, new Set(objectBoxes.keys()), ctx.groupDepths)
  for (const [gid, b] of deriveGroupBoxes(nesting, ctx.groups, objectBoxes)) {
    layouts[gid] = { position: { x: b.x, y: b.y }, size: { width: b.width, height: b.height } }
  }
  return layouts
}

// ── portfolio selection ──────────────────────────────────────────────────────

/** Too elongated to read: beyond 4:1 AND longer than a screen, so fitting it forces a
 * small zoom (the 8:1 one-row flows that motivated row wrapping). A short row of four
 * shapes is not a sliver whatever its ratio. The room made for labels does not count:
 * it must not take away the direction that the author gave. */
function isSliver(m: LayoutMetrics): boolean {
  const [short, long] = [m.width - (m.labelRoom ?? 0), m.height].sort((a, b) => a - b)
  return short > 0 && long / short > 4 && long > 1600
}

/** Best layout for one diagram: ELK portfolio + custom fallback, lowest score wins.
 *
 * A direction `hint` (a Structurizr view's `autoLayout lr`/`tb`) is the author's
 * instruction: the best candidate laid out in that direction is kept unless it is a
 * sliver or does worse on the hard rules (more hard violations, or failing the gates
 * the overall best passes). Ordering the hinted strategies first only decided exact
 * ties, so a hinted view went the other way for any lower score (PRET `SystemContext`,
 * `autoLayout tb`: left-to-right won 10 to 12). */
export async function bestLayout(
  diagram: Diagram,
  ctx: LayoutContext,
  hint?: Direction,
): Promise<LayoutSolution> {
  const candidates: LayoutSolution[] = []
  const strategies = strategiesFor(hint)
  const direction = hint ?? 'tb'
  let custom: LayoutSolution | undefined
  // A candidate that throws is left out of the choice; say so, or a portfolio
  // that lost every ELK candidate looks exactly like one that chose the custom engine.
  const failures: unknown[] = []
  const orDrop = (run: Promise<LayoutSolution | null>) => run.catch((error: unknown) => {
    failures.push(error)
    return null
  })
  const pool = await layoutWorkerPool()
  if (pool) {
    // In a browser every candidate — ELK, routing and scoring — runs in a layout
    // worker, in parallel and off the page's thread; only the choice below runs
    // here. Workers receive the diagram's part of the model, not all of it.
    const trimmed = trimLayoutContext(diagram, ctx)
    let customUnsafeHere = false
    const [elkResults, fromWorker] = await Promise.all([
      Promise.all(strategies.map((strategy) => orDrop(pool.run({ kind: 'elk', strategy, diagram, ctx: trimmed })))),
      orDrop(pool.run({ kind: 'custom', direction, diagram, ctx: trimmed }).catch((error: unknown) => {
        customUnsafeHere = error instanceof DeadlineError || error instanceof WorkerDiedError
        throw error
      })),
    ])
    for (const r of elkResults) if (r) candidates.push(r)
    // The custom engine is the safety net: without a worker answer, lay it out
    // here — unless it spent a worker's whole deadline, or crashed two workers
    // (the pool reruns a dead worker's job once), and ELK answered: the same work
    // here would freeze or crash the page, for a candidate not needed.
    custom = fromWorker ?? (customUnsafeHere && candidates.length > 0 ? undefined : layoutDiagram(diagram, ctx, direction))
  } else {
    const placements = new Map<string, LayoutSolution>()
    const elkResults = await Promise.all(strategies.map((s) => orDrop(layoutDiagramElk(diagram, ctx, s, placements))))
    for (const r of elkResults) if (r) candidates.push(r)
    // Always include the custom engine as a safety net.
    custom = layoutDiagram(diagram, ctx, direction)
  }
  // ELK also answers "nothing" (null) instead of throwing — elkLayout swallows its
  // own errors — and a non-empty view with no ELK candidate at all is that case.
  const elkMissing = strategies.length - candidates.length
  if (failures.length > 0 || (elkMissing > 0 && diagram.objectIds.length > 0)) {
    console.warn(`[layout] "${diagram.name}": ${elkMissing} of ${strategies.length} ELK candidates missing, ${failures.length} candidate(s) failed`, failures[0] ?? '')
  }
  if (custom) candidates.push(custom)

  const best = candidates.reduce((b, c) => better(b, c))
  if (!hint) return best
  const wanted = hint === 'lr' || hint === 'rl' ? 'RIGHT' : 'DOWN'
  const hintedIds = new Set(strategies.filter((s) => s.direction === wanted).map((s) => s.id))
  const hinted = candidates.filter((c) => (c === custom || hintedIds.has(c.source)) && !isSliver(c.metrics))
  if (hinted.length === 0) return best
  const bestHinted = hinted.reduce((b, c) => better(b, c))
  if (hardViolations(bestHinted.metrics) > hardViolations(best.metrics)) return best
  if (passesGates(best.metrics) && !passesGates(bestHinted.metrics)) return best
  // A group box drawn over a non-member or another group is what the hint must
  // never buy: the soft straddle count is in neither check above.
  if (bestHinted.metrics.groupStraddles > best.metrics.groupStraddles) return best
  return bestHinted
}

export interface LayoutReport {
  perDiagram: Record<string, { chosen: string; score: number; passed: boolean; candidates: Array<{ source: string; score: number; passed: boolean }> }>
}

/**
 * Lay out every diagram in a mapped workspace (async — ELK). Returns new diagrams
 * (immutable) with their `layouts` and `lowerRouting`, plus a report of what was
 * chosen. The connections are not touched: a line shown on two diagrams gets one
 * route on each, since bends are coordinates of the diagram they were computed on.
 */
export async function applyAutoLayout(
  diagrams: Diagram[],
  ctx: LayoutContext,
  layoutHints: Record<string, { direction?: Direction }> = {},
  options: { onDiagramLaidOut?: (done: number, total: number) => void } = {},
): Promise<{ diagrams: Diagram[]; report: LayoutReport }> {
  const connectionById = new Map(ctx.connections.map((c) => [c.id, c]))
  const report: LayoutReport = { perDiagram: {} }
  const outDiagrams: Diagram[] = []
  for (const d of diagrams) {
    options.onDiagramLaidOut?.(outDiagrams.length, diagrams.length)
    const sol = await bestLayout(d, ctx, layoutHints[d.id]?.direction)
    const lowerRouting: Record<string, LowerConnectionRouting> = { ...(d.lowerRouting ?? {}) }
    for (const [id, patch] of Object.entries(sol.connPatches)) {
      const connection = connectionById.get(id)
      if (!connection) continue
      const key = connectionRouteKey(connection)
      const route = cleanLowerRouting(lowerRouting[key] ?? (connection as unknown as Record<string, unknown>))
      applyLayoutRoutingPatch(route, patch, false)
      lowerRouting[key] = route
    }
    report.perDiagram[d.id] = {
      chosen: sol.source,
      score: sol.metrics.score,
      passed: passesGates(sol.metrics),
      candidates: [{ source: sol.source, score: sol.metrics.score, passed: passesGates(sol.metrics) }],
    }
    outDiagrams.push({ ...d, layouts: sol.layouts, lowerRouting })
  }
  options.onDiagramLaidOut?.(outDiagrams.length, diagrams.length)
  return { diagrams: outDiagrams, report }
}

// ── 3D board profile ─────────────────────────────────────────────────────────
// The tilted view foreshortens Y and lifts card faces/standee drums
// above their footprints, so a 2D-tuned layout reads cramped and occluded on the
// board. The ROOT ELK spacing values sit on a tuned cliff (see elkConfig.ts) and
// MUST NOT be inflated — instead the 3D profile POST-STRETCHES the winning
// solution vertically: same topology, same crossings, same wrapping; projected
// through the camera the spacing reads exactly like the 2D layout plus headroom.

/** A step along the board's Y axis projects partly across the screen when
 * rotated. Only its depth component is shortened by the tilt. Keep the same
 * 15% allowance for raised faces without stretching the full step twice. */
export function iso3dVerticalStretch(rxDeg: number, rzDeg = 0): number {
  const tilt = (rxDeg * Math.PI) / 180
  const turn = (rzDeg * Math.PI) / 180
  const projected = Math.hypot(Math.sin(turn), Math.cos(turn) * Math.cos(tilt))
  return 1.15 / Math.max(0.05, projected)
}

/** Stretch a layout solution vertically by `k` (in place on copies): object/group
 * tops scale as y' = y·k; GROUP heights scale too (they span rows — the slack
 * to their members provably grows); object sizes stay. Waypoints ride along. */
export function stretchSolutionVertically(
  layouts: Record<string, { position: Position; size: Size }>,
  connPatches: Record<string, ConnPatch>,
  k: number,
  groupIds: ReadonlySet<string>,
): { layouts: Record<string, { position: Position; size: Size }>; connPatches: Record<string, ConnPatch> } {
  if (k === 1) return { layouts, connPatches }
  const outLayouts: Record<string, { position: Position; size: Size }> = {}
  for (const [id, l] of Object.entries(layouts)) {
    const isGroup = groupIds.has(id)
    outLayouts[id] = {
      position: { x: l.position.x, y: Math.round(l.position.y * k) },
      size: isGroup
        ? { width: l.size.width, height: Math.round(l.size.height * k) }
        : { ...l.size },
    }
  }
  const outPatches: Record<string, ConnPatch> = {}
  for (const [id, p] of Object.entries(connPatches)) {
    outPatches[id] = {
      ...p,
      waypoints: p.waypoints?.map((w) => ({ x: w.x, y: Math.round(w.y * k) })),
    }
  }
  return { layouts: outLayouts, connPatches: outPatches }
}

export interface CanvasSpace {
  space?: '2d' | '3d'
  cameraRx?: number
  cameraRz?: number
}

/** Optimize a single existing diagram (the on-canvas "Auto-layout" button): what to
 * write, and the solution it comes from, which the background search starts from. */
export async function optimizeDiagram(
  diagram: Diagram,
  ctx: LayoutContext,
  hint?: Direction,
  opts?: CanvasSpace,
): Promise<Pick<LayoutSolution, 'layouts' | 'connPatches'> & { input: Diagram; solution: LayoutSolution }> {
  const solution = await bestLayout(diagram, ctx, hint)
  return { ...inSpace(solution, diagram, opts), input: diagram, solution }
}

/** What to write for a solution: `space: '3d'` applies the board profile (vertical
 * stretch for the given camera tilt), 2D takes it as it is. */
export function inSpace(
  sol: LayoutSolution,
  diagram: Diagram,
  opts?: CanvasSpace,
): Pick<LayoutSolution, 'layouts' | 'connPatches'> {
  if (opts?.space === '3d') {
    const k = iso3dVerticalStretch(opts.cameraRx ?? 55, opts.cameraRz)
    return stretchSolutionVertically(sol.layouts, sol.connPatches, k, new Set(diagram.groupIds))
  }
  return { layouts: sol.layouts, connPatches: sol.connPatches }
}

// ── measurement of persisted state (faithful) ───────────────────────────────

/** Measure a laid-out diagram from its persisted `layouts` and `lowerRouting`. */
export function measureDiagram(
  diagram: Diagram,
  ctx: LayoutContext,
): { rects: Rect[]; edges: EdgeGeom[]; metrics: LayoutMetrics } {
  const objectById = new Map(ctx.objects.map((o) => [o.id, o]))
  const { edges } = buildLayoutGraph(diagram, objectById, ctx.groups, ctx.connections)

  const objectBoxes = new Map<string, Box>()
  for (const id of diagram.objectIds) {
    const o = objectById.get(id)
    if (!o) continue
    const layout = diagram.layouts?.[id]
    const pos = layout?.position ?? o.position
    const size = layout?.size ?? o.size
    objectBoxes.set(id, { x: pos.x, y: pos.y, width: size.width, height: size.height })
  }
  const rects: Rect[] = [...objectBoxes].map(([id, b]) => ({ id, ...b }))

  const labelById = layoutLabels(diagram, ctx.connections)
  const keyById = new Map<string, string>()
  for (const c of ctx.connections) {
    keyById.set(c.id, connectionRouteKey(c))
  }

  // A line this diagram has a route for is measured on that route, the one drawn.
  // Without one, on the routing its node positions allow, as the layout computes
  // it — not on the shared connection's bends, which in a document from before
  // 2026-12-24 may be another diagram's.
  const boundaries = boundaryBoxes(diagram, ctx.groups, (id) => diagram.layouts?.[id])
  const softZones = groupTextBands(boundaries)
  const { laid } = layEdges(edges, objectBoxes, softZones, shapePreferenceOf(diagram))
  const drawn = laid.map((e) => {
    const own = diagram.lowerRouting?.[keyById.get(e.id) ?? lowerPairKey(e.fromId, e.toId)]
    if (!own) return e
    return {
      id: e.id, fromId: e.fromId, toId: e.toId, real: e.real,
      waypoints: own.waypoints, shape: own.shape,
      fromAnchor: own.fromAnchor, toAnchor: own.toAnchor, lockedToAnchors: own.lockedToAnchors,
    }
  })

  const { edgeGeoms, metrics } = measureLaidOut(objectBoxes, drawn, labelById, boundaries)
  return { rects, edges: edgeGeoms, metrics }
}
