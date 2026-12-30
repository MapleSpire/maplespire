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

// Objective layout-quality metrics. These are the gates the auto-layout engine
// is held to (in tests and in the QA loop): no overlapping shapes, no
// connections cutting through unrelated shapes, and as few edge crossings
// ("spaghetti") as possible.

import { polylineLength } from './geometry'

export interface Rect {
  id: string
  x: number
  y: number
  width: number
  height: number
}

export interface Point {
  x: number
  y: number
}

export interface EdgeGeom {
  id: string
  fromId: string
  toId: string
  /** Full (faithful) polyline of the drawn edge, border endpoint → border endpoint. */
  points: Point[]
  /** Connection label, if any (for label-overlap detection). */
  label?: string
  /** Explicit dimensions for a protocol badge. Plain labels retain their usual estimate. */
  labelSize?: Pick<Rect, 'width' | 'height'>
  /** De-collided label box CENTRE (faithful: pathPoint(t)+normal·offset). When set,
   * the metric scores — and the SVG preview draws — the label here instead of at the
   * raw polyline midpoint. Produced by `placeLabels` so metric == PNG == canvas. */
  labelAt?: Point
}

/** A boundary (system/container) box + the ids of the objects that belong in it. */
export interface BoundaryBox {
  x: number
  y: number
  width: number
  height: number
  memberIds: Set<string>
  /** Height of the reserved TOP header band — the centered identity-stack region
   * (icon → title → type → description) the boundary draws. Equals the top padding the
   * layout reserved for this group ({@link groupHeaderBandHeight}); members sit right
   * below it. The masking metric and the soft-zone router treat an edge/label inside
   * this band as covering the group's header text (the "header masked" defect). */
  headerBandHeight?: number
  /** Px width of the widest centered header line (title/type/description) the group
   * draws. The band is sized to THIS (centered, clamped to the box) rather than full
   * width, so an edge grazing the band's far corners — clear of the text — isn't counted
   * as masking it (and the router isn't forced to detour around the whole top edge). */
  headerTextWidth?: number
}

// --- Parent-wrapper (boundary) header band -----------------------------------
// MIRRORS the band geometry in CanvasEngine.groupHeaderBandHeight — the SOURCE OF
// TRUTH for band geometry (src/canvas/engine/CanvasEngine.ts). A parent-wrapper
// boundary reserves a TOP band for a centered identity stack (icon → title → type →
// description) plus a slim bottom padding (the description moved to the top, so no text
// is drawn below the members anymore). The top band is computed PER GROUP so members
// never overlap it and sparse headers don't waste space. Keep these constants in
// lockstep with the HDR_* / MIN_HEADER_BAND / GROUP_FOOTER_PAD constants in CanvasEngine.
const HDR_MIN_BAND = 46     // floor — parity with the legacy top reservation
const HDR_TOP_INSET = 24    // stack top (clears the corner-affordance hit band)
const HDR_BOTTOM_INSET = 12 // gap between the stack and the first member
const HDR_ICON = 20
const HDR_GAP_ICON = 8
const HDR_TITLE_BASE = 14
const HDR_TYPE = 10
const HDR_GAP_TYPE = 4
const HDR_DESC_BASE = 12
const HDR_GAP_DESC = 6

/** Slim bottom padding a parent-wrapper boundary reserves below its lowest member. The
 * description/type now lives in the top header band, so nothing is drawn here. Mirrors
 * GROUP_FOOTER_PAD in CanvasEngine. */
export const GROUP_FOOTER_PAD = 28

/** Top reservation for a STANDARD (non-parent-wrapper) group — the header band that holds
 * the top-left icon + title row, sized so the row (icon bottom ≈ y+32) clears the first
 * member with a comfortable gap. Single source of truth for the custom + ELK layouts and
 * the SVG preview; MIRRORED by GROUP_STD_HEADER_PAD in CanvasEngine (the live renderer) —
 * keep the two in lockstep. (Sides/bottom stay at the symmetric GROUP_PAD.) */
export const GROUP_STD_PAD_TOP = 52

/** Symmetric side/bottom padding a group box reserves around its members. Third
 *  home for this number until now — the layout engine, the ELK layout and the
 *  Structurizr JSON importer each had their own 30, and a group box that
 *  disagrees with the canvas clips its own title. */
export const GROUP_SIDE_PAD = 30

/** Rough px width of a group title (Segoe UI ~ 0.55em/char) — floors a group box
 *  width so its (never-clipped) title fits. Parent wrappers draw at font 13,
 *  model-level groups at font 11. */
export function groupTitleMinWidth(name: string, fontSize: number): number {
  return Math.ceil((name?.length ?? 0) * fontSize * 0.55) + 40
}

