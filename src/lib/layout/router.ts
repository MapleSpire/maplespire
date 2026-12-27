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

// Route every connection of a placed diagram TOGETHER.
//
// Each connection gets a list of candidate routes, and one is chosen per connection
// so that the whole drawing costs least: length, bends, shapes and group titles
// crossed, attachment points piled up on a border, and — between connections —
// crossings and lines drawn on top of one another. The router this replaces chose
// ports per shape side, then detoured each connection alone around the shapes: no
// step could see that two connections crossed.
//
//  1. Direct candidates: a straight line between any two of the canvas's 12 anchors
//     per shape, or free ends. Most connections end here.
//  2. Choose, by repeated best response from the cheapest candidates, then from a few
//     perturbed starts.
//  3. Connections still in trouble (through a shape or a group title, crossing or
//     covering another one) and the ones they conflict with get detour candidates —
//     one or two bends at the corners of the obstacles — and the choice runs again.
//
// Everything a candidate can express is what the canvas already draws from a
// Connection (shape, waypoints, anchors), and each is costed on that drawn geometry.
// The result depends on the geometry and the edge order alone: no clock, no
// randomness, no ids. A time budget would make the same diagram route differently
// on a busy machine.

import type { Diagram } from '../../types'
import { anchorPoint, connectionGeometry, polylineLength, resolveEndpoints, type Box, type EdgeStyle, type Face, type LineShape, type Pt } from './geometry'
import { repairRoute, type ConnPatch, type EffectiveEdge, type LaidEdge } from './graph'
import { crossesOwnShape, crossingPoints, extentsApart, mergedLength, METRIC_CONST, polylineExtent, segmentIntersectsRect, type Rect } from './metrics'

/** How lines may be drawn. `auto`: straight wherever nothing is in the way, a smooth
 * curve through the bends of a detour. The other two are the author's own choice for
 * the diagram and are kept everywhere. */
export type ShapePreference = 'auto' | LineShape

/** The diagram's own setting when it has one. A connection's `shape` cannot say what
 * its author wants: imports, new connections and every past Auto-layout stamped
 * `curved` on it unasked. */
export const shapePreferenceOf = (diagram: Pick<Diagram, 'defaultConnectionShape'>): ShapePreference =>
  diagram.defaultConnectionShape ?? 'auto'

export interface RouteEdge {
  fromId: string
  toId: string
}

export interface Route extends EdgeStyle {
  shape: LineShape
  waypoints: Pt[]
}

/** Costs, in px of line length: what each defect is worth in detour. */
const COST = {
  /** Through a third shape. Dominates everything, so it happens only when no
   * candidate is clear. */
  hit: 100_000,
  /** Over a group's title. */
  title: 620,
  /** One crossing with another connection. */
  crossing: 260,
  /** Running on top of another connection for its whole length. */
  merged: 520,
  /** Two ends on one border point; fades out at the hub-cluster tolerance. */
  piledUp: 150,
  /** One bend of a detour. */
  bend: 70,
  /** Passing within {@link CLEARANCE} of a third shape. */
  close: 60,
  /** Leaving a border at under ~24°, where a line reads as sliding along it. */
  grazing: 90,
  /** A pinned end: free ends keep following the shapes when they are moved. */
  pinned: 12,
  /** A detour drawn with sharp corners though `auto` prefers a curve. */
  sharpDetour: 80,
  /** Per unit of drawn length over the straight distance: no line goes far out of its
   * way to spare a group title. */
  roundabout: 300,
}
const CLEARANCE = 8
const OUTLINE_SLACK = 0.3
/** Distance kept between a detour's bends and the corner they turn around. */
const CORNER_GAP = 24
/** Obstacles farther than this from a connection's own two shapes do not shape it. */
const DETOUR_REACH = 260

/** Candidates one connection may keep, straight ones first, then with detours; how
 * many detours to try around how many corners; how many fresh starts to choose from. */
const FULL = { direct: 80, bent: 160, detours: 48, corners: 48, starts: 12 }
/** What a dense diagram may spend of it. There every connection can meet every other,
 * so the work grows with the pairs, not with the connections: 80 of them between 20
 * shapes took 4.5 s per placement on the full effort (2026-12-24), 30 s for a layout.
 * Counted in candidates compared, never in time (see the top of this file). A target,
 * not a ceiling: every connection keeps `least`, so from 92 connections that can all
 * meet one another (24 x 92 x 91 > 200 000) the work still grows with the pairs. */
