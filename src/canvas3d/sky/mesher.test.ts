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
import { describe, expect, it } from 'vitest'
import { FIXED, Mesher, footprint, wound } from './mesher'

/** Every face must look the way its normals say: the back is not drawn. */
function backFaces(geometry: THREE.BufferGeometry): number {
  const p = geometry.attributes.position, n = geometry.attributes.normal, index = geometry.index!
  const [a, b, c, na, nb, nc] = Array.from({ length: 6 }, () => new THREE.Vector3())
  let wrong = 0
  for (let i = 0; i < index.count; i += 3) {
    const [i0, i1, i2] = [index.getX(i), index.getX(i + 1), index.getX(i + 2)]
    a.fromBufferAttribute(p, i0); b.fromBufferAttribute(p, i1); c.fromBufferAttribute(p, i2)
    na.fromBufferAttribute(n, i0); nb.fromBufferAttribute(n, i1); nc.fromBufferAttribute(n, i2)
    const face = b.sub(a).cross(c.sub(a))
    if (face.length() > 1e-4 && face.dot(na.add(nb).add(nc)) <= 0) wrong++
  }
  return wrong
}

describe('Mesher', () => {
  it('turns every face outwards', () => {
    const mesher = new Mesher()
    mesher.box(1, 0, 0, 0, 10, 4, 6)
    mesher.prism(1, footprint(40, 30, 6), 5, 0, 5, 8, 1)
    mesher.prism(1, footprint(40, 30, 6), 5, 0, 5, 8, 0)
    mesher.disc(2, 0, 0, 0, 5, 9, 12)
    mesher.disc(2, 0, 0, 0, 5, 9, 12, 0)
    mesher.crown(2, 0, 10, 0, 4, 5, 0.7)
    expect(backFaces(mesher.geometry())).toBe(0)
  })

  it('accepts an outline drawn in either direction', () => {
    const outline = footprint(40, 30, 6), other = [...outline].reverse()
    for (const shape of [outline, other]) {
      const mesher = new Mesher()
      mesher.prism(1, wound(shape), 0, 0, 0, 8, 1)
      expect(backFaces(mesher.geometry())).toBe(0)
    }
  })

  it('carries who owns each piece, and which pieces never move by themselves', () => {
    const mesher = new Mesher()
    mesher.box(3, 0, 0, 0, 1, 1, 1, true)
    mesher.node = 7
    mesher.level = 2
    mesher.box(4, 0, 0, 0, 1, 1, 1)
    const { aMeta, aPiece } = mesher.geometry().attributes
    expect([0, 1, 2, 3].map((k) => aMeta.getComponent(0, k))).toEqual([3, 0, 0, 0])
    expect([0, 1, 2, 3].map((k) => aMeta.getComponent(20, k))).toEqual([4, 7, 0, 2])
    expect(aPiece.getW(0)).toBe(FIXED)
    expect(aPiece.getW(20)).toBeGreaterThanOrEqual(0)
  })

  it('switches to wide indices before 16 bits overflow', () => {
    const mesher = new Mesher()
    for (let i = 0; i < 3300; i++) mesher.box(0, i, 0, 0, 1, 1, 1)
    const { index } = mesher.geometry()
    expect(mesher.vertices).toBeGreaterThan(65535)
    expect(index!.array).toBeInstanceOf(Uint32Array)
    expect(index!.getX(index!.count - 1)).toBe(mesher.vertices - 1)
  })
})