/** Height of the reserved TOP header band for a parent-wrapper boundary, sized to the
 * present elements at base font (presence + base line heights only — no text
 * measurement, identical to CanvasEngine.groupHeaderBandHeight). This is exactly the
 * top padding the layout must reserve so the rendered centered stack — which only ever
 * shrinks from these base sizes — never overlaps the members. */
export function groupHeaderBandHeight(g: { icon?: string; name?: string; type?: string; description?: string }): number {
  let stack = 0
  if (g.icon) stack += HDR_ICON + HDR_GAP_ICON
  if (g.name?.trim()) stack += Math.round(HDR_TITLE_BASE * 1.25)
  if (g.type?.trim()) stack += HDR_GAP_TYPE + Math.round(HDR_TYPE * 1.3)
  if (g.description?.trim()) stack += HDR_GAP_DESC + Math.round(HDR_DESC_BASE * 1.3)
  if (stack === 0) return HDR_MIN_BAND
  return Math.max(HDR_MIN_BAND, HDR_TOP_INSET + stack + HDR_BOTTOM_INSET)
}

export interface LayoutMetrics {
  /** How much of `width` was added to make room for labels (graph.ts `makeRoomForLabels`). */
  labelRoom?: number
  nodeCount: number
  edgeCount: number
  /** Pairs of node rectangles that overlap (respecting the min-gap margin). */
  nodeOverlaps: number
  /** Smallest gap between any two node rectangles (negative = overlapping). */
  minGap: number
  /** Points where two drawn edges visibly cross ({@link crossingPoints}) — edges that
   * share a node included, their common attachment point excepted. */
  edgeCrossings: number
  /** Pairs of edges drawn on top of one another for {@link METRIC_CONST.MERGED_LEN}
   * px or more: two lines that read as one. */
  mergedEdges: number
  /** Edges running through the inside of one of their own two shapes. */
  selfOverlaps: number
  /** Edge segments that pass through a node rect that is not their endpoint. */
  edgeNodeOverlaps: number
  /** Mean over hubs (degree ≥ HUB_DEGREE) of distinct-attachment fraction (1 = ports
   * fully distributed, low = edges piled at one point → "spray"). 1 when no hubs. */
  hubSpread: number
  /** Label rectangles overlapping other labels or unrelated node rects. */
  labelOverlaps: number
  totalEdgeLength: number
  medianEdgeLength: number
  /** Mean detour ratio − 1 over edges: 0 = every edge a straight shot, higher =
   * bowed / waypointed / S-curved ("connections more complex than they should be").
   * Lets the portfolio prefer the candidate that draws the same edges straighter. */
  bendiness: number
  /** Non-adjacent edge pairs running near-parallel and close (clutter/bundling). */
  nearParallelPairs: number
  /** Max number of boxes closer than CROWD_GAP to any one node (excessive proximity). */
  localDensity: number
  /** Non-member object nodes whose centre falls inside a boundary (system/container)
   * box — or, in the auto-layout's own candidate scoring, a model-level group box. */
  boundaryViolations: number
  /** Non-member object nodes overlapping such a box by at least STRADDLE_MIN on both
   * axes without their centre inside it (half in, half out), plus pairs of such
   * boxes that share no member yet overlap by as much. Soft. */
  groupStraddles: number
  /** Edges or edge-labels routed across a boundary's reserved TOP header band (the
   * centered identity stack — icon/title/type/description — would be masked by the
   * connection). */
  headerBandHits: number
  width: number
  height: number
  area: number
  aspect: number
  /** Zoom at which the canvas opens this diagram (≤ 1): see {@link fitZoom}. */
  fitZoom: number
  /** Single scalar — lower is better. Overlap terms dominate. */
  score: number
}