const WORK = {
  /** Per round of candidates, over all connections. */
  round: 200_000,
  /** On fresh starts, per round. */
  starts: 250_000,
  /** Candidates every connection keeps, whatever the budget says. */
  least: 24,
}

const ANCHORS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
const FREE_OR_ANCHOR = [undefined, ...ANCHORS]
const NORMAL: Record<Face, Pt> = { top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 }, right: { x: 1, y: 0 } }

interface Candidate {
  id: number
  route: Route
  points: Pt[]
  /** {@link points} without the ones a straight line already passes by, to compare
   * with other connections: same line within {@link OUTLINE_SLACK}. */
  outline: Pt[]
  extent: ReturnType<typeof polylineExtent>
  length: number
  /** What it costs beside a candidate of another connection, by that one's id. */
  against: Map<number, number>
  /** Cost on its own, whatever the other connections do. */
  own: number
  hits: number
  titles: number
}

const grown = (r: Rect, by: number): Rect => ({ id: r.id, x: r.x - by, y: r.y - by, width: r.width + 2 * by, height: r.height + 2 * by })
/** `points` thinned (Douglas-Peucker) so that no dropped point is over `slack` px from
 * the piece that replaces it. */
export const thinned = (points: Pt[], slack: number): Pt[] => {
  if (points.length <= 2) return points
  const keep = new Array<boolean>(points.length).fill(false)
  keep[0] = keep[points.length - 1] = true
  const work: Array<[number, number]> = [[0, points.length - 1]]
  for (let span = work.pop(); span; span = work.pop()) {
    const [i, j] = span
    const a = points[i]
    const dx = points[j].x - a.x
    const dy = points[j].y - a.y
    const len2 = dx * dx + dy * dy
    let far = slack
    let at = -1
    for (let k = i + 1; k < j; k++) {
      const p = points[k]
      // To the piece, not to the line through it: a hairpin's tip lies on that line.
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2))
      const off = Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy)
      if (off > far) {
        far = off
        at = k
      }
    }
    if (at < 0) continue
    keep[at] = true
    work.push([i, at], [at, j])
  }
  return points.filter((_, k) => keep[k])
}
const countHits = (points: Pt[], rects: readonly Rect[]): number => {
  const [x0, y0, x1, y1] = polylineExtent(points)
  let n = 0
  for (const r of rects) {
    if (r.x > x1 || r.x + r.width < x0 || r.y > y1 || r.y + r.height < y0) continue
    for (let i = 0; i + 1 < points.length; i++) {
      if (segmentIntersectsRect(points[i], points[i + 1], r)) {
        n++
        break
      }
    }
  }
  return n
}
/** Cosine between a border's outward normal and the way the line leaves it. */
const leaving = (at: Pt & { face: Face }, next: Pt): number => {
  const d = Math.hypot(next.x - at.x, next.y - at.y) || 1
  return ((next.x - at.x) * NORMAL[at.face].x + (next.y - at.y) * NORMAL[at.face].y) / d
}

/** The routes one connection may take, cheapest first. */
class Candidates {
  readonly list: Candidate[] = []
  bent = false
  private readonly from: Box
  private readonly to: Box
  private readonly hard: Rect[]
  private readonly padded: Rect[]
  private readonly shape: LineShape
  private readonly titles: readonly Rect[]
  private readonly preference: ShapePreference
  private readonly nextId: () => number

  constructor(from: Box, to: Box, obstacles: readonly Rect[], titles: readonly Rect[], preference: ShapePreference, nextId: () => number) {
    this.from = from
    this.to = to
    this.titles = titles
    this.preference = preference
    this.nextId = nextId
    this.shape = preference === 'curved' ? 'curved' : 'straight'
    // The border itself is not a hit, as the score counts it (metrics.ts).
    this.hard = obstacles.map((r) => grown(r, -2)).filter((r) => r.width > 0 && r.height > 0)
    this.padded = obstacles.map((r) => grown(r, CLEARANCE))
    for (const fromAnchor of FREE_OR_ANCHOR) for (const toAnchor of FREE_OR_ANCHOR) this.add(this.shape, [], fromAnchor, toAnchor)
    this.keepCheapest(FULL.direct)
  }

