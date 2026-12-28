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

/**
 * Collects thousands of small solids in ONE geometry.
 *
 * Every piece keeps its pivot (centre of its foot) and a seed, so that the
 * vertex shader can assemble it, lift it or let it hop; its finish, an index
 * into the paint tables; and the node it belongs to, an index into the node
 * texture. A diagram of 500 shapes is therefore still one draw call.
 */

/** Seed of what does not move by itself: board, streets, lawns. */
export const FIXED = -1

const golden = 0.6180339887

export class Mesher {
  private position: number[] = []
  private normal: number[] = []
  private piece: number[] = []
  private meta: number[] = []
  private index: number[] = []
  private pieces = 0
  /** The node that owns the next pieces (index in the node texture). */
  node = 0
  /** 0 stays, 1 arrives with the wave of a new theme, 2 leaves with it. */
  swap = 0
  /** Floors that part below the next pieces; +100 for a roof with a name. */
  level = 0

  private open(finish: number, x: number, y: number, z: number, fixed: boolean) {
    const seed = fixed ? FIXED : (++this.pieces * golden) % 1
    const start = this.position.length / 3
    return {
      start,
      vertex: (px: number, py: number, pz: number, nx: number, ny: number, nz: number) => {
        this.position.push(px, py, pz)
        this.normal.push(nx * 127, ny * 127, nz * 127, 0)
        this.piece.push(x, y, z, seed)
        this.meta.push(finish, this.node, this.swap, this.level)
      },
    }
  }

  /** Bake a non-axis-aligned prop into the same animated district batch. */
  ornament(finish: number, shape: THREE.BufferGeometry, x: number, y: number, z: number, unit: number): void {
    const { position, normal } = shape.attributes
    const { start, vertex } = this.open(finish, x, y, z, false)
    for (let i = 0; i < position.count; i++) {
      vertex(x + position.getX(i) * unit, y + position.getY(i) * unit, z + position.getZ(i) * unit,
        normal.getX(i), normal.getY(i), normal.getZ(i))
    }
    for (let i = 0; i < (shape.index?.count ?? position.count); i++) this.index.push(start + (shape.index?.getX(i) ?? i))
  }

  /** Axis-aligned block, centred on x and z, standing on y. */
  box(finish: number, x: number, y: number, z: number, w: number, h: number, d: number, fixed = false): void {
    const { start, vertex } = this.open(finish, x, y, z, fixed)
    const X = w / 2, Z = d / 2, t = y + h
    const face = (nx: number, ny: number, nz: number, corners: number[][]) => {
      for (const [px, py, pz] of corners) vertex(px, py, pz, nx, ny, nz)
    }
    face(1, 0, 0, [[x + X, y, z + Z], [x + X, y, z - Z], [x + X, t, z - Z], [x + X, t, z + Z]])
    face(-1, 0, 0, [[x - X, y, z - Z], [x - X, y, z + Z], [x - X, t, z + Z], [x - X, t, z - Z]])
    face(0, 0, 1, [[x - X, y, z + Z], [x + X, y, z + Z], [x + X, t, z + Z], [x - X, t, z + Z]])
    face(0, 0, -1, [[x + X, y, z - Z], [x - X, y, z - Z], [x - X, t, z - Z], [x + X, t, z - Z]])
    face(0, 1, 0, [[x - X, t, z + Z], [x + X, t, z + Z], [x + X, t, z - Z], [x - X, t, z - Z]])
    // nobody sees the underside of a miniature
    for (let i = 0; i < 5; i++) {
      const k = start + i * 4
      this.index.push(k, k + 1, k + 2, k, k + 2, k + 3)
    }
  }

  /** A closed outline (counter-clockwise seen from above) as a solid whose
   * edges are eased top and bottom, like a cut piece of wood. */
  prism(finish: number, outline: readonly { x: number; z: number }[], x: number, y: number, z: number, h: number, bevel: number, fixed = false): void {
    const n = outline.length
    if (n < 3) return
    const { start, vertex } = this.open(finish, x, y, z, fixed)
    const normals = outline.map((p, i) => {
      const a = outline[(i + n - 1) % n], b = outline[(i + 1) % n]
      const dx = b.x - a.x, dz = b.z - a.z, length = Math.hypot(dx, dz) || 1
      return { x: -dz / length, z: dx / length, px: p.x, pz: p.z }
    })
    const b = Math.min(bevel, h * 0.3), c = Math.SQRT1_2, inset = b * (1 - c)
    const levels = b > 0.05
      ? [[y, b, 0, -1], [y + inset, inset, c, -c], [y + b, 0, 1, 0], [y + h - b, 0, 1, 0], [y + h - inset, inset, c, c], [y + h, b, 0, 1]]
      : [[y, 0, 1, 0], [y + h, 0, 1, 0]]
    for (const [level, shrink, side, up] of levels) {
      for (const p of normals) vertex(x + p.px - p.x * shrink, level, z + p.pz - p.z * shrink, p.x * side, up, p.z * side)
    }
    for (let l = 0; l + 1 < levels.length; l++) {
      for (let i = 0; i < n; i++) {
        const a = start + l * n + i, d = start + l * n + (i + 1) % n
        this.index.push(a, d, d + n, a, d + n, a + n)
      }
    }
    // the outlines are star-shaped except the person: triangulate the cap
    const top = this.position.length / 3
    const shrink = levels[levels.length - 1][1]
    const cap = normals.map((p) => new THREE.Vector2(p.px - p.x * shrink, p.pz - p.z * shrink))
    for (const p of cap) vertex(x + p.x, y + h, z + p.y, 0, 1, 0)
    for (const [i, j, k] of THREE.ShapeUtils.triangulateShape(cap, [])) {
      const [A, B, C] = [cap[i], cap[j], cap[k]]
      const up = (B.y - A.y) * (C.x - A.x) - (B.x - A.x) * (C.y - A.y) > 0
      this.index.push(top + i, top + (up ? j : k), top + (up ? k : j))
    }
  }