// Tunables for the soft metrics + score (the QA loop adjusts weights here).
export const METRIC_CONST = {
  HUB_DEGREE: 5,
  PARALLEL_DEG: 12,
  BUNDLE_DIST: 24,
  REF_EDGE_LEN: 300,
  /** Border gap below which two shapes crowd each other. Under every spacing the
   * engines use on purpose (ELK root 60, boundary interiors 40, isolated grid 40,
   * custom 70), so only a genuinely cramped placement counts. */
  CROWD_GAP: 30,
  /** Overlap (px, on both axes) at which a non-member shape straddles a group box. */
  STRADDLE_MIN: 8,
  /** Two edges closer than this (px) read as one line… */
  MERGED_DIST: 5,
  /** …once they run that way for this long (px). */
  MERGED_LEN: 40,
  /** Around an attachment point two edges share, they do not count as crossing. */
  SHARED_END_RADIUS: 14,
  /** Room the canvas gives a diagram in a 1500x950 window with both side panels
   * open, and the margin `zoomToFit` keeps on each side of it. Checked 2026-12-24
   * against the zoom the app displays: 930x600 → 73 %, 784x1071 → 75 %,
   * 2203x1228 → 34 %. */
  FIT_ROOM: { width: 820, height: 950 },
  FIT_MARGIN: 100,
  /** Fitted below this zoom, a diagram has to be zoomed into before it can be read
   * (under 0.35 the canvas paints no text at all: LOW_ZOOM_LOD in CanvasEngine). */
  READABLE_ZOOM: 0.5,
}
const WEIGHTS = {
  nodeOverlap: 1000,
  edgeNodeOverlap: 200,
  boundary: 300,
  // crossing: raised 5→20 after vision QA found edge crossings (not bends) are the
  // dominant "complex connections" signal yet were barely scored. 20 flips the
  // portfolio onto lower-crossing candidates where they exist (FSContainers 4→1,
  // big-bank Containers 1→0; total 24→18 across QA fixtures) with no hard-gate or
  // descBand regression. Measured: 40 changes nothing more (the marginal candidates
  // flip by 20), so 20 is the minimal sufficient weight — don't raise further.
  crossing: 20,
  hub: 40,
  label: 15,
  nearParallel: 3,
  length: 5,
  density: 4,
  aspect: 10,
  bend: 60,
  // headerBand: an edge/label over a boundary's centered TOP header (the masking
  // defect). Cut from the legacy 150 (which was tuned for the OLD *bottom* description
  // band — rarely in an edge's path, so a heavy penalty almost never fired). The top
  // header sits directly above the members where external edges enter, so it's
  // structurally far more exposed; at 150/hit it dominated everything and pushed the
  // portfolio onto high-crossing / heavily-detoured candidates just to shave a hit. 40
  // (2× a crossing) keeps header masking a real, meaningful penalty without distorting
  // selection away from the crossing/bend axes.
  headerBand: 40,
  // straddle: a third of a hard boundary violation — enough that any candidate
  // keeping non-members clear of group boxes wins over one that does not, without
  // ranking a straddle above an edge cut through a shape (200).
  straddle: 100,
  // merged: worse than a crossing — the reader cannot tell the two lines apart at all.
  merged: 30,
  // selfOverlap: half of an edge cutting through a third shape (200): the line is
  // hidden under its own shape, so its arrow seems to come from the wrong side.
  selfOverlap: 100,
  // unreadable: per step of 1/zoom past READABLE_ZOOM. Without it a 2203x1228 layout
  // of 12 shapes, opened at 34 % with no text drawn, beat an 822x728 one for a single
  // crossing less. Measured 2026-12-24 on the 50 fixture views and 4 diagrams taken
  // from the running app: every weight from 60 to 100 fixes that one and changes no
  // other choice; 50 does not fix it.
  unreadable: 80,
}

/** The zoom the canvas opens a `width`x`height` diagram at, never above 1. */
export function fitZoom(width: number, height: number): number {
  const { FIT_ROOM, FIT_MARGIN } = METRIC_CONST
  return Math.min(1, FIT_ROOM.width / (width + FIT_MARGIN * 2), FIT_ROOM.height / (height + FIT_MARGIN * 2))
}

export function rectCenter(r: Rect): Point {
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
}

/** The on-canvas bounding box of an edge label centred at `c`. Single source of truth
 * for label sizing — shared by the metric (`labelOverlaps`/`headerBandHits`), the
 * de-collision solver (`placeLabels`), and the SVG preview, so all three agree. */
export function labelRect(id: string, c: Point, label: string, size?: EdgeGeom['labelSize']): Rect {
  const width = size?.width ?? Math.min(label.length * 5.5, 160) + 8
  const height = size?.height ?? 16
  return { id, x: c.x - width / 2, y: c.y - height / 2, width, height }
}

/** Px width of the widest centered header line a parent-wrapper boundary draws — title
 * (font 14), type (font 10), or description (font 12), Segoe UI ≈ 0.55em/char, matching
 * the canvas's base header fonts (HDR_TITLE_BASE/HDR_TYPE/HDR_DESC_BASE). Used to size
 * the header band to the ACTUAL centered text. */
export function headerTextWidth(name?: string, type?: string, description?: string): number {
  const nw = name ? name.length * HDR_TITLE_BASE * 0.55 : 0
  const tw = type ? type.length * HDR_TYPE * 0.55 : 0
  const dw = description ? description.length * HDR_DESC_BASE * 0.55 : 0
  return Math.max(nw, tw, dw)
}

/** The centered TOP header band a parent-wrapper boundary draws, as a Rect — or null if
 * it has no header text. Spans the full reserved band ({@link headerBandHeight}) from the
 * box top — the whole region the identity stack occupies and members are kept out of;
 * width = the widest header line (clamped to the box), centered. Single source shared by
 * the metric (`headerBandHits`) and the soft-zone router so they agree on which strip
 * must stay clear of edges/labels (the "header masked" defect). Covering the full
 * reserved band (not just the glyph rows) matches the legacy bottom-band convention and,
 * for the routing soft zone, keeps the custom fallback from detouring hard around an
 * unavoidable central band (which would trade masking for excessive bends/crossings). */
