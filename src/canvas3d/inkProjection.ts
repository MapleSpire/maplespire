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
import { headFit, headShear, inkHeadTriangle, screenDir, stripFacing, type InkHead, type InkStyle } from './inkLine'
import { convexHull } from './screenClearance'
import type { Rect } from './connectionPath'

export interface ConnectionArrow {
  connId: string
  toId: string
  kind: 'flat' | 'cable'
  head: InkHead
  direction?: THREE.BufferGeometry[]
  triangle?: { x: number; y: number; z: number }[]
  length: number
  halfW: number
  target: Rect
  /** The lit line's dash pattern (world px), null when solid. */
  dash: readonly [number, number] | null
  highlighted: boolean
  alpha: number
  strokeCss: string
  ink: InkStyle | null
}

type Point3 = { x: number; y: number; z: number }

export interface InkView {
  canvas: HTMLCanvasElement
  cam: THREE.PerspectiveCamera
  layer: THREE.Group
  arrows: readonly ConnectionArrow[]
  lines: ReadonlyMap<string, readonly Point3[]>
}

/** How `cam` draws lit head `a` (the shader's math, inkLine's CPU
 * mirror): world px per css px at its tip, its floor scale and grazing
 * stretch, and its triangle (layer-local). Unlit heads: scale 1. */
export function inkHeadAt(
  layer: THREE.Group,
  a: ConnectionArrow,
  cam: THREE.PerspectiveCamera,
  vpH: number,
): { wpp: number; s: number; along: number; across: number; tri: { x: number; y: number; z: number }[] } {
  layer.updateWorldMatrix(true, false)
  const layerM = layer.matrixWorld
  const view = cam.matrixWorldInverse
  const tipV = new THREE.Vector3(a.head.x, a.head.y, a.head.z).applyMatrix4(layerM).applyMatrix4(view)
  const wpp = (2 * Math.max(-tipV.z, 1e-3)) / (cam.projectionMatrix.elements[5] * Math.max(1, vpH))
  const cap = a.ink?.screen === true
  if (a.triangle) return { wpp, s: 1, along: 1, across: 1, tri: a.triangle }
  const proj = (x: number, z: number) => {
    const d = new THREE.Vector3(x, 0, z).transformDirection(layerM)
    const m = view.elements
    // the view matrix's linear part applied to d (unit), its xy part —
    // with the perspective term for the highlight (screenDir, the shader)
    const v = { x: m[0] * d.x + m[4] * d.y + m[8] * d.z, y: m[1] * d.x + m[5] * d.y + m[9] * d.z, z: m[2] * d.x + m[6] * d.y + m[10] * d.z }
    return cap ? screenDir(v, tipV) : { x: v.x, y: v.y }
  }
  const ax = Math.cos(a.head.angle)
  const az = Math.sin(a.head.angle)
  const ink = a.ink !== null
  const tV = proj(ax, az)
  const nV = proj(-az, ax)
  // the highlight's base, sheared square to its on-screen axis (headShear)
  const shear = cap ? headShear(tV, nV) : 0
  const nWv = { x: nV.x - shear * tV.x, y: nV.y - shear * tV.y }
  const fit = ink ? headFit(wpp, Math.hypot(tV.x, tV.y), stripFacing(tV, nV), a.ink?.headCap === true, Math.hypot(nWv.x, nWv.y)) : { s: 1, along: 1, across: 1 }
  const { s, along, across } = fit
  const tri = ink
    ? inkHeadTriangle(a.head, s, along, across, shear)
    : [
        { x: a.head.x, z: a.head.z },
        { x: a.head.x - ax * a.length - az * a.halfW, z: a.head.z - az * a.length + ax * a.halfW },
        { x: a.head.x - ax * a.length + az * a.halfW, z: a.head.z - az * a.length - ax * a.halfW },
      ]
  return { wpp, s, along, across, tri: tri.map((p) => ({ x: p.x, y: a.head.y, z: p.z })) }
}

/** Every lit head's triangle on screen as `cam` draws it — the label
 * passes keep every plate clear of them. */
