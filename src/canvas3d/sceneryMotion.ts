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
import { sampleScenery, type SceneryMotion } from '../themes/connectionMotion'

const cross = [[-1, -.2], [-.2, -.2], [-.2, -1], [.2, -1], [.2, -.2], [1, -.2],
  [1, .2], [.2, .2], [.2, 1], [-.2, 1], [-.2, .2], [-1, .2]]

/** One mesh at the edges of the model. The connection layer owns it just
 * like a flow ribbon. No picking, shadows, separate timer or texture. */
export function buildSceneryMotion(
  layer: THREE.Group, effect: SceneryMotion, bounds: { cx: number; cz: number; width: number; height: number },
) {
  const leaves = effect.kind === 'leaves'
  const outline = (leaves ? effect.outline : cross).map(([x, y]) => new THREE.Vector2(x, -y))
  const indices = THREE.ShapeUtils.triangulateShape(outline, []).flat()
  const geo = new THREE.BufferGeometry()
  const w = bounds.width + 200, h = 152
  const vertices: number[] = [], colors: number[] = [], faces: number[] = []
  sampleScenery(effect, w, h, 0, (_x, _y, _angle, _size, color) => {
    const first = vertices.length / 3
    const tint = new THREE.Color(color)
    for (const v of outline) {
      vertices.push(v.x, v.y, 0)
      colors.push(tint.r, tint.g, tint.b)
    }
    for (const i of indices) faces.push(first + i)
  })
  const position = new THREE.Float32BufferAttribute(vertices, 3)
  geo.setAttribute('position', position)
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
  geo.setIndex(faces)
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
    side: THREE.DoubleSide, vertexColors: true, toneMapped: false, depthWrite: false,
  }))
  mesh.frustumCulled = false
  mesh.userData.flowSpark = true
  mesh.name = 'theme-scenery-motion'
  mesh.position.set(bounds.cx, 0, bounds.cz)
  layer.add(mesh)
  const v = new THREE.Vector3()
  const tilt = new THREE.Euler()
  const rotation = new THREE.Quaternion()
  return (seconds: number, visible: boolean) => {
    mesh.visible = visible
    if (!visible) return
    sampleScenery(effect, w, h, seconds, (x, y, angle, size, _color, alpha, i) => {
      const z = Math.sin(i * 47.7) * bounds.height * 0.48
      tilt.set(leaves ? Math.cos(angle) : -0.6, leaves ? Math.sin(angle * 1.3) : 0, angle)
      rotation.setFromEuler(tilt)
      const scale = size * alpha * Math.min(1, Math.max(0, (h * 0.5 - Math.abs(y)) / 10))
      for (let j = 0; j < outline.length; j++) {
        const p = outline[j]
        v.set(p.x, p.y, leaves ? Math.abs(p.x) * 0.3 : 0).multiplyScalar(scale).applyQuaternion(rotation)
        position.setXYZ(i * outline.length + j, x + v.x, h * 0.5 - y + v.y, z + v.z)
      }
    })
    position.needsUpdate = true
  }
}
