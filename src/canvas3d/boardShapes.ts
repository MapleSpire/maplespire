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
import { offsetPerson, personGeometry, personOutlinePoints } from '../canvas/personShape'

/** A board's local outlines. Stepped corners and rings use the very same
 * snap as its extrusions. No render state or geometry cache lives here. */
export class BoardShapes {
  readonly pixelSnap: number | null

  constructor(pixelSnap: number | null = null) {
    this.pixelSnap = pixelSnap
  }

  /** Pixel-snap themes force sharp corners on the board dressing (platform
   * plates, tags, pills, tiles) — the 3D face of the 2D sharp-corner rule. */
  radius(r: number): number {
    return this.pixelSnap != null ? 0 : r
  }

  /** Pixel-staircase step size for a w×h plate (in pixel-grid units, scaled by
   * the plate's smaller dimension, capped so small tags keep a subtle notch). */
  pixelStep(w: number, h: number): number {
    const ps = this.pixelSnap
    if (ps == null) return 0
    const k = Math.max(1, Math.min(4, Math.round(Math.min(w, h) / (16 * ps))))
    const s = k * ps
    return Math.min(w, h) > 6 * s ? s : 0
  }

  /** Pixel-art stepped-corner outline (the 3D face of drawPixelArtRect): each
   * corner cut by a 2-step staircase of `s` instead of an arc. */
  private pixelShape(w: number, h: number, s: number): THREE.Shape {
    const y = (wy: number) => -wy
    const c = 2 * s
    const p = new THREE.Shape()
    p.moveTo(c, y(0))
    p.lineTo(w - c, y(0))
    p.lineTo(w - c, y(s))
    p.lineTo(w - s, y(s))
    p.lineTo(w - s, y(c))
    p.lineTo(w, y(c))
    p.lineTo(w, y(h - c))
    p.lineTo(w - s, y(h - c))
    p.lineTo(w - s, y(h - s))
    p.lineTo(w - c, y(h - s))
    p.lineTo(w - c, y(h))
    p.lineTo(c, y(h))
    p.lineTo(c, y(h - s))
    p.lineTo(s, y(h - s))
    p.lineTo(s, y(h - c))
    p.lineTo(0, y(h - c))
    p.lineTo(0, y(c))
    p.lineTo(s, y(c))
    p.lineTo(s, y(s))
    p.lineTo(c, y(s))
    p.closePath()
    return p
  }

  /** Board-dressing outline: pixel-snap themes swap the rounded corners for the
   * 2-step pixel staircase (2D drawPixelArtRect parity — the voxel top face);
   * everything else keeps the kit's rounded rect. */
  outline(w: number, h: number, r: number | { tl: number; tr: number; br: number; bl: number }): THREE.Shape {
    if (this.pixelSnap != null && typeof r === 'number') {
      const s = this.pixelStep(w, h)
      if (s > 0) return this.pixelShape(w, h, s)
      return this.roundedShape(w, h, 0)
    }
    return this.roundedShape(w, h, r)
  }

  /** Rounded-rect Shape in board coords (shape.y = −world.y): origin top-left,
   * spans x∈[0,w], world-y∈[0,h]. Per-corner radii for the status bar. */
  private roundedShape(w: number, h: number, r: number | { tl: number; tr: number; br: number; bl: number }): THREE.Shape {
    const rr = typeof r === 'number' ? { tl: r, tr: r, br: r, bl: r } : r
    const y = (wy: number) => -wy
    const s = new THREE.Shape()
    s.moveTo(rr.tl, y(0))
    s.lineTo(w - rr.tr, y(0))
    s.quadraticCurveTo(w, y(0), w, y(rr.tr))
    s.lineTo(w, y(h - rr.br))
    s.quadraticCurveTo(w, y(h), w - rr.br, y(h))
    s.lineTo(rr.bl, y(h))
    s.quadraticCurveTo(0, y(h), 0, y(h - rr.bl))
    s.lineTo(0, y(rr.tl))
    s.quadraticCurveTo(0, y(0), rr.tl, y(0))
    return s
  }

  /** Flat plate lying on the board (top-left origin like roundedShape). */
  plate(w: number, h: number, r: number | { tl: number; tr: number; br: number; bl: number }, material: THREE.Material): THREE.Mesh {
    const geo = new THREE.ShapeGeometry(this.outline(w, h, r))
    geo.rotateX(-Math.PI / 2)
    return new THREE.Mesh(geo, material)
  }

  /** Ring band (outer rounded rect minus inner) — borders and selection rings.
   * Pixel-snap themes: outer AND inner take the same staircase step so the
   * band reads as the 2D pixel border with its stepped bevel corners. */
  ringPlate(w: number, h: number, r: number, inset: number, material: THREE.Material): THREE.Mesh {
    const pixelS = this.pixelStep(w, h)
    const outer = pixelS > 0 ? this.pixelShape(w, h, pixelS) : this.roundedShape(w, h, r)
    const innerShape =
      pixelS > 0
        ? this.pixelShape(w - 2 * inset, h - 2 * inset, pixelS)
        : this.roundedShape(w - 2 * inset, h - 2 * inset, Math.max(1, r - inset))
    const hole = new THREE.Path()
    const pts = innerShape.getPoints(24).map((p) => new THREE.Vector2(p.x + inset, p.y - inset))
    hole.setFromPoints(pts)
    outer.holes.push(hole)
    const geo = new THREE.ShapeGeometry(outer)
    geo.rotateX(-Math.PI / 2)
    return new THREE.Mesh(geo, material)
  }
}

/** The person figure's outline in the card frame (top-left origin, same
 * axis convention as roundedShape), inflated by `offset` (negative = inset). */
export function personShape(w: number, h: number, offset = 0): THREE.Shape {
  const pts = personOutlinePoints(offsetPerson(personGeometry(0, 0, w, h), offset), 10)
  return new THREE.Shape(pts.map((p) => new THREE.Vector2(p.x, -p.y)))
}

/** Flat person-outline band between two offsets (selection ring, edge glow). */
export function personRing(w: number, h: number, outer: number, inner: number, material: THREE.Material): THREE.Mesh {
  const shape = personShape(w, h, outer)
  shape.holes.push(new THREE.Path(personShape(w, h, inner).getPoints()))
  const geo = new THREE.ShapeGeometry(shape)
  geo.rotateX(-Math.PI / 2)
  return new THREE.Mesh(geo, material)
}