  get clear(): boolean {
    return this.list.some((c) => c.hits === 0)
  }

  /** Never empty: a route is owed even when every candidate was refused (two shapes
   * on top of one another, where no line leaves both borders outwards). */
  keepCheapest(max: number): void {
    if (this.list.length === 0) this.add(this.shape, [], undefined, undefined, true)
    this.list.sort((a, b) => a.own - b.own || a.id - b.id)
    this.list.length = Math.min(this.list.length, max)
  }

  private add(shape: LineShape, waypoints: Pt[], fromAnchor?: number, toAnchor?: number, whatever = false): void {
    const route: Route = { shape, waypoints, fromAnchor, toAnchor, lockedToAnchors: fromAnchor !== undefined || toAnchor !== undefined }
    let points: Pt[]
    const ends = resolveEndpoints(this.from, this.to, route)
    if (shape === 'straight') points = [ends.fromEdge, ...waypoints, ends.toEdge]
    else points = connectionGeometry(this.from, this.to, route).polyline
    const out = leaving(ends.fromEdge, points[1])
    const into = leaving(ends.toEdge, points[points.length - 2])
    if (!whatever && (out < 0.12 || into < 0.12 || crossesOwnShape(points, this.from, this.to))) return

    const length = polylineLength(points)
    const span = Math.hypot(points[0].x - points[points.length - 1].x, points[0].y - points[points.length - 1].y) || 1
    const hits = countHits(points, this.hard)
    const titles = countHits(points, this.titles)
    const own =
      length +
      hits * COST.hit +
      titles * COST.title +
      countHits(points, this.padded) * COST.close +
      waypoints.length * COST.bend +
      (out < 0.4 ? COST.grazing : 0) +
      (into < 0.4 ? COST.grazing : 0) +
      (fromAnchor === undefined ? 0 : COST.pinned) +
      (toAnchor === undefined ? 0 : COST.pinned) +
      (waypoints.length > 0 && shape === 'straight' && this.preference === 'auto' ? COST.sharpDetour : 0) +
      COST.roundabout * Math.max(0, length / span - 1)
    this.list.push({ id: this.nextId(), route, points, outline: shape === 'straight' ? points : thinned(points, OUTLINE_SLACK), extent: polylineExtent(points), length, against: new Map(), own, hits, titles })
  }