export function headerBandRect(b: BoundaryBox): Rect | null {
  const tw = b.headerTextWidth ?? 0
  if (tw <= 0) return null
  const w = Math.min(tw, b.width)
  const h = b.headerBandHeight ?? HDR_MIN_BAND
  return { id: 'header', x: b.x + (b.width - w) / 2, y: b.y, width: w, height: h }
}

/** Do two rects overlap, treating `gap` as required clear space between them? */
export function rectsOverlap(a: Rect, b: Rect, gap = 0): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  )
}

/** Signed gap between two rects: distance apart, or negative penetration depth. */
export function rectGap(a: Rect, b: Rect): number {
  const dx = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width))
  const dy = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height))
  // If overlapping on both axes, gap is negative (max of the two penetrations).
  if (dx < 0 && dy < 0) return Math.max(dx, dy)
  if (dx < 0) return dy
  if (dy < 0) return dx
  return Math.hypot(dx, dy)
}

function orient(a: Point, b: Point, c: Point): number {
  const v = (b.y - a.y) * (c.x - b.x) - (b.x - a.x) * (c.y - b.y)
  if (Math.abs(v) < 1e-9) return 0
  return v > 0 ? 1 : 2
}

function onSeg(a: Point, b: Point, p: Point): boolean {
  return (
    Math.min(a.x, b.x) - 1e-9 <= p.x &&
    p.x <= Math.max(a.x, b.x) + 1e-9 &&
    Math.min(a.y, b.y) - 1e-9 <= p.y &&
    p.y <= Math.max(a.y, b.y) + 1e-9
  )
}

/** Proper segment intersection (shared endpoints do NOT count as crossings). */
export function segmentsCross(p1: Point, p2: Point, p3: Point, p4: Point): boolean {
  // Shared endpoint → not a crossing.
  const samePt = (a: Point, b: Point) => Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6
  if (samePt(p1, p3) || samePt(p1, p4) || samePt(p2, p3) || samePt(p2, p4)) return false

  const o1 = orient(p1, p2, p3)
  const o2 = orient(p1, p2, p4)
  const o3 = orient(p3, p4, p1)
  const o4 = orient(p3, p4, p2)
  if (o1 !== o2 && o3 !== o4) return true
  if (o1 === 0 && onSeg(p1, p2, p3)) return true
  if (o2 === 0 && onSeg(p1, p2, p4)) return true
  if (o3 === 0 && onSeg(p3, p4, p1)) return true
  if (o4 === 0 && onSeg(p3, p4, p2)) return true
  return false
}

type Extent = [minX: number, minY: number, maxX: number, maxY: number]

/** The bounding box of a polyline, for cheap "these two cannot meet" tests. */
export function polylineExtent(points: Point[]): Extent {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of points) {
    minX = Math.min(minX, p.x)
    minY = Math.min(minY, p.y)
    maxX = Math.max(maxX, p.x)
    maxY = Math.max(maxY, p.y)
  }
  return [minX, minY, maxX, maxY]
}

export function extentsApart(a: Extent, b: Extent, gap = 0): boolean {
  return a[0] > b[2] + gap || b[0] > a[2] + gap || a[1] > b[3] + gap || b[1] > a[3] + gap
}

const NOWHERE: readonly Point[] = []
const near = (p: Point, q: Point, d: number) => (p.x - q.x) ** 2 + (p.y - q.y) ** 2 < d * d

/**
 * Every point where two drawn edges visibly cross. The router and the score both
 * count crossings with this one function, so a route is chosen on what it is then
 * scored on (within 0.3 px on a curve: the router thins them).
 *
 * Two edges meeting at a common attachment point are not crossing there, but may
 * well cross further along — on the way out of a hub, typically. Those crossings
 * used to be left out for every pair of edges sharing a node: 70 of the 97 visible
 * ones over the 50 fixture views (2026-12-24), so the layout never tried to avoid them.
 */
