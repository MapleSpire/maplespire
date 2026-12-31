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
import { applyPose, type CameraPose } from './camera'
import { labelAbbreviations, onWireMaxDistance, onWireSpots, wireAnchor, type Box } from './connLabelPlacement'
import { inkWidth } from './boardType'
import { BoxGrid, exceptSource, freeScale, INTER_CAP_EM, legibleScale, type ObstacleSource, overlapsAny, roomiestSpot, scaleAbout, settleScales, unionSource } from './labelLegibility'
import { convexGap, convexHull, convexOverlap } from './screenClearance'
import { samplePath, type PathGeometry } from './connectionPath'
import { inkHeadHulls, type InkView } from './inkProjection'

export const CONN_LABEL_SIZE_LIT = 13
/** A lit connection label grows at most this much (labelLegibility.ts). */
const CONN_LABEL_MAX_GROW = 2.2
/** The names on the roofs of the sky world stay the largest on the board. */
const SKY_LABEL_MAX_GROW = 1.15
/** Screen gap (css px) a lit label plate keeps from every card and drum at
 * the default framing (quality pass "labels": 'evaluates' read as tucked
 * under Alert manager at a 0.4 px overlap). The margin absorbs the build's
 * fit pose against the live one: they agreed within 0.2 px on one probe,
 * but a harness run (tp2-labels, first pass, margin 1.5) built 'queries'
 * >= 1.5 px clear and measured it 0.8 px live, edge to edge with
 * 'searches'. At 2.5, 'reads' and 'consumes' (1.9-2.3 px) shrink in place
 * to x1.94 / x1.89 (11.9 / 8.7 px caps). */
export const LABEL_SCREEN_GAP_PX = 2.5
/** A label slid off a card on screen must still read: its projected cap
 * height at the default framing (the harness gate holds 8 px; the estimate
 * is the view-centre scale, measured 2 % over the true cap on the harness
 * board — 'evaluates' 9.2 estimated, 9.0 measured — so 0.5 px of margin). */
const LABEL_SCREEN_MIN_CAP_PX = 8.5

export const CONN_LABEL_LINE_HEIGHT = 1.2

/** The same line advance as the text mesh, plus 0.2 em above and below. */
export function connLabelPlate(text: string, size = CONN_LABEL_SIZE_LIT) {
  const lines = text.split('\n')
  let widest = 0
  for (const line of lines) widest = Math.max(widest, inkWidth(line, size))
  return { w: widest + 14, h: Math.ceil(size * (lines.length * CONN_LABEL_LINE_HEIGHT + 0.4)) }
}

/** Mutable placement state only. Rendering the committed spots is the caller's job. */
export interface LabelPlacement {
  cx: number
  cz: number
  w: number
  h: number
  anchor: { x: number; y: number }
  k: number
  /** The connection it labels (connLabelOffsets key). */
  connId: string
  /** Its entry in connLabelBoxes (the decor keeps off it). */
  boxIndex: number
  /** Arc position + signed normal offset it sits at. */
  t: number
  offset: number
  /** The arc position it prefers (stored, else the midpoint) and the side
   * a cross-wire nudge tries first — onWireSpots' ordering. */
  tPref: number
  side: number
  /** Path point + unit tangent at an arc position (its own wire). */
  sample: (t: number) => { pt: { x: number; y: number }; tan: { x: number; y: number } }
  /** Where the plate lands (centre + lift) at (t, offset), wire clearance
   * enforced — litLabelPlacement in its follow-the-pointer mode. */
  placeAt: (t: number, offset: number) => { x: number; y: number; lift: number; t: number; offset: number }
  fullText: string
  /** The lift its home spot (cx, cz) floats at — the placement pass's
   * state; the plate mesh shows it only once the pass commits. */
  lift: number
}

export type LabelPosition = { x: number; z: number; lift: number; t: number; offset: number; anchor: { x: number; y: number } }
export type NodeSolid = { id: string; kind: 'card' | 'drum' | 'tag'; pts: { x: number; y: number; z: number }[] }