  /** Upright cylinder; `tip` narrows it into a cone. */
  disc(finish: number, x: number, y: number, z: number, radius: number, h: number, sides: number, tip = 1, fixed = false): void {
    const { start, vertex } = this.open(finish, x, y, z, fixed)
    const slope = (1 - tip) * radius / h, length = Math.hypot(1, slope)
    for (let i = 0; i <= sides; i++) {
      const a = (i / sides) * Math.PI * 2, c = Math.sin(a), s = Math.cos(a)
      vertex(x + c * radius, y, z + s * radius, c / length, slope / length, s / length)
      vertex(x + c * radius * tip, y + h, z + s * radius * tip, c / length, slope / length, s / length)
      if (i < sides) {
        const k = start + i * 2
        this.index.push(k, k + 2, k + 1, k + 1, k + 2, k + 3)
      }
    }
    if (tip < 0.05) return
    const centre = this.position.length / 3
    vertex(x, y + h, z, 0, 1, 0)
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2
      vertex(x + Math.sin(a) * radius * tip, y + h, z + Math.cos(a) * radius * tip, 0, 1, 0)
      this.index.push(centre, centre + 1 + i, centre + 1 + (i + 1) % sides)
    }
  }

  /** The faceted crown of a leafy tree; the pivot stays at its centre. */
  crown(finish: number, x: number, y: number, z: number, radius: number, h: number, turn: number): void {
    const { start, vertex } = this.open(finish, x, y, z, false)
    const { position, normal } = dodecahedron()
    const c = Math.cos(turn), s = Math.sin(turn)
    for (let i = 0; i < position.count; i++) {
      const px = position.getX(i) * radius, py = position.getY(i) * h, pz = position.getZ(i) * radius
      const nx = normal.getX(i) / radius, ny = normal.getY(i) / h, nz = normal.getZ(i) / radius
      const length = Math.hypot(nx, ny, nz)
      vertex(x + c * px - s * pz, y + py, z + s * px + c * pz, (c * nx - s * nz) / length, ny / length, (s * nx + c * nz) / length)
      this.index.push(start + i)
    }
  }

  get vertices(): number {
    return this.position.length / 3
  }

  geometry(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.position), 3))
    geometry.setAttribute('normal', new THREE.BufferAttribute(new Int8Array(this.normal), 4, true))
    geometry.setAttribute('aPiece', new THREE.BufferAttribute(new Float32Array(this.piece), 4))
    geometry.setAttribute('aMeta', new THREE.BufferAttribute(new Uint16Array(this.meta), 4))
    geometry.setIndex(this.vertices > 65535
      ? new THREE.BufferAttribute(new Uint32Array(this.index), 1)
      : new THREE.BufferAttribute(new Uint16Array(this.index), 1))
    return geometry
  }
}

let solid: { position: THREE.BufferAttribute; normal: THREE.BufferAttribute } | null = null
function dodecahedron() {
  if (!solid) {
    const geometry = new THREE.DodecahedronGeometry(1, 0)
    solid = { position: geometry.attributes.position as THREE.BufferAttribute, normal: geometry.attributes.normal as THREE.BufferAttribute }
  }
  return solid
}

/** Rounded rectangle around the origin, counter-clockwise seen from above. */
export function footprint(w: number, d: number, radius: number, steps = 4): { x: number; z: number }[] {
  const r = Math.min(radius, w / 2, d / 2), points: { x: number; z: number }[] = []
  // walk the corners so that the outward normal is (-dz, dx)
  for (const [cx, cz, from] of [[w / 2 - r, d / 2 - r, 90], [w / 2 - r, r - d / 2, 0], [r - w / 2, r - d / 2, -90], [r - w / 2, d / 2 - r, -180]] as const) {
    for (let i = 0; i <= steps; i++) {
      const a = THREE.MathUtils.degToRad(from - (90 * i) / steps)
      points.push({ x: cx + Math.cos(a) * r, z: cz + Math.sin(a) * r })
    }
  }
  return points
}

/** Put any simple outline in the winding `prism` expects. */
export function wound(outline: { x: number; z: number }[]): { x: number; z: number }[] {
  let area = 0
  outline.forEach((p, i) => {
    const q = outline[(i + 1) % outline.length]
    area += p.x * q.z - q.x * p.z
  })
  return area < 0 ? outline : [...outline].reverse()
}
