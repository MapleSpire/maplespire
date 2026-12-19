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

/** A whole neighbourhood can share one indexed cube. The instance payload
 * encodes a surface, its palette index, a seed and its row's setback. */
export class BlockField {
  private readonly basis = new THREE.Matrix4()
  private readonly local = new THREE.Matrix4()
  private readonly transforms: number[] = []
  private readonly attributes: number[] = []

  street(x: number, z: number, rotation: number) {
    this.basis.makeRotationY(rotation).setPosition(x, 0, z)
  }

  box(x: number, y: number, z: number, w: number, h: number, d: number,
    surface: number, color: number, seed: number, setback = 0) {
    this.local.makeScale(w, h, d).setPosition(x, y, z).premultiply(this.basis)
    this.local.toArray(this.transforms, this.transforms.length)
    this.attributes.push(surface, color, seed, setback)
  }

  mesh(material: THREE.ShaderMaterial) {
    const geometry = new THREE.BoxGeometry()
    geometry.setAttribute('block', new THREE.InstancedBufferAttribute(new Float32Array(this.attributes), 4))
    const mesh = new THREE.InstancedMesh(geometry, material, this.attributes.length / 4)
    mesh.instanceMatrix.array.set(this.transforms)
    return mesh
  }
}

/** Inward-facing streets, origin at the centre of the respective board edge. */
export function streets(w: number, h: number) {
  return [
    { x: 0, z: -h / 2, yaw: 0, span: w },
    { x: w / 2, z: 0, yaw: -Math.PI / 2, span: h },
    { x: 0, z: h / 2, yaw: Math.PI, span: w },
    { x: -w / 2, z: 0, yaw: Math.PI / 2, span: h },
  ]
}