interface LayoutInput {
  labels: readonly LabelPlacement[]
  obstacles: readonly (Box & { strict?: boolean })[]
  offsets: Map<string, { t: number; offset: number }>
  labelBoxes: Box[]
  routes: ReadonlyMap<string, PathGeometry>
  ink: Pick<InkView, 'layer' | 'lines' | 'arrows'>
  hasCable: (id: string) => boolean
  sky: boolean
  // A run may span frames. Sample the camera and solids in their original passes.
  framing: () => { pose: CameraPose; capPx: number }
  viewport: () => { width: number; height: number }
  nodeSolids: () => readonly NodeSolid[]
}

/** Grow and move plates in plan, then check them against their projections
 * at the default framing. Yield points keep large diagrams interactive.
 * Until completion, only the placement data changes, never the plate meshes. */
export function* layoutConnectionLabels(input: LayoutInput) {
  const { labels, ink } = input
  // the wires (the node zones above are board-plane stand-ins; the
  // screen pass below tests the nodes themselves)
  const wireObstacles: { x: number; y: number; w: number; h: number }[] = []
  const wireOwner: string[] = []
  for (const [connId, geom] of input.routes) {
    for (const p of samplePath(geom, 12)) {
      wireObstacles.push({ x: p.x - 3, y: p.y - 3, w: 6, h: 6 })
      wireOwner.push(connId)
    }
  }
  const nodeObstacleCount = input.obstacles.length
  const obstacles = [...input.obstacles, ...wireObstacles]
  // ONE index over the node zones and every wire sample for the whole
  // pass; each label's view of it drops what it may overlap
  // (labelLegibility.BoxGrid has the measurement)
  const grid = new BoxGrid(obstacles)
  const ownWire = (idx: number, own: string) => idx >= nodeObstacleCount && wireOwner[idx - nodeObstacleCount] === own
  /** Every obstacle label i must respect at its own size: the node zones
   * and every wire but its OWN — it sits on that one by construction
   * (connLabelPlacement: on the wire, always), and growing along it is
   * not a collision. */
  const obstacleCache = new Map<number, ObstacleSource>()
  const baseFor = (i: number): ObstacleSource => {
    let b = obstacleCache.get(i)
    if (!b) {
      const own = labels[i].connId
      b = exceptSource(grid, (idx) => ownWire(idx, own))
      obstacleCache.set(i, b)
    }
    return b
  }
  /** …and the wires alone (every one but label i's own). */
  const otherWiresFor = (i: number): ObstacleSource => {
    const own = labels[i].connId
    return exceptSource(grid, (idx) => idx < nodeObstacleCount || ownWire(idx, own))
  }
  const boxOf = (s: LabelPlacement) => ({ x: s.cx - s.w / 2, y: s.cz - s.h / 2, w: s.w, h: s.h })
  let boxes = labels.map(boxOf)
  let anchors = labels.map((s) => s.anchor)
  const maxGrow = input.sky ? SKY_LABEL_MAX_GROW : CONN_LABEL_MAX_GROW
  const free: number[] = []
  for (let i = 0; i < boxes.length; i++) {
    free.push(freeScale(boxes[i], baseFor(i), maxGrow, anchors[i]))
    yield
  }
  // A label boxed in where the placement left it SLIDES along its own
  // wire to the stretch with room for the scale the default framing asks
  // of it (labelLegibility.roomiestSpot), most constrained first.
  const { pose: framing, capPx } = input.framing()
  const kWant = legibleScale(capPx, maxGrow)
  const moved = new Set<number>()
  /** Move label i to the roomiest spot along its wire, every other label
   * reserving `reserve[j]` of growth, when that buys real growth over
   * the `have` it has now. True when it moved. */
  type LabelSpot = {
    box: Box
    anchor: { x: number; y: number }
    at: { x: number; y: number; lift: number; t: number; offset: number }
  }
  /** Every obstacle label i's growth must respect: the cards, drums and
   * wires, and every OTHER label at the size it reserves (`reserve[j]`,
   * capped at kWant — never steal its room). */
  const labelsFor = (i: number, reserve: readonly number[]): Box[] => {
    const others: Box[] = []
    boxes.forEach((b, j) => {
      if (j !== i) others.push(scaleAbout(b, Math.max(1, Math.min(reserve[j], kWant)), anchors[j]))
    })
    return others
  }
  const othersFor = (i: number, reserve: readonly number[], base: ObstacleSource = baseFor(i)) =>
    unionSource(base, labelsFor(i, reserve))
  /** Label i's candidate spots in preference order: where it sits, then
   * the spots ON its wire nearest its preferred arc position
   * (connLabelPlacement.onWireSpots — the only candidates any stage
   * draws from). A label boxed in on its wire is shrunk
   * by the screen pass below instead. */
  const spotsFor = (i: number): LabelSpot[] => {
    const s = labels[i]
    const spots: LabelSpot[] = []
    const pushSpot = (at: ReturnType<typeof s.placeAt>) => {
      spots.push({
        box: { x: at.x - s.w / 2, y: at.y - s.h / 2, w: s.w, h: s.h },
        anchor: wireAnchor(at, s.w, s.h, s.sample(at.t).pt),
        at,
      })
    }
    pushSpot({ x: s.cx, y: s.cz, lift: s.lift, t: s.t, offset: s.offset })
    for (const w of onWireSpots(s.sample, s.tPref, s.h, s.side)) pushSpot(s.placeAt(w.t, w.offset))
    return spots
  }
  /** Put label i at `spot` (k = 1 until applyConnLabelScale), with
   * `room` as its free scale there. State only: the commit below puts
   * every plate where its state says. */
  const moveTo = (i: number, spot: LabelSpot, room: number) => {
    const s = labels[i]
    const { at, anchor } = spot
    const dx = at.x - s.cx
    const dz = at.y - s.cz
    s.cx = at.x
    s.cz = at.y
    s.anchor = anchor
    s.t = at.t
    s.offset = at.offset
    s.lift = at.lift
    s.k = 1
    input.offsets.set(s.connId, { t: at.t, offset: at.offset })
    const lb = input.labelBoxes[s.boxIndex]
    if (lb) {
      lb.x += dx
      lb.y += dz
    }
    boxes = labels.map(boxOf)
    anchors = labels.map((o) => o.anchor)
    free[i] = room
    moved.add(i)
  }
  const relocate = (i: number, reserve: readonly number[], have = reserve[i]): boolean => {
    const spots = spotsFor(i)
    const best = roomiestSpot(spots, othersFor(i, reserve), maxGrow, kWant)
    // a move must buy real growth over what the label has now (its own
    // free room on the first pass, what the settle left it on the second)
    if (!best || best.index === 0 || best.k <= have + 0.05) return false
    moveTo(i, spots[best.index], best.k)
    return true
  }
  const byRoom = (ks: readonly number[]) =>
    ks.map((k, i) => ({ k, i })).filter((e) => e.k < kWant - 1e-9).sort((a, b) => a.k - b.k)
  for (const { i } of byRoom(free)) {
    relocate(i, free)
    yield
  }
  // the room with every label where it now sits, then the pairs settled
  const settle = function* (): Generator<void, number[], void> {
    for (let i = 0; i < boxes.length; i++) {
      free[i] = freeScale(boxes[i], baseFor(i), maxGrow, anchors[i])
      yield
    }
    return settleScales(boxes, free, anchors)
  }
  let settled = yield* settle()
  // a second pass for the labels the pairwise settle shrank: they look
  // again with every neighbour reserving what it actually got
  // ('writes' was settled from x2 to x1.4 against 'notifies' stuck at x1.1)
  // …repeated while anything moves (a move frees the room it left:
  // 'notifies' had none until 'writes' left its spot), bounded
  // A label still boxed in may claim room a neighbour only RESERVED for
  // its growth (never its plate): the neighbour, shrunk by the settle,
  // looks again on the next pass. Without it the result hung on the
  // order connections arrive in — 'notifies' read 5.6 px on one run and
  // 10.5 on another with the same board (loop4 final, DPR 1 vs 2).
  const unreserved = labels.map(() => 1)
  for (let pass = 0; pass < 3; pass++) {
    let again = false
    for (const { i } of byRoom(settled)) {
      again = relocate(i, settled) || relocate(i, unreserved, settled[i]) || again
      yield
    }
    if (!again) break
    settled = yield* settle()
  }
  // Resolve any overlap left by the board-plane estimate in screen space.
  // Project the plates at their actual scale against
  // each card's slab + plinth, each drum's body and the other plates;
  // one that touches first tries a smaller scale where it sits, then the
  // free stretch of its own wire nearest its preferred arc position that
  // is clear on screen and still reads (LABEL_SCREEN_MIN_CAP_PX at its
  // own depth). Otherwise keep it on its wire at that floor.
  const vp = input.viewport()
  if (vp.width > 1 && vp.height > 1) {
    const cam = new THREE.PerspectiveCamera(framing.fov, vp.width / vp.height, 10, 200_000)
    applyPose(cam, framing)
    cam.updateMatrixWorld()
    ink.layer.updateWorldMatrix(true, false)
    const layerM = ink.layer.matrixWorld
    const v = new THREE.Vector3()
    const screen = (x: number, y: number, z: number, local: boolean) => {
      v.set(x, y, z)
      if (local) v.applyMatrix4(layerM)
      v.project(cam)
      return { x: ((v.x + 1) / 2) * vp.width, y: ((1 - v.y) / 2) * vp.height }
    }
    // Floor tags count as obstacles, but do not occlude other shapes.
    const allSolids = input.nodeSolids()
    const solidPts = allSolids.filter((n) => n.kind !== 'tag')
    const tagPts = allSolids.filter((n) => n.kind === 'tag')
    // ...and every head, fixed at its target wall (fifth arrow
    // iteration: a head stood through 'reads' / 'queries' / 'consumes',
    // connLabelPlacement.resolveScreenLabels has the measurement) — it
    // hides nothing a plate needs (no blocker), it must not be covered
    const headHulls = inkHeadHulls(ink.layer, ink.arrows, cam, vp.height, (p) => screen(p.x, p.y, p.z, true))
    const solids = [
      ...[...solidPts, ...tagPts].map((n) => convexHull(n.pts.map((p) => screen(p.x, p.y, p.z, false)))),
      ...headHulls,
    ]
    /** Does a node stand between the camera and this world point? (a
     * plate drawn over a node's wall still reads; one behind it does
     * not.) Cards: their slab + plinth box; drums: their cylinder. */
    const ray = new THREE.Ray()
    const hit = new THREE.Vector3()
    // a card's solid is its slab box (points 0-7) and its plinth rim box
    // (8-15) — not their hull, which would wrap the 7-px rim the whole
    // slab height and call a plate in front of the wall hidden
    // (index = its solid's, so only the solids a plate meets on screen
    // are ray-tested — the fallback below runs this for every spot)
    const blockers = [
      ...solidPts.map((n) => {
        const groups = n.kind === 'card' ? [n.pts.slice(0, 8), n.pts.slice(8)] : [n.pts]
        return groups
          .filter((g) => g.length > 0)
          .map((g) => {
            const b = new THREE.Box3().setFromPoints(g.map((p) => new THREE.Vector3(p.x, p.y, p.z)))
            return { kind: n.kind, box: b, cx: (b.min.x + b.max.x) / 2, cz: (b.min.z + b.max.z) / 2, r: (b.max.x - b.min.x) / 2 }
          })
      }),
      ...tagPts.map(() => []),
      ...headHulls.map(() => []),
    ]
    const rayHit = new THREE.Vector3()
    const occluded = (p: THREE.Vector3, near: readonly number[]): boolean => {
      const o = cam.position
      const len = p.distanceTo(o)
      const dx = (p.x - o.x) / len
      const dy = (p.y - o.y) / len
      const dz = (p.z - o.z) / len
      for (const b of near.flatMap((i) => blockers[i])) {
        if (b.kind === 'card') {
          ray.set(o, hit.set(dx, dy, dz))
          const at = ray.intersectBox(b.box, rayHit)
          if (at && at.distanceTo(o) < len - 0.5) return true
          continue
        }
        // the drum's lid disk, then its wall
        const sLid = (b.box.max.y - o.y) / dy
        if (sLid > 0 && sLid < len - 0.5 && Math.hypot(o.x + dx * sLid - b.cx, o.z + dz * sLid - b.cz) <= b.r) return true
        const ox = o.x - b.cx
        const oz = o.z - b.cz
        const qa = dx * dx + dz * dz
        const qb = 2 * (ox * dx + oz * dz)
        const qc = ox * ox + oz * oz - b.r * b.r
        const disc = qb * qb - 4 * qa * qc
        if (qa < 1e-12 || disc < 0) continue
        for (const s of [(-qb - Math.sqrt(disc)) / (2 * qa), (-qb + Math.sqrt(disc)) / (2 * qa)]) {
          const y = o.y + dy * s
          if (s > 0 && s < len - 0.5 && y >= b.box.min.y && y <= b.box.max.y) return true
        }
      }
      return false
    }
    /** How many of the plate's 3 x 3 sample points a node hides — only
     * a node its screen quad `q` meets can. */
    const sampleP = new THREE.Vector3()
    const plateHidden = (box: Box, k: number, anchor: { x: number; y: number } | undefined, lift: number, q: { x: number; y: number }[]): number => {
      const near: number[] = []
      const qb = bbox(q)
      solids.forEach((h, i) => {
        if (!apart(qb, solidBoxes[i], 0) && convexOverlap(q, h, 0)) near.push(i)
      })
      if (near.length === 0) return 0
      const g = scaleAbout(box, k, anchor)
      const y = lift + 0.4
      let n = 0
      for (const fx of [0, 0.5, 1]) {
        for (const fz of [0, 0.5, 1]) {
          if (occluded(sampleP.set(g.x + g.w * fx, y, g.y + g.h * fz).applyMatrix4(layerM), near)) n++
        }
      }
      return n
    }
    /** The scale at which a label at this spot reads LABEL_SCREEN_MIN_CAP_PX
     * through the framing camera AT ITS OWN DEPTH. The view-centre
     * estimate (capFit) undersold the far labels: 'consumes' / 'notifies'
     * held to it measured 7.2 / 7.7 px at the top of the board
     * (textLegibility, this pass's first on-wire probe, DPR 1). */
    const CAP = CONN_LABEL_SIZE_LIT * INTER_CAP_EM
    const floorAt = (spot: LabelSpot): number => {
      const y = spot.at.lift + 0.55
      const a = screen(spot.at.x, y, spot.at.y, true)
      const b = screen(spot.at.x, y, spot.at.y - CAP, true)
      const px = Math.hypot(b.x - a.x, b.y - a.y)
      return Math.max(1, LABEL_SCREEN_MIN_CAP_PX / Math.max(1e-6, px))
    }
    const quad = (box: Box, k: number, anchor: { x: number; y: number } | undefined, lift: number) => {
      const g = scaleAbout(box, k, anchor)
      const y = lift + 0.4
      return convexHull([
        screen(g.x, y, g.y, true),
        screen(g.x + g.w, y, g.y, true),
        screen(g.x + g.w, y, g.y + g.h, true),
        screen(g.x, y, g.y + g.h, true),
      ])
    }
    // …and of every OTHER label plate as it stands on screen: the board
    // settle keeps plates from overlapping, not from touching ('queries'
    // and 'searches' printed edge to edge in tp2-labels probes)
    let mates: { x: number; y: number }[][] = []
    /** Screen bounding boxes: two hulls whose boxes are `margin` apart
     * along x or y are at least that far apart, so the exact
     * separating-axis test is skipped for them (the on-wire search runs
     * it for ~75 spots x every node; the label pass measured 24-26 ms a
     * build without this, tp3 probe, DPR 1). */
    type Hull = { x: number; y: number }[]
    const bbox = (h: Hull) => {
      let x0 = Infinity
      let y0 = Infinity
      let x1 = -Infinity
      let y1 = -Infinity
      for (const p of h) {
        x0 = Math.min(x0, p.x)
        y0 = Math.min(y0, p.y)
        x1 = Math.max(x1, p.x)
        y1 = Math.max(y1, p.y)
      }
      return { x0, y0, x1, y1 }
    }
    const solidBoxes = solids.map(bbox)
    let mateBoxes: ReturnType<typeof bbox>[] = []
    const apart = (a: ReturnType<typeof bbox>, b: ReturnType<typeof bbox>, margin: number) =>
      a.x0 - b.x1 >= margin || b.x0 - a.x1 >= margin || a.y0 - b.y1 >= margin || b.y0 - a.y1 >= margin
    const clear = (q: Hull) => {
      const qb = bbox(q)
      return (
        solids.every((h, j) => apart(qb, solidBoxes[j], LABEL_SCREEN_GAP_PX) || !convexOverlap(q, h, LABEL_SCREEN_GAP_PX)) &&
        mates.every((m, j) => apart(qb, mateBoxes[j], LABEL_SCREEN_GAP_PX) || !convexOverlap(q, m, LABEL_SCREEN_GAP_PX))
      )
    }
    // the scale a label wears at the default framing (applyConnLabelScale)
    const wear = (room: number) => Math.max(1, Math.min(room, kWant))
    /** The largest scale <= `room` (and kWant) at which a plate at this
     * spot is clear of every node on screen, on the growth grid, never
     * under the readable floor `kMin` (the floor wins over the board
     * room: a label that does not read labels nothing); 0 when not even
     * the floor is clear. */
    const clearK = (box: Box, anchor: { x: number; y: number } | undefined, lift: number, room: number, kMin: number): number => {
      // clear(k) only ever turns false as k grows (nested plates): a
      // bisection over the grid top - n x 0.05
      const top = Math.max(wear(room), kMin)
      const at = (n: number) => top - n * 0.05
      let lo = 0 // largest k first
      let hi = Math.floor((top - kMin) / 0.05 + 1e-9)
      if (!clear(quad(box, at(hi), anchor, lift))) return 0
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (clear(quad(box, at(mid), anchor, lift))) hi = mid
        else lo = mid + 1
      }
      return at(lo)
    }
    /** How deep plate `q` reaches into `hulls` on screen (0 = clear by
     * the gap). */
    const depth = (q: Hull, hulls: readonly Hull[], boxes: readonly ReturnType<typeof bbox>[]) => {
      const qb = bbox(q)
      // The same maximum, without the exact test for every hull: two
      // convex shapes that overlap penetrate (minus convexGap: the
      // smallest push that separates them, in any direction) by at most
      // the push that separates them along x or along y — and along x
      // that push is their screen boxes' (the projection on x IS the
      // box): min(q.x1 - b.x0, b.x1 - q.x0). Two that do not overlap
      // are >= 0 apart on some edge axis. So a hull adds at most
      // GAP + max(0, min(px, py)) (screenClearance.test.ts holds the
      // bound on 12 720 pairs). Largest bound first; stop once no bound
      // can raise the depth found. (This pass was 597 of 1008 ms of the
      // label pass on 0ob3fum, nearly all in convexGap, connect-freeze
      // profile 2026-10-11.)
      const cand: { u: number; j: number }[] = []
      for (let j = 0; j < hulls.length; j++) {
        const b = boxes[j]
        if (apart(qb, b, LABEL_SCREEN_GAP_PX)) continue
        const px = Math.min(qb.x1 - b.x0, b.x1 - qb.x0)
        const py = Math.min(qb.y1 - b.y0, b.y1 - qb.y0)
        cand.push({ u: LABEL_SCREEN_GAP_PX + Math.max(0, Math.min(px, py)), j })
      }
      cand.sort((a, b) => b.u - a.u)
      let d = 0
      for (const { u, j } of cand) {
        if (u + 1e-9 <= d) break
        d = Math.max(d, LABEL_SCREEN_GAP_PX - convexGap(q, hulls[j]))
      }
      return d
    }
    for (let i = 0; i < labels.length; i++) {
      yield
      const s = labels[i]
      mates = labels.flatMap((o, j) =>
        j === i ? [] : [quad(boxes[j], wear(settled[j]), anchors[j], o.lift)],
      )
      mateBoxes = mates.map(bbox)
      const here: LabelSpot = { box: boxes[i], anchor: anchors[i], at: { x: s.cx, y: s.cz, lift: s.lift, t: s.t, offset: s.offset } }
      if (wear(settled[i]) >= floorAt(here) - 1e-9 && clear(quad(boxes[i], wear(settled[i]), anchors[i], here.at.lift))) continue
      // the board-plane node zones are what failed here: the nodes are
      // tested on screen instead, the other wires and the other labels
      // (at what they reserve) still bound the growth on the board
      const otherWires = otherWiresFor(i)
      const labelObstacles = labelsFor(i, settled)
      const others = unionSource(otherWires, labelObstacles)
      /** The largest scale `spot` is clear and readable at, else null. */
      const tryAt = (spot: LabelSpot, current: boolean): { spot: LabelSpot; k: number } | null => {
        // another label, or another wire (the plate would hide it)
        if (!current && (overlapsAny(spot.box, labelObstacles) || overlapsAny(spot.box, otherWires))) return null
        // the scaled plates are nested (the anchor is on the box): not
        // clear at the readable floor = not clear at any larger scale
        const kMin = floorAt(spot)
        if (!clear(quad(spot.box, kMin, spot.anchor, spot.at.lift))) return null
        const k = clearK(spot.box, spot.anchor, spot.at.lift, freeScale(spot.box, others, maxGrow, spot.anchor), kMin)
        return k > 0 ? { spot, k } : null
      }
      // where it sits (smaller, if that clears it); else the free stretch
      // of its OWN wire nearest its preferred arc position (spotsFor is
      // in that order). The old fallback ranked spots by distance and
      // added rings up to 200 px round the wire point — 'notifies' was
      // left 183 world px off its wire (connLabelWireInfo, tp2 board).
      const spots = spotsFor(i)
      let pick = tryAt(spots[0], true)
      if (!pick) {
        for (const sp of spots.slice(1)) {
          yield
          if ((pick = tryAt(sp, false))) break
        }
      }
      if (!pick) {
        // no stretch of its wire is clear for the WHOLE label at the
        // readable floor: the spot where the longest ABBREVIATION is
        // (labelAbbreviations, nearest its preferred arc position on a
        // tie). What it shows at each framing is decided when the camera
        // settles (resolveConnLabelVisibility) — this only picks where.
        const ladder = labelAbbreviations(s.fullText).slice(1).map(text => connLabelPlate(text))
        let best: { spot: LabelSpot; k: number; n: number } | null = null
        for (const sp of spots) {
          yield
          if (sp !== spots[0] && overlapsAny(sp.box, labelObstacles)) continue
          const k = floorAt(sp)
          for (let n = 0; n < ladder.length && (!best || n < best.n); n++) {
            const { w, h } = ladder[n]
            const sub = { x: sp.box.x + (sp.box.w - w) / 2, y: sp.box.y + (sp.box.h - h) / 2, w, h }
            if (clear(quad(sub, k, sp.anchor, sp.at.lift))) {
              best = { spot: sp, k, n }
              break
            }
          }
          if (best?.n === 0) break
        }
        if (best) pick = { spot: best.spot, k: best.k }
      }
      if (!pick) {
        // no stretch of its wire is clear on screen even for its shortest
        // abbreviation at the readable floor: it is HIDDEN at this
        // framing (resolveConnLabelVisibility) and keeps the spot it
        // comes back on when a closer framing gives it room — on the
        // wire, at the floor, where it is seen whole (no node in front of
        // it), touching no other plate, and reaching least into the
        // nodes — the earliest (nearest its preferred arc position) on a
        // tie.
        // A wire whose whole run lies in the zone a tall drum hides has
        // no such spot at cable height ('searches': 3 of 9 plate points
        // behind the Log store drum at best, tp3 probe): the plate may
        // then float higher over its own wire, as far as the on-wire
        // tolerance allows (centre within half its height + the slack of
        // the cable, in 3D), lowest first.
        const lt = (a: [number, number, number], b: [number, number, number]) =>
          a[0] < b[0] || (a[0] === b[0] && (a[1] < b[1] - 1e-6 || (Math.abs(a[1] - b[1]) <= 1e-6 && a[2] < b[2] - 1e-6)))
        // the drawn centreline (connLines — what the harness measures)
        const line = ink.lines.get(s.connId) ?? []
        const toLine = (x: number, y: number, z: number) => {
          let d = Infinity
          for (let j = 1; j < line.length; j++) {
            const a = line[j - 1]
            const b = line[j]
            const ab = [b.x - a.x, b.y - a.y, b.z - a.z]
            const l2 = ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2
            const f = l2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * ab[0] + (y - a.y) * ab[1] + (z - a.z) * ab[2]) / l2)) : 0
            d = Math.min(d, Math.hypot(x - a.x - ab[0] * f, y - a.y - ab[1] * f, z - a.z - ab[2] * f))
          }
          return d
        }
        let best: { spot: LabelSpot; k: number; score: [number, number, number] } | null = null
        for (const sp0 of spots) {
          yield
          if (sp0 !== spots[0] && overlapsAny(sp0.box, labelObstacles)) continue
          const k = floorAt(sp0)
          const g = scaleAbout(sp0.box, k, sp0.anchor)
          const within = (lift: number) =>
            toLine(g.x + g.w / 2, lift + 0.4, g.y + g.h / 2) <= onWireMaxDistance(s.h, k) - 1.5
          for (const d of [0, 4, 8, 12, 16]) {
            const lift = sp0.at.lift + d
            if (d > 0 && !within(lift)) break // farther still only rises higher
            const q = quad(sp0.box, k, sp0.anchor, lift)
            const dm = depth(q, mates, mateBoxes)
            const ds = depth(q, solids, solidBoxes)
            // a spot seen whole already won: only a better [mates, nodes]
            // pair can beat it, and hiding can only make this one worse
            if (best && best.score[0] === 0 && !lt([0, dm, ds], best.score)) continue
            const score: [number, number, number] = [plateHidden(sp0.box, k, sp0.anchor, lift, q), dm, ds]
            const sp = d === 0 ? sp0 : { ...sp0, at: { ...sp0.at, lift } }
            if (!best || lt(score, best.score)) best = { spot: sp, k, score }
            if (score[0] === 0) break // seen whole: no higher float
          }
        }
        pick = { spot: best!.spot, k: best!.k }
      }
      if (pick.spot !== spots[0]) moveTo(i, pick.spot, pick.k)
      // the room it may grow into is now what is clear on screen
      settled[i] = pick.k
      free[i] = pick.k
    }
  }
  // where the settle pass may draw each label: here, then the
  // spots on its own wire whose plate would not cover another wire
  const spotLists: LabelPosition[][] = []
  for (let i = 0; i < labels.length; i++) {
    const otherWires = otherWiresFor(i)
    const s = labels[i]
    const candidates = spotsFor(i)
    if (input.hasCable(s.connId)) {
      // Try a small flag next to the signal when a plate on top would
      // cover the arrow. Keep it tethered and near the wire.
      const crowded = labels.length <= 64
      const trials = crowded ? [s.tPref, .4, .6, .25, .73, .16, .84] : [s.tPref, .4, .6, .25, .73]
      for (const t of trials) {
        const { pt, tan } = s.sample(t)
        const origin = s.placeAt(t, 0)
        const edge = Math.min(s.w * .5, 44)
        for (const [dx, dy] of [[0, 18], [0, -18], [-edge, 16], [edge, -16], [-edge, -16], [edge, 16],
          [-edge, 32], [edge, -32], [-edge, -32], [edge, 32], [-edge * .7, 17], [edge * .7, -17],
          ...(crowded ? [[0, -32], [0, 32], [0, -40], [0, 40]] : [])]) {
          const x = pt.x + dx, y = pt.y + dy
          const at = { ...origin, x, y, offset: Math.max(-40, Math.min(40, dy * tan.x - dx * tan.y)) }
          candidates.push({
            at, box: { x: x - s.w / 2, y: y - s.h / 2, w: s.w, h: s.h },
            anchor: { x, y },
          })
        }
      }
    }
    const positions = candidates
      .filter((sp, j) => j === 0 || !overlapsAny(sp.box, otherWires))
      .map((sp) => ({ x: sp.at.x, z: sp.at.y, lift: sp.at.lift, t: sp.at.t, offset: sp.at.offset, anchor: sp.anchor }))
    // Short cables between tall buildings can be completely occluded in
    // projection. Try a tethered flag above the cable only after the nearby
    // positions fail. Bound the extra projections on large diagrams.
    if (input.sky && input.hasCable(s.connId) && labels.length <= 64) {
      const origin = s.placeAt(s.tPref, 0)
      const flag = (dx: number, dz: number, rise: number) => {
        const x = origin.x + dx, z = origin.y + dz
        positions.push({ x, z, t: origin.t, offset: origin.offset, lift: origin.lift + rise, anchor: { x, y: z } })
      }
      // Prefer the gaps between buildings before rising over their roofs.
      for (const radius of [48, 72, 96, 120]) {
        for (let a = 0; a < 16; a++) {
          const angle = a * Math.PI / 8
          flag(Math.cos(angle) * radius, Math.sin(angle) * radius, 12)
        }
        for (const dz of [0, -32, 32]) flag(0, dz, radius)
      }
      for (const dx of [-108, 108]) {
        for (const dz of [48, 72, 96, 120]) flag(dx, dz, 12)
      }
      for (const rise of [144, 168]) {
        for (const dx of [0, -56, 56]) flag(dx, -64, rise)
      }
    }
    spotLists.push(positions)
    yield
  }
  return { kWant, settled, moved, boxes, spotLists }
}