export function inkHeadHulls(
  layer: THREE.Group,
  arrows: readonly ConnectionArrow[],
  cam: THREE.PerspectiveCamera,
  vpH: number,
  screen: (p: { x: number; y: number; z: number }) => { x: number; y: number },
): { x: number; y: number }[][] {
  cam.updateMatrixWorld()
  const out: { x: number; y: number }[][] = []
  for (const a of arrows) {
    if (!a.ink && a.kind !== 'cable') continue
    out.push(convexHull(inkHeadAt(layer, a, cam, vpH).tri.map(screen)))
  }
  return out
}

/** A lit ink line picks within this many css px of its projected centreline
 * (inkLineAt) — the design spec's "a click within 4 css px of a line's
 * centre selects it", with a pixel of rounding. */
const INK_PICK_PX = 5

/**
 * The lit ink line under client point (x, y), picked in SCREEN space: the
 * nearest line whose projected centreline passes within INK_PICK_PX, or
 * whose head (as the shader draws it) holds the point. The ink meshes'
 * own positions are zero-width anchors (the shader pushes them out), so a
 * raycast cannot see them; and a fixed-width world pick strip (the design
 * spec's 10 world px) missed 4-css-px-off clicks on 9 of 10 lines at the
 * default framing, where a css px is >1 world px and the line is seen
 * slanted (sl-r1-lines report.json, pick: 5 of 60 hits). `distance`: from
 * the camera to the line's point, for the caller to weigh against what the
 * raycast met first (a card in front still wins).
 */
export function inkLineAt(
  { arrows, layer, lines, cam, canvas }: InkView,
  clientX: number,
  clientY: number,
): { id: string; point: THREE.Vector3; distance: number } | null {
  if (arrows.length === 0 || !layer.visible) return null
  const rect = canvas.getBoundingClientRect()
  cam.updateMatrixWorld()
  layer.updateWorldMatrix(true, false)
  const layerM = layer.matrixWorld
  const camPos = cam.getWorldPosition(new THREE.Vector3())
  const v = new THREE.Vector3()
  const toScreen = (p: { x: number; y: number; z: number }) => {
    v.set(p.x, p.y, p.z).applyMatrix4(layerM).project(cam)
    return { x: rect.left + ((v.x + 1) / 2) * rect.width, y: rect.top + ((1 - v.y) / 2) * rect.height, front: v.z > -1 && v.z < 1 }
  }
  let best: { id: string; d: number; local: { x: number; y: number; z: number } } | null = null
  for (const a of arrows) {
    if (!a.ink && a.kind !== 'cable') continue
    const line = lines.get(a.connId) ?? []
    let prev: ReturnType<typeof toScreen> | null = null
    for (let i = 0; i < line.length; i++) {
      const s = toScreen(line[i])
      if (prev && prev.front && s.front) {
        const dx = s.x - prev.x
        const dy = s.y - prev.y
        const l2 = dx * dx + dy * dy
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((clientX - prev.x) * dx + (clientY - prev.y) * dy) / l2)) : 0
        const d = Math.hypot(prev.x + dx * t - clientX, prev.y + dy * t - clientY)
        if (d <= INK_PICK_PX && (!best || d < best.d)) {
          const p0 = line[i - 1]
          const p1 = line[i]
          best = { id: a.connId, d, local: { x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t, z: p0.z + (p1.z - p0.z) * t } }
        }
      }
      prev = s
    }
    // the head, as drawn
    const tri = inkHeadAt(layer, a, cam, rect.height).tri
    const [p, q, r] = tri.map(toScreen)
    const side = (a1: { x: number; y: number }, b1: { x: number; y: number }) => (b1.x - a1.x) * (clientY - a1.y) - (b1.y - a1.y) * (clientX - a1.x)
    const s1 = side(p, q)
    const s2 = side(q, r)
    const s3 = side(r, p)
    if (p.front && ((s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0)) && (!best || best.d > 0)) {
      best = { id: a.connId, d: 0, local: { x: (tri[0].x + tri[1].x + tri[2].x) / 3, y: a.head.y, z: (tri[0].z + tri[1].z + tri[2].z) / 3 } }
    }
  }
  if (!best) return null
  const point = new THREE.Vector3(best.local.x, best.local.y, best.local.z).applyMatrix4(layerM)
  return { id: best.id, point, distance: point.distanceTo(camPos) }
}