export function crossingPoints(a: readonly Point[], b: readonly Point[]): readonly Point[] {
  let out: Point[] | undefined
  // Millions of calls while routing a dense diagram: nothing is allocated until two
  // segments do meet.
  for (let i = 0; i + 1 < a.length; i++) {
    const p = a[i]
    const q = a[i + 1]
    const rx = q.x - p.x
    const ry = q.y - p.y
    const x0 = rx < 0 ? q.x : p.x
    const x1 = rx < 0 ? p.x : q.x
    const y0 = ry < 0 ? q.y : p.y
    const y1 = ry < 0 ? p.y : q.y
    for (let j = 0; j + 1 < b.length; j++) {
      const c = b[j]
      const d = b[j + 1]
      if ((c.x < x0 && d.x < x0) || (c.x > x1 && d.x > x1) || (c.y < y0 && d.y < y0) || (c.y > y1 && d.y > y1)) continue
      const sx = d.x - c.x
      const sy = d.y - c.y
      const den = rx * sy - ry * sx
      if (Math.abs(den) < 1e-9) continue
      const t = ((c.x - p.x) * sy - (c.y - p.y) * sx) / den
      // Written so that a NaN (a shape of no height level with the other) is no crossing.
      if (!(t >= 0 && t <= 1)) continue
      const u = ((c.x - p.x) * ry - (c.y - p.y) * rx) / den
      if (!(u >= 0 && u <= 1)) continue
      const at = { x: p.x + t * rx, y: p.y + t * ry }
      const r = METRIC_CONST.SHARED_END_RADIUS
      const shared = (e: Point) => near(at, e, r) && (near(e, b[0], r) || near(e, b[b.length - 1], r))
      if (shared(a[0]) || shared(a[a.length - 1])) continue
      // One crossing on a joint between two segments is found twice.
      if (!out) out = [at]
      else if (!out.some((o) => near(at, o, 4))) out.push(at)
    }
  }
  return out ?? NOWHERE
}

/**
 * The part of segment p→q lying within `dist` of segment a→b, as distances from p.
 * The points that close to a segment form a convex shape — a band with two round
 * ends — so a line meets it in one interval.
 */
function closeStretch(p: Point, q: Point, a: Point, b: Point, dist: number): [number, number] | null {
  const len = Math.hypot(q.x - p.x, q.y - p.y)
  if (len === 0) return null
  const ux = (q.x - p.x) / len
  const uy = (q.y - p.y) / len
  let lo = Infinity
  let hi = -Infinity
  for (const end of [a, b]) {
    const along = (end.x - p.x) * ux + (end.y - p.y) * uy
    const away = (end.x - p.x) * uy - (end.y - p.y) * ux
    const half = dist * dist - away * away
    if (half < 0) continue
    lo = Math.min(lo, along - Math.sqrt(half))
    hi = Math.max(hi, along + Math.sqrt(half))
  }
  const span = Math.hypot(b.x - a.x, b.y - a.y)
  if (span > 0) {
    const vx = (b.x - a.x) / span
    const vy = (b.y - a.y) / span
    // Clip the line to the band: 0 ≤ position along a→b ≤ span, |offset| ≤ dist.
    let from = -Infinity
    let to = Infinity
    const clip = (start: number, rate: number, min: number, max: number) => {
      if (Math.abs(rate) < 1e-9) {
        if (start < min || start > max) to = -Infinity
        return
      }
      from = Math.max(from, Math.min((min - start) / rate, (max - start) / rate))
      to = Math.min(to, Math.max((min - start) / rate, (max - start) / rate))
    }
    clip((p.x - a.x) * vx + (p.y - a.y) * vy, ux * vx + uy * vy, 0, span)
    clip((p.x - a.x) * vy - (p.y - a.y) * vx, ux * vy - uy * vx, -dist, dist)
    if (from <= to) {
      lo = Math.min(lo, from)
      hi = Math.max(hi, to)
    }
  }
  lo = Math.max(lo, 0)
  hi = Math.min(hi, len)
  return lo < hi ? [lo, hi] : null
}

/** Length (px) of `a` drawn within `dist` of `b`. */
export function mergedLength(a: Point[], b: Point[], dist: number = METRIC_CONST.MERGED_DIST): number {
  let length = 0
  const [bx0, by0, bx1, by1] = polylineExtent(b)
  for (let i = 0; i + 1 < a.length; i++) {
    const p = a[i]
    const q = a[i + 1]
    if (Math.min(p.x, q.x) > bx1 + dist || Math.max(p.x, q.x) < bx0 - dist || Math.min(p.y, q.y) > by1 + dist || Math.max(p.y, q.y) < by0 - dist) continue
    const stretches: Array<[number, number]> = []
    for (let j = 0; j + 1 < b.length; j++) {
      const c = b[j]
      const d = b[j + 1]
      if (Math.max(p.x, q.x) + dist < Math.min(c.x, d.x) || Math.max(c.x, d.x) + dist < Math.min(p.x, q.x)) continue
      if (Math.max(p.y, q.y) + dist < Math.min(c.y, d.y) || Math.max(c.y, d.y) + dist < Math.min(p.y, q.y)) continue
      const stretch = closeStretch(p, q, c, d, dist)
      if (stretch) stretches.push(stretch)
    }
    // Neighbouring segments of `b` cover overlapping stretches: count each once.
    stretches.sort((s, t) => s[0] - t[0])
    let covered = 0
    for (const [from, to] of stretches) {
      if (to <= covered) continue
      length += to - Math.max(from, covered)
      covered = to
    }
  }
  return length
}

/** Does an edge run through the inside of one of its own two shapes? Its two ends sit
 * on the border, so the shapes are shrunk by 4px first. */