  /** Add routes bending around the obstacles' corners. */
  bend(corners: readonly Pt[], keep: number): void {
    if (this.bent) return
    this.bent = true
    const { from, to } = this
    const x0 = Math.min(from.x, to.x) - DETOUR_REACH
    const y0 = Math.min(from.y, to.y) - DETOUR_REACH
    const x1 = Math.max(from.x + from.width, to.x + to.width) + DETOUR_REACH
    const y1 = Math.max(from.y + from.height, to.y + to.height) + DETOUR_REACH
    const mid = (b: Box): Pt => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 })
    const a = mid(from)
    const b = mid(to)
    const d = (p: Pt, q: Pt) => Math.hypot(p.x - q.x, p.y - q.y)
    const via = corners
      .filter((p) => p.x > x0 && p.x < x1 && p.y > y0 && p.y < y1)
      .map((p) => ({ p, d: d(a, p) + d(p, b) }))
      .sort((u, v) => u.d - v.d || u.p.x - v.p.x || u.p.y - v.p.y)
      .slice(0, FULL.corners)
      .map(({ p }) => ({ p, out: undefined as number[] | undefined, into: undefined as number[] | undefined }))
    const sees = (p: Pt, q: Pt) => countHits([p, q], this.hard) === 0
    const ports = (box: Box, p: Pt): number[] =>
      ANCHORS.map((i) => ({ i, at: anchorPoint(box, i) }))
        .filter(({ at }) => leaving(at, p) > 0.35 && sees(at, p))
        .sort((u, v) => d(u.at, p) - d(v.at, p) || u.i - v.i)
        .slice(0, 3)
        .map(({ i }) => i)
    const plans: Array<{ d: number; i: number; j: number }> = []
    for (let i = 0; i < via.length; i++) {
      plans.push({ d: d(a, via[i].p) + d(via[i].p, b), i, j: -1 })
      for (let j = 0; j < via.length; j++) {
        if (i !== j) plans.push({ d: COST.bend + d(a, via[i].p) + d(via[i].p, via[j].p) + d(via[j].p, b), i, j })
      }
    }
    plans.sort((u, v) => u.d - v.d || u.i - v.i || u.j - v.j)
    const shapes: LineShape[] = this.preference === 'auto' ? ['curved', 'straight'] : [this.preference]
    const detours = Math.ceil((FULL.detours * keep) / FULL.bent)
    let taken = 0
    // Visibility is only worked out for the plans reached, shortest first.
    for (const { i, j } of plans) {
      if (taken >= detours) break
      const first = via[i]
      const last = j < 0 ? first : via[j]
      const outs = (first.out ??= ports(from, first.p))
      if (outs.length === 0) continue
      const ins = (last.into ??= ports(to, last.p))
      if (ins.length === 0 || (j >= 0 && !sees(first.p, last.p))) continue
      taken++
      const waypoints = j < 0 ? [first.p] : [first.p, last.p]
      const per = j < 0 ? 3 : 2
      for (const f of outs.slice(0, per)) for (const t of ins.slice(0, per)) for (const shape of shapes) this.add(shape, waypoints, f, t)
    }
    // Nothing clear yet: the wide sweeps around the whole field of obstacles.
    if (!this.clear) {
      const waypoints = repairRoute(from, to, { shape: this.shape }, this.hard.map((r) => grown(r, 2)), [...this.titles])
      if (waypoints.length > 0) for (const shape of shapes) this.add(shape, waypoints, undefined, undefined, true)
    }
    this.keepCheapest(keep)
  }
}

/** The corners detours turn at: just outside every shape and group title, minus those
 * that fall on (or hug) another shape. */
function detourCorners(rects: readonly Rect[], titles: readonly Rect[]): Pt[] {
  const blocked = rects.map((r) => grown(r, 10))
  const out: Pt[] = []
  for (const r of [...rects, ...titles]) {
    const c = grown(r, CORNER_GAP)
    for (const x of [c.x, c.x + c.width]) {
      for (const y of [c.y, c.y + c.height]) {
        const p = { x: Math.round(x), y: Math.round(y) }
        if (!blocked.some((b) => p.x > b.x && p.x < b.x + b.width && p.y > b.y && p.y < b.y + b.height)) out.push(p)
      }
    }
  }
  return out
}

/**
 * Choose a route for each edge, aligned with `edges`. Every edge's two shapes must be
 * in `boxes`.
 */
