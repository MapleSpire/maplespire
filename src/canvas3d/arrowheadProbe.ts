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
import { inkCapGrowth, INK_CORE_MAX_CSS, INK_CORE_MIN_CSS, INK_CORE_W, INK_DASH_MIN_CSS, screenDir, stripCasingWidthPx, stripCoreWidthPx, stripFacing } from './inkLine'
import type { Scene3dArrowhead } from './scene3dProbe'
import { convexHull } from './screenClearance'
import { inkHeadAt, type InkView } from './inkProjection'

interface ArrowOcclusion {
  nodes: Iterable<THREE.Object3D>
  plates: THREE.Mesh[]
  padRadii: ReadonlyMap<string, number>
  solids: readonly { pts: readonly { x: number; y: number; z: number }[] }[]
  wppTarget: number
}

/** arrowheadInfo probe (quality pass "arrows"): every connection's flat
 * arrowhead and its line, measured through the live camera — the head's
 * projected size at the scale the shader gives it, the client-px points
 * the harness reads the screenshot at (inside the head, round it, and
 * along the line with a point 8 css px off either side), and what of it
 * the camera sees (a ray to each point meets no node and no label plate
 * first). */
export function arrowheadProbe(
  { layer, arrows, lines, cam, canvas }: InkView,
  { nodes, plates, solids, padRadii, wppTarget }: ArrowOcclusion,
): Scene3dArrowhead[] {
  cam.updateMatrixWorld()
  const rect = canvas.getBoundingClientRect()
  const layerM = layer.matrixWorld
  const toWorld = (p: { x: number; y: number; z: number }) => new THREE.Vector3(p.x, p.y, p.z).applyMatrix4(layerM)
  const ndc = new THREE.Vector3()
  const project = (w: THREE.Vector3) => {
    ndc.copy(w).project(cam)
    return {
      x: rect.left + ((ndc.x + 1) / 2) * rect.width,
      y: rect.top + ((1 - ndc.y) / 2) * rect.height,
      front: ndc.z > -1 && ndc.z < 1,
    }
  }
  const inCanvas = (p: { x: number; y: number; front: boolean }) =>
    p.front && p.x >= rect.left && p.x <= rect.right && p.y >= rect.top && p.y <= rect.bottom
  const r1 = (p: { x: number; y: number }) => ({ x: +p.x.toFixed(1), y: +p.y.toFixed(1) })
  // occluders: the node solids and the label plates (the ink meshes are
  // zero-width anchors to a raycaster; the pick strips are not drawn)
  const raycaster = new THREE.Raycaster()
  const camPos = cam.getWorldPosition(new THREE.Vector3())
  // a node's SOLID parts (depth-written: slab, plinth, drum, pad) and every
  // label plate — not the soft contact-shadow decals a node lays on the
  // board round it (transparent, no depth write)
  const targets = [...nodes, ...plates]
  const plateSet = new Set<THREE.Object3D>(plates)
  const blocks = (o: THREE.Object3D): boolean => {
    for (let n: THREE.Object3D | null = o; n; n = n.parent) if (!n.visible) return false
    if (plateSet.has(o)) return true
    const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined
    return !!m && !Array.isArray(m) && m.depthWrite
  }
  const seen = (w: THREE.Vector3): boolean => {
    const toP = w.clone().sub(camPos)
    const d = toP.length()
    raycaster.set(camPos, toP.normalize())
    raycaster.far = d - 0.6
    return !raycaster.intersectObjects(targets, true).some((hit) => blocks(hit.object))
  }
  /** Is the surface at client point `p` the board: outside every node
   * solid's silhouette on screen (nodeSolids: card slab + plinth rim, drum,
   * drum tag — the label passes' own solids) and with no label plate on
   * the ray through it? (A raycast against the card units let points on
   * the walnut plinth through: sl-r1-arrows az0, 'Query API -> Log
   * store'.) */
  const solidHulls = solids.map((n) => convexHull(n.pts.map((q) => project(new THREE.Vector3(q.x, q.y, q.z)))))
  const inHull = (p: { x: number; y: number }, h: readonly { x: number; y: number }[]): boolean => {
    if (h.length < 3) return false
    let sign = 0
    for (let i = 0; i < h.length; i++) {
      const a0 = h[i]
      const b0 = h[(i + 1) % h.length]
      const cr = (b0.x - a0.x) * (p.y - a0.y) - (b0.y - a0.y) * (p.x - a0.x)
      if (Math.abs(cr) < 1e-9) continue
      if (sign === 0) sign = Math.sign(cr)
      else if (Math.sign(cr) !== sign) return false
    }
    return true
  }
  const ndcRay = new THREE.Vector2()
  const onBoard = (p: { x: number; y: number }): boolean => {
    if (solidHulls.some((h) => inHull(p, h))) return false
    ndcRay.set(((p.x - rect.left) / rect.width) * 2 - 1, -((p.y - rect.top) / rect.height) * 2 + 1)
    raycaster.setFromCamera(ndcRay, cam)
    raycaster.far = Infinity
    return !raycaster.intersectObjects(plates, false).length
  }
  const vpH = rect.height
  // every line's centreline on screen: a sample is graded against the
  // board only away from ANOTHER line (a crossing, two runs side by side:
  // there the "surface round it" is the other line's ink)
  const screenLines = arrows.map((a) => ({
    id: a.connId,
    pts: (lines.get(a.connId) ?? []).map((p) => project(toWorld(p))),
  }))
  const otherInkNear = (p: { x: number; y: number }, self: string, px: number): boolean =>
    screenLines.some(({ id, pts }) => {
      if (id === self) return false
      for (let i = 1; i < pts.length; i++) {
        const a0 = pts[i - 1]
        const b0 = pts[i]
        const dx = b0.x - a0.x
        const dy = b0.y - a0.y
        const l2 = dx * dx + dy * dy
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a0.x) * dx + (p.y - a0.y) * dy) / l2)) : 0
        if (Math.hypot(a0.x + dx * t - p.x, a0.y + dy * t - p.y) <= px) return true
      }
      return false
    })
  const out: Scene3dArrowhead[] = []
  for (const a of arrows) {
    const at = inkHeadAt(layer, a, cam, vpH)
    const [tipL, wingA, wingB] = at.tri
    const baseL = { x: (wingA.x + wingB.x) / 2, y: a.head.y, z: (wingA.z + wingB.z) / 2 }
    const tipW = toWorld(tipL)
    const baseW = toWorld(baseL)
    const pt = project(tipW)
    const pb = project(baseW)
    const pa = project(toWorld(wingA))
    const pc = project(toWorld(wingB))
    const span = Math.max(Math.hypot(pt.x - pa.x, pt.y - pa.y), Math.hypot(pt.x - pc.x, pt.y - pc.y), Math.hypot(pa.x - pc.x, pa.y - pc.y))
    // inside the head: barycentric points away from its edges, most of
    // them in its back half (the point meets its target's wall)
    const bary = [
      [0.34, 0.33, 0.33],
      [0.5, 0.25, 0.25],
      [0.2, 0.4, 0.4],
      [0.15, 0.6, 0.25],
      [0.15, 0.25, 0.6],
      [0.25, 0.5, 0.25],
      [0.25, 0.25, 0.5],
      [0.1, 0.45, 0.45],
    ]
    const facePts = bary.map(([u, v, w]) => ({
      x: tipL.x * u + wingA.x * v + wingB.x * w,
      y: a.head.y,
      z: tipL.z * u + wingA.z * v + wingB.z * w,
    }))
    const faceSeen = facePts.map((p) => toWorld(p)).filter((w) => seen(w))
    const face = faceSeen.map(project).filter(inCanvas).map(r1)
    // round it: off each flank's middle and off the point, 8 css px past
    // the casing (never off the base: its own line runs there)
    const casingW = a.ink?.casing ? Math.max(a.ink.casing.width, a.ink.casing.minCss * at.wpp) : 0
    const gap = casingW + 8 * at.wpp
    const centroid = { x: (tipL.x + wingA.x + wingB.x) / 3, z: (tipL.z + wingA.z + wingB.z) / 3 }
    const outward = (p: { x: number; z: number }, q: { x: number; z: number }, f: number) => {
      const m = { x: p.x + (q.x - p.x) * f, z: p.z + (q.z - p.z) * f }
      let nx = -(q.z - p.z)
      let nz = q.x - p.x
      const l = Math.hypot(nx, nz) || 1
      nx /= l
      nz /= l
      if ((m.x - centroid.x) * nx + (m.z - centroid.z) * nz < 0) {
        nx = -nx
        nz = -nz
      }
      return { x: m.x + nx * gap, y: a.head.y, z: m.z + nz * gap }
    }
    const ringL = [0.45, 0.65, 0.85].flatMap((f) => [outward(tipL, wingA, f), outward(tipL, wingB, f)])
    // (the support a viewer sees there: the board, not a node behind it)
    const ring = ringL.map((p) => toWorld(p)).filter((w) => seen(w)).map(project).filter(inCanvas).filter(onBoard).map(r1)
    const hullPts = [pt, pa, pc].filter((p) => p.front)
    const hull = convexHull(hullPts)
    let area = 0
    for (let i = 0; i < hull.length; i++) {
      const p = hull[i]
      const q = hull[(i + 1) % hull.length]
      area += p.x * q.y - q.x * p.y
    }
    // the line: up to 24 samples (its ends aside), each with a point 8 css
    // px off either side, square to the line ON SCREEN
    const line = lines.get(a.connId) ?? []
    const linePts: Scene3dArrowhead['line']['pts'] = []
    let lineSamples = 0
    if (line.length >= 4) {
      const n = Math.min(24, line.length - 2)
      for (let k = 0; k < n; k++) {
        const i = 1 + Math.round((k * (line.length - 3)) / Math.max(1, n - 1))
        const w = toWorld(line[i])
        const c = project(w)
        if (!inCanvas(c)) continue
        lineSamples++
        if (!seen(w)) continue
        const p0 = project(toWorld(line[i - 1]))
        const p1 = project(toWorld(line[i + 1]))
        let tx = p1.x - p0.x
        let ty = p1.y - p0.y
        const tl = Math.hypot(tx, ty) || 1
        tx /= tl
        ty /= tl
        // the core's projected width there (the shader's floor + grazing)
        const view = cam.matrixWorldInverse
        const tipV = w.clone().applyMatrix4(view)
        const wpp = (2 * Math.max(-tipV.z, 1e-3)) / (cam.projectionMatrix.elements[5] * Math.max(1, vpH))
        const q0 = toWorld(line[i - 1])
        const q1 = toWorld(line[i + 1])
        const dx = q1.x - q0.x
        const dz = q1.z - q0.z
        const dl = Math.hypot(dx, dz) || 1
        // (the view matrix is rigid: transformDirection's renormalising
        // changes nothing)
        const nW = new THREE.Vector3(-dz / dl, 0, dx / dl).transformDirection(view)
        const tW = new THREE.Vector3(dx / dl, 0, dz / dl).transformDirection(view)
        // the highlight measures on screen (screenDir, the shader)
        const f = a.ink?.screen ? stripFacing(screenDir(tW, tipV), screenDir(nW, tipV)) : stripFacing(tW, nW)
        const widthPx = a.ink ? stripCoreWidthPx(a.ink.width, a.ink.minCss, wpp, f, a.ink.maxCss) : 0
        // what an UNSELECTED ink core would draw right there (the
        // hierarchy gate: selected >= 1.33x it at the same spot)
        const fPlain = stripFacing(tW, nW)
        const plainWidthPx = a.ink ? stripCoreWidthPx(INK_CORE_W, INK_CORE_MIN_CSS, wpp, fPlain, INK_CORE_MAX_CSS) : 0
        const cs = a.ink?.casing
        const rimPx = cs ? stripCasingWidthPx(cs.width, cs.minCss, cs.maxCss, wpp, f) : 0
        const off = (d: number) => ({ x: c.x - ty * d, y: c.y + tx * d })
        const l = off(8)
        const rr = off(-8)
        // the board at 4 and 8 css px either side (no node solid, no
        // plate — the rim and the halo lie inside 4), no other line near,
        // and clear of its own head (its sides there are the head's ink)
        const board =
          Math.hypot(c.x - pt.x, c.y - pt.y) > span + 8 &&
          [l, rr, off(4), off(-4)].every(onBoard) &&
          !otherInkNear(c, a.connId, 10) &&
          !otherInkNear(l, a.connId, 4) &&
          !otherInkNear(rr, a.connId, 4)
        linePts.push({
          c: r1(c),
          l: r1(l),
          r: r1(rr),
          board,
          widthPx: +widthPx.toFixed(2),
          plainWidthPx: +plainWidthPx.toFixed(2),
          rimPx: +rimPx.toFixed(2),
          capK: +inkCapGrowth(wpp).toFixed(4),
          f: +f.toFixed(3),
        })
      }
    }
    // plan distance from the tip to the target's 3D silhouette (< 0:
    // inside it): a lit drum's pad circle (as buildStandee lays it: a disc
    // round the rect's centre — read from the model here, never from the
    // head placement it checks), else the rect (a card's slab)
    const t = a.target
    const dxIn = Math.max(t.x - a.head.x, 0, a.head.x - (t.x + t.w))
    const dzIn = Math.max(t.y - a.head.z, 0, a.head.z - (t.y + t.h))
    const padRadius = a.ink !== null ? padRadii.get(a.toId) : undefined
    const discD = padRadius !== undefined ? Math.hypot(a.head.x - (t.x + t.w / 2), a.head.z - (t.y + t.h / 2)) - padRadius : null
    const outside = discD !== null ? Math.max(0, discD) : Math.hypot(dxIn, dzIn)
    const inside = discD !== null ? -discD : Math.min(a.head.x - t.x, t.x + t.w - a.head.x, a.head.z - t.y, t.y + t.h - a.head.z)
    // a dashed / dotted lit line: its centreline every 0.5 world px of arc
    // (the shader's aArc: the same polyline), 20 px clear of either end,
    // where the camera sees open board round it
    let dashInfo: Scene3dArrowhead['dash'] = null
    if (a.ink && a.dash && line.length >= 2) {
      const period = a.dash[0] + a.dash[1]
      const scale = Math.max(1, (INK_DASH_MIN_CSS * wppTarget) / period)
      const pts: { arc: number; x: number; y: number }[] = []
      let total = 0
      for (let i = 1; i < line.length; i++) total += Math.hypot(line[i].x - line[i - 1].x, line[i].z - line[i - 1].z)
      let arc0 = 0
      for (let i = 1; i < line.length; i++) {
        const p0 = line[i - 1]
        const p1 = line[i]
        const len = Math.hypot(p1.x - p0.x, p1.z - p0.z)
        for (let s = Math.ceil(arc0 / 0.5) * 0.5; s < arc0 + len; s += 0.5) {
          if (s < 20 || s > total - 20) continue
          const k = len > 0 ? (s - arc0) / len : 0
          const w = toWorld({ x: p0.x + (p1.x - p0.x) * k, y: p0.y + (p1.y - p0.y) * k, z: p0.z + (p1.z - p0.z) * k })
          const c = project(w)
          if (!inCanvas(c) || !seen(w) || !onBoard(c) || otherInkNear(c, a.connId, 8)) continue
          pts.push({ arc: +s.toFixed(2), x: +c.x.toFixed(2), y: +c.y.toFixed(2) })
        }
        arc0 += len
      }
      dashInfo = { on: a.dash[0], period, scale: +scale.toFixed(4), pts }
    }
    out.push({
      connId: a.connId,
      toId: a.toId,
      kind: a.kind,
      ink: a.ink !== null,
      drawn: true,
      tip: { x: tipW.x, y: tipW.y, z: tipW.z },
      base: { x: baseW.x, y: baseW.y, z: baseW.z },
      lengthPx: Math.hypot(pt.x - pb.x, pt.y - pb.y),
      widthPx: Math.hypot(pa.x - pc.x, pa.y - pc.y),
      thicknessPx: (() => {
        const l = Math.hypot(pt.x - pb.x, pt.y - pb.y) || 1
        return Math.abs((pa.x - pc.x) * (pt.y - pb.y) - (pa.y - pc.y) * (pt.x - pb.x)) / l
      })(),
      screenTri: { tip: r1(pt), base: r1(pb), a: r1(pa), b: r1(pc) },
      sizePx: span,
      scale: at.s,
      capK: +inkCapGrowth(at.wpp).toFixed(4),
      onScreen: inCanvas(pt) && inCanvas(pb),
      visibleFraction: faceSeen.length / facePts.length,
      tipClear: outside > 0 ? outside : -Math.max(0, inside),
      dash: dashInfo,
      highlighted: a.highlighted,
      alpha: a.alpha,
      css: a.ink ? a.ink.core : a.strokeCss,
      strokeCss: a.strokeCss,
      casing: a.ink?.casing ? { kind: a.ink.casing.kind, css: a.ink.casing.css, opacity: a.ink.casing.opacity } : null,
      hull: { areaPx: +Math.abs(area / 2).toFixed(1), pts: hull.map(r1) },
      face,
      ring,
      line: { samples: lineSamples, seen: linePts.length, pts: linePts },
      selected: a.ink?.select != null,
      selectHalo: a.ink?.select ? { ...a.ink.select } : null,
    })
  }
  return out
}