export function crossesOwnShape(points: Point[], from: Omit<Rect, 'id'>, to: Omit<Rect, 'id'>): boolean {
  for (const b of [from, to]) {
    const inner: Rect = { id: '', x: b.x + 4, y: b.y + 4, width: b.width - 8, height: b.height - 8 }
    if (inner.width <= 0 || inner.height <= 0) continue
    for (let i = 0; i + 1 < points.length; i++) if (segmentIntersectsRect(points[i], points[i + 1], inner)) return true
  }
  return false
}

/** Does a segment pass through (intersect the interior/border of) a rect? */
export function segmentIntersectsRect(p1: Point, p2: Point, r: Rect): boolean {
  if (Math.max(p1.x, p2.x) < r.x || Math.min(p1.x, p2.x) > r.x + r.width) return false
  if (Math.max(p1.y, p2.y) < r.y || Math.min(p1.y, p2.y) > r.y + r.height) return false
  const inside = (p: Point) =>
    p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height
  if (inside(p1) || inside(p2)) return true
  const tl = { x: r.x, y: r.y }
  const tr = { x: r.x + r.width, y: r.y }
  const bl = { x: r.x, y: r.y + r.height }
  const br = { x: r.x + r.width, y: r.y + r.height }
  return (
    segmentsCrossInclusive(p1, p2, tl, tr) ||
    segmentsCrossInclusive(p1, p2, tr, br) ||
    segmentsCrossInclusive(p1, p2, br, bl) ||
    segmentsCrossInclusive(p1, p2, bl, tl)
  )
}

function segmentsCrossInclusive(p1: Point, p2: Point, p3: Point, p4: Point): boolean {
  const o1 = orient(p1, p2, p3)
  const o2 = orient(p1, p2, p4)
  const o3 = orient(p3, p4, p1)
  const o4 = orient(p3, p4, p2)
  if (o1 !== o2 && o3 !== o4) return true
  if (o1 === 0 && onSeg(p1, p2, p3)) return true
  if (o2 === 0 && onSeg(p1, p2, p4)) return true
  if (o3 === 0 && onSeg(p3, p4, p1)) return true
  if (o4 === 0 && onSeg(p3, p4, p2)) return true
  return false
}