export function routeConnections(
  edges: readonly RouteEdge[],
  boxes: ReadonlyMap<string, Box>,
  titles: readonly Rect[],
  preference: ShapePreference = 'auto',
): Route[] {
  const n = edges.length
  if (n === 0) return []
  // In an order of their own: between two equal ways round, repairRoute keeps the first.
  const rects: Rect[] = [...boxes]
    .map(([id, b]) => ({ id, x: b.x, y: b.y, width: b.width, height: b.height }))
    .sort((a, b) => a.x - b.x || a.y - b.y || a.width - b.width || a.height - b.height)
  let ids = 0
  const nextId = () => ids++
  const options = edges.map((e) => new Candidates(
    boxes.get(e.fromId)!,
    boxes.get(e.toId)!,
    rects.filter((r) => r.id !== e.fromId && r.id !== e.toId),
    titles,
    preference,
    nextId,
  ))

  // The tolerance hubSpread counts attachment clusters with (metrics.ts).
  const pileUp = 1 + Math.max(8, 0.25 * Math.min(...rects.map((r) => Math.min(r.width, r.height))))
  const shareShape = (a: RouteEdge, b: RouteEdge) => a.fromId === b.fromId || a.fromId === b.toId || a.toId === b.fromId || a.toId === b.toId
  const apart = (a: Candidate, b: Candidate) => extentsApart(a.extent, b.extent, METRIC_CONST.MERGED_DIST)
  const crowd = (p: Pt, q: Pt): number => {
    const dx = p.x - q.x
    const dy = p.y - q.y
    if (dx > pileUp || dx < -pileUp || dy > pileUp || dy < -pileUp) return 0
    const gap = Math.hypot(dx, dy)
    // Graded: a side too short to hold them apart still spreads them out.
    return gap < pileUp ? COST.piledUp * (1 - gap / (2 * pileUp)) : 0
  }
  const pairCost = (a: Candidate, b: Candidate, ea: RouteEdge, eb: RouteEdge): number => {
    const p = a.outline
    const q = b.outline
    let cost = 0
    if (ea.fromId === eb.fromId) cost += crowd(p[0], q[0])
    if (ea.fromId === eb.toId) cost += crowd(p[0], q[q.length - 1])
    if (ea.toId === eb.fromId) cost += crowd(p[p.length - 1], q[0])
    if (ea.toId === eb.toId) cost += crowd(p[p.length - 1], q[q.length - 1])
    if (apart(a, b)) return cost
    cost += COST.crossing * crossingPoints(p, q).length
    if (p.length === 2 && q.length === 2) {
      // Two straight lines stay that close for that long only when nearly parallel.
      const [px, py, qx, qy] = [p[1].x - p[0].x, p[1].y - p[0].y, q[1].x - q[0].x, q[1].y - q[0].y]
      if (Math.abs(px * qy - py * qx) * METRIC_CONST.MERGED_LEN > 2 * METRIC_CONST.MERGED_DIST * a.length * b.length) return cost
    }
    const merged = mergedLength(p, q)
    if (merged >= METRIC_CONST.MERGED_LEN) cost += COST.merged * Math.max(0.5, Math.min(1, merged / Math.min(a.length, b.length)))
    return cost
  }
  /** The same number whichever of the two asks: {@link settle} ends because of it. */
  const ordered = (i: number, a: Candidate, j: number, b: Candidate): number => (i < j ? pairCost(a, b, edges[i], edges[j]) : pairCost(b, a, edges[j], edges[i]))
  let looks = 0
  const between = (i: number, a: Candidate, j: number, b: Candidate): number => {
    looks++
    if (apart(a, b) && !shareShape(edges[i], edges[j])) return 0
    // Two straight lines are cheaper to work out again than to look up.
    if (a.outline.length === 2 && b.outline.length === 2) return ordered(i, a, j, b)
    let cost = b.against.get(a.id)
    if (cost === undefined) b.against.set(a.id, (cost = ordered(i, a, j, b)))
    return cost
  }

  /** For each connection, the others that some choice of routes can make it meet. */
  let rivals: number[][] = []
  const findRivals = (): void => {
    const reach = options.map((o) => polylineExtent(o.list.flatMap(({ extent: [x0, y0, x1, y1] }) => [{ x: x0, y: y0 }, { x: x1, y: y1 }])))
    rivals = edges.map((e, i) => edges.flatMap((f, j) => (j !== i && (shareShape(e, f) || !extentsApart(reach[i], reach[j], METRIC_CONST.MERGED_DIST)) ? [j] : [])))
  }

  const total = (pick: Candidate[]): number => {
    let sum = 0
    for (let i = 0; i < n; i++) {
      sum += pick[i].own
      for (const j of rivals[i]) if (j > i) sum += between(i, pick[i], j, pick[j])
    }
    return sum
  }
  /** Give each connection its best route against the others' until none moves. Every
   * move lowers the total, so this ends; the pass cap is a belt. */
  const settle = (pick: Candidate[]): void => {
    let clock = 1
    const moved = new Array<number>(n).fill(1)
    const looked = new Array<number>(n).fill(0)
    for (let pass = 0; pass < 30; pass++) {
      const start = clock
      for (let i = 0; i < n; i++) {
        // Against the same routes as last time, the answer is the same.
        if (moved[i] <= looked[i] && rivals[i].every((j) => moved[j] <= looked[i])) continue
        let best = pick[i]
        let bestCost = best.own
        for (const j of rivals[i]) bestCost += between(i, best, j, pick[j])
        for (const c of options[i].list) {
          if (c.own >= bestCost) break
          let cost = c.own
          for (const j of rivals[i]) {
            cost += between(i, c, j, pick[j])
            if (cost >= bestCost) break
          }
          if (cost < bestCost - 1e-6) {
            best = c
            bestCost = cost
          }
        }
        looked[i] = clock
        if (best !== pick[i]) {
          pick[i] = best
          moved[i] = ++clock
          looked[i] = clock
        }
      }
      if (clock === start) return
    }
  }

  let seed = 7
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  const improve = (pick: Candidate[]): Candidate[] => {
    findRivals()
    const before = looks
    settle(pick)
    // A fresh start costs about as much as this first pass over everything.
    const starts = Math.min(FULL.starts, Math.floor(WORK.starts / Math.max(1, looks - before)))
    let best = pick
    let bestCost = total(best)
    for (let s = 0; s < starts; s++) {
      const next = best.map((c, i) => (random() < 0.3 ? options[i].list[Math.floor(random() * Math.min(12, options[i].list.length))] : c))
      settle(next)
      const cost = total(next)
      if (cost < bestCost - 1e-6) {
        best = next
        bestCost = cost
      }
    }
    return best
  }

  /** Connections worth a detour: in trouble themselves, or troubling one another. */
  const inTrouble = (pick: Candidate[]): Set<number> => {
    const out = new Set<number>()
    for (let i = 0; i < n; i++) {
      if (pick[i].hits > 0 || pick[i].titles > 0) out.add(i)
      for (const j of rivals[i]) {
        if (j < i || apart(pick[i], pick[j])) continue
        if (crossingPoints(pick[i].points, pick[j].points).length > 0 || mergedLength(pick[i].points, pick[j].points) >= METRIC_CONST.MERGED_LEN) out.add(i).add(j)
      }
    }
    return out
  }

  findRivals()
  const share = Math.floor(WORK.round / Math.max(1, rivals.reduce((sum, r) => sum + r.length, 0)))
  for (const o of options) o.keepCheapest(Math.max(WORK.least, Math.min(FULL.direct, share)))
  let pick = improve(options.map((o) => o.list[0]))
  const corners = detourCorners(rects, titles)
  // A detour can run into a connection that had no trouble until then.
  for (let round = 0; round < 2; round++) {
    const fresh = [...inTrouble(pick)].filter((i) => !options[i].bent)
    if (fresh.length === 0) break
    // Those that cost the drawing most first, each with as many detours as it can use:
    // a few for every connection find worse ways round for the same work.
    const load = new Map(fresh.map((i) => [i, rivals[i].reduce((sum, j) => sum + between(i, pick[i], j, pick[j]), pick[i].hits * COST.hit + pick[i].titles * COST.title)]))
    fresh.sort((a, b) => load.get(b)! - load.get(a)! || a - b)
    let left = WORK.round
    for (const i of fresh) {
      const keep = Math.min(FULL.bent, Math.floor(left / Math.max(1, rivals[i].length)))
      if (keep < WORK.least && pick[i].hits === 0) continue
      options[i].bend(corners, Math.max(WORK.least, keep))
      left -= options[i].list.length * rivals[i].length
    }
    pick = improve(pick)
  }
  return pick.map((c) => c.route)
}

/**
 * {@link routeConnections} for a layout's effective edges: the laid edges to measure
 * and draw, and the patches to write on the real connections. Edges missing a shape
 * are left out.
 */
export function layEdges(
  edges: readonly EffectiveEdge[],
  boxes: ReadonlyMap<string, Box>,
  titles: readonly Rect[],
  preference: ShapePreference,
): { laid: LaidEdge[]; connPatches: Record<string, ConnPatch> } {
  const placed = edges.filter((e) => e.fromId !== e.toId && boxes.has(e.fromId) && boxes.has(e.toId))
  const routes = routeConnections(placed, boxes, titles, preference)
  const laid: LaidEdge[] = []
  const connPatches: Record<string, ConnPatch> = {}
  placed.forEach((e, i) => {
    const route = routes[i]
    laid.push({ id: e.id, fromId: e.fromId, toId: e.toId, real: e.real, ...route })
    if (e.real) connPatches[e.id] = { ...route, waypoints: route.waypoints.length ? route.waypoints : undefined }
  })
  return { laid, connPatches }
}