export function computeMetrics(rects: Rect[], edges: EdgeGeom[], gap = 0, boundaries: BoundaryBox[] = []): LayoutMetrics {
  let nodeOverlaps = 0
  let minGap = Infinity
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const g = rectGap(rects[i], rects[j])
      if (g < minGap) minGap = g
      if (rectsOverlap(rects[i], rects[j], gap)) nodeOverlaps++
    }
  }
  if (!Number.isFinite(minGap)) minGap = 0

  // What two edges do to each other: visible crossings, and running as one line.
  let edgeCrossings = 0
  let mergedEdges = 0
  const extents = edges.map((e) => polylineExtent(e.points))
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 1; j < edges.length; j++) {
      if (extentsApart(extents[i], extents[j], METRIC_CONST.MERGED_DIST)) continue
      edgeCrossings += crossingPoints(edges[i].points, edges[j].points).length
      if (mergedLength(edges[i].points, edges[j].points) >= METRIC_CONST.MERGED_LEN) mergedEdges++
    }
  }

  const rectById = new Map(rects.map((r) => [r.id, r]))
  let selfOverlaps = 0
  for (const e of edges) {
    const from = rectById.get(e.fromId)
    const to = rectById.get(e.toId)
    if (from && to && crossesOwnShape(e.points, from, to)) selfOverlaps++
  }

  // Edges cutting through unrelated node rects.
  let edgeNodeOverlaps = 0
  for (const e of edges) {
    for (const r of rects) {
      if (r.id === e.fromId || r.id === e.toId) continue
      // Shrink the rect slightly so an edge grazing the border isn't a hit.
      const shrunk: Rect = { id: r.id, x: r.x + 2, y: r.y + 2, width: r.width - 4, height: r.height - 4 }
      if (shrunk.width <= 0 || shrunk.height <= 0) continue
      let hit = false
      for (let k = 0; k + 1 < e.points.length; k++) {
        if (segmentIntersectsRect(e.points[k], e.points[k + 1], shrunk)) {
          hit = true
          break
        }
      }
      if (hit) edgeNodeOverlaps++
    }
  }

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const r of rects) {
    minX = Math.min(minX, r.x)
    minY = Math.min(minY, r.y)
    maxX = Math.max(maxX, r.x + r.width)
    maxY = Math.max(maxY, r.y + r.height)
  }
  const width = rects.length ? maxX - minX : 0
  const height = rects.length ? maxY - minY : 0
  const aspect = height > 0 ? Math.round((width / height) * 100) / 100 : 0

  // ── soft / visual-quality metrics ──────────────────────────────────────────
  const minSide = rects.length ? Math.min(...rects.map((r) => Math.min(r.width, r.height))) : 60

  // Edge lengths (on the faithful polyline).
  const lengths = edges.map((e) => polylineLength(e.points))
  const totalEdgeLength = Math.round(lengths.reduce((s, l) => s + l, 0))
  const medianEdgeLength = Math.round(median(lengths))

  // Bendiness: mean (polylineLength / straight-line distance) − 1 over edges with a
  // meaningful span. A straight shot ≈ 0; a bowed S-curve or a detoured route > 0.
  const detours: number[] = []
  for (let i = 0; i < edges.length; i++) {
    const pts = edges[i].points
    if (pts.length < 2) continue
    const straight = Math.hypot(pts[pts.length - 1].x - pts[0].x, pts[pts.length - 1].y - pts[0].y)
    if (straight < 1) continue
    detours.push(Math.max(0, lengths[i] / straight - 1))
  }
  const bendiness = detours.length ? round2(detours.reduce((s, d) => s + d, 0) / detours.length) : 0

  // Hub attachment dispersion: per node, how spread out are its edge endpoints.
  const attach = new Map<string, Point[]>()
  const pushAttach = (id: string, p: Point) => {
    const l = attach.get(id) ?? []
    l.push(p)
    attach.set(id, l)
  }
  for (const e of edges) {
    if (e.points.length < 2) continue
    pushAttach(e.fromId, e.points[0])
    pushAttach(e.toId, e.points[e.points.length - 1])
  }
  const tol = Math.max(8, minSide * 0.25)
  const hubFractions: number[] = []
  for (const [, pts] of attach) {
    if (pts.length < METRIC_CONST.HUB_DEGREE) continue
    // Count distinct attachment clusters within `tol`.
    const clusters: Point[] = []
    for (const p of pts) {
      if (!clusters.some((c) => Math.hypot(c.x - p.x, c.y - p.y) <= tol)) clusters.push(p)
    }
    hubFractions.push(clusters.length / pts.length)
  }
  const hubSpread = hubFractions.length ? round2(hubFractions.reduce((s, f) => s + f, 0) / hubFractions.length) : 1

  // Label overlaps: label rect at the (de-collided) label centre when `placeLabels`
  // has run, else the raw polyline midpoint.
  const labelRects: Rect[] = []
  for (const e of edges) {
    if (!e.label || e.points.length === 0) continue
    const c = e.labelAt ?? e.points[Math.floor(e.points.length / 2)]
    labelRects.push(labelRect(e.id, c, e.label, e.labelSize))
  }
  let labelOverlaps = 0
  for (let i = 0; i < labelRects.length; i++) {
    for (let j = i + 1; j < labelRects.length; j++) {
      if (rectsOverlap(labelRects[i], labelRects[j])) labelOverlaps++
    }
    for (const r of rects) {
      if (rectsOverlap(labelRects[i], r)) {
        labelOverlaps++
        break
      }
    }
  }

  // Near-parallel + close edge pairs (clutter/bundling).
  let nearParallelPairs = 0
  const dirs = edges.map((e) => {
    const a = e.points[0]
    const b = e.points[e.points.length - 1]
    return { ang: Math.atan2(b.y - a.y, b.x - a.x), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 }
  })
  const thresh = (METRIC_CONST.PARALLEL_DEG * Math.PI) / 180
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 1; j < edges.length; j++) {
      const share =
        edges[i].fromId === edges[j].fromId || edges[i].fromId === edges[j].toId ||
        edges[i].toId === edges[j].fromId || edges[i].toId === edges[j].toId
      if (share) continue
      let da = Math.abs(dirs[i].ang - dirs[j].ang) % Math.PI
      if (da > Math.PI / 2) da = Math.PI - da
      if (da < thresh && Math.hypot(dirs[i].mx - dirs[j].mx, dirs[i].my - dirs[j].my) < METRIC_CONST.BUNDLE_DIST) {
        nearParallelPairs++
      }
    }
  }

  // Local density: the most boxes crowding any one node — border-to-border gap under
  // CROWD_GAP. Measured on GAPS, not centres: a centre radius (220px, until
  // 2026-10-21) counted ELK's ordinary 60px spacing between 150px-wide shapes
  // (centres ~210px apart) as crowding while the custom engine's 70px spacing
  // (~220px) escaped it, so a normally spaced ELK candidate paid 8–12 points the
  // custom engine never did — enough to hand the PRET `FSSystemContext` view to the
  // custom engine's off-centre hub and long diagonals (score 11 vs 17).
  let localDensity = 0
  for (let i = 0; i < rects.length; i++) {
    let count = 0
    for (let j = 0; j < rects.length; j++) {
      if (i !== j && rectGap(rects[i], rects[j]) < METRIC_CONST.CROWD_GAP) count++
    }
    localDensity = Math.max(localDensity, count)
  }

  // Boundary violations: a non-member object node whose centre falls inside a
  // boundary/group box (it should sit OUTSIDE the box). A non-member that only
  // STRADDLES the box edge is counted separately (groupStraddles, soft): it reads as
  // half a member — grouped.dsl's Legacy ERP sat half inside "Cloud" — but a few
  // pixels of overlap in a hand-placed layout is not worth failing the hard gate.
  let boundaryViolations = 0
  let groupStraddles = 0
  for (const b of boundaries) {
    for (const r of rects) {
      if (b.memberIds.has(r.id)) continue
      const cx = r.x + r.width / 2
      const cy = r.y + r.height / 2
      if (cx > b.x && cx < b.x + b.width && cy > b.y && cy < b.y + b.height) {
        boundaryViolations++
        continue
      }
      const ox = Math.min(r.x + r.width, b.x + b.width) - Math.max(r.x, b.x)
      const oy = Math.min(r.y + r.height, b.y + b.height) - Math.max(r.y, b.y)
      if (ox >= METRIC_CONST.STRADDLE_MIN && oy >= METRIC_CONST.STRADDLE_MIN) groupStraddles++
    }
  }
  // Two group boxes that share no member must not overlap either: each box then
  // draws over the other's title and members. Object rects alone cannot see it —
  // a box widened to its title can cover a neighbouring group's empty margin.
  for (let i = 0; i < boundaries.length; i++) {
    for (let j = i + 1; j < boundaries.length; j++) {
      const a = boundaries[i]
      const b = boundaries[j]
      let shared = false
      for (const m of a.memberIds) if (b.memberIds.has(m)) { shared = true; break }
      if (shared) continue
      const ox = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
      const oy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
      if (ox >= METRIC_CONST.STRADDLE_MIN && oy >= METRIC_CONST.STRADDLE_MIN) groupStraddles++
    }
  }

  // Header-band collisions: an edge polyline or an edge label that lands over the
  // group's centered TOP header (icon/title/type/description) would mask it. The band is
  // sized to the ACTUAL text width (centered), so an edge entering the group's top-left/
  // right corner — clear of the text — isn't penalized (only genuine masking is).
  let headerBandHits = 0
  for (const b of boundaries) {
    const band = headerBandRect(b)
    if (!band) continue
    for (const lr of labelRects) {
      if (rectsOverlap(lr, band)) headerBandHits++
    }
    for (const e of edges) {
      for (let k = 0; k + 1 < e.points.length; k++) {
        if (segmentIntersectsRect(e.points[k], e.points[k + 1], band)) {
          headerBandHits++
          break
        }
      }
    }
  }

  const zoom = fitZoom(width, height)
  // Aspect penalty: 0 in [0.5, 2], grows outside. A strip costs zoom, so one that opens
  // at full size costs little: uncapped, two shapes side by side lost to the same two
  // stacked, whose line then had to curve around the group's title (pret
  // AzureObservabilityFlow). With no cost at all, ties went to one tall column.
  const strip = aspect === 0 ? 0 : aspect > 2 ? aspect - 2 : aspect < 0.5 ? 0.5 - aspect : 0
  const aspectPenalty = zoom === 1 ? Math.min(1, strip) : strip

  const unreadable = Math.max(0, 1 / zoom - 1 / METRIC_CONST.READABLE_ZOOM)

  const score = Math.round(
    nodeOverlaps * WEIGHTS.nodeOverlap +
      edgeNodeOverlaps * WEIGHTS.edgeNodeOverlap +
      boundaryViolations * WEIGHTS.boundary +
      edgeCrossings * WEIGHTS.crossing +
      mergedEdges * WEIGHTS.merged +
      selfOverlaps * WEIGHTS.selfOverlap +
      (1 - hubSpread) * WEIGHTS.hub +
      labelOverlaps * WEIGHTS.label +
      nearParallelPairs * WEIGHTS.nearParallel +
      (medianEdgeLength / METRIC_CONST.REF_EDGE_LEN) * WEIGHTS.length +
      localDensity * WEIGHTS.density +
      aspectPenalty * WEIGHTS.aspect +
      bendiness * WEIGHTS.bend +
      headerBandHits * WEIGHTS.headerBand +
      groupStraddles * WEIGHTS.straddle +
      unreadable * WEIGHTS.unreadable,
  )

  return {
    nodeCount: rects.length,
    edgeCount: edges.length,
    nodeOverlaps,
    minGap: Math.round(minGap),
    edgeCrossings,
    mergedEdges,
    selfOverlaps,
    edgeNodeOverlaps,
    hubSpread,
    labelOverlaps,
    totalEdgeLength,
    medianEdgeLength,
    bendiness,
    nearParallelPairs,
    localDensity,
    boundaryViolations,
    groupStraddles,
    headerBandHits,
    width: Math.round(width),
    height: Math.round(height),
    area: Math.round(width * height),
    aspect,
    fitZoom: Math.round(zoom * 100) / 100,
    score,
  }
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
function round2(x: number): number {
  return Math.round(x * 100) / 100
}
