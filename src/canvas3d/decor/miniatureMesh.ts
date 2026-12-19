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
import models from './miniatures.json'
import { LEAF_SPAN, LEAF_U, LEAF_V } from './foliage'

/**
 * Read the indexed templates from scripts/blender/miniatures.py on demand.
 * Each vertex is 12 bytes (3 signed 1/512 positions, 3 signed normals,
 * 3 sRGB channels). Convert to the same linear floats as our procedural
 * meshes before merging. A caller always owns its transform and buffers.
 */
function bytes(data: string): DataView {
  const src = atob(data)
  const dst = new Uint8Array(src.length)
  for (let i = 0; i < src.length; i++) dst[i] = src.charCodeAt(i)
  return new DataView(dst.buffer)
}

const templates = new Map<keyof typeof models, THREE.BufferGeometry>()

export function miniatureMesh(key: keyof typeof models): THREE.BufferGeometry {
  const template = templates.get(key)
  if (template) return template.clone()

  const model = models[key]
  const src = bytes(model.vertices)
  const indices = bytes(models[key].indices)
  const n = src.byteLength / 12
  const positions = new Float32Array(3 * n)
  const normals = new Float32Array(3 * n)
  const colors = new Float32Array(3 * n)
  const index = new Uint16Array(indices.byteLength / 2)
  const color = new THREE.Color()
  for (let i = 0; i < n; i++) {
    const offset = i * 12
    for (let k = 0; k < 3; k++) {
      positions[3 * i + k] = src.getInt16(offset + 2 * k, true) / 512
      normals[3 * i + k] = src.getInt8(offset + 6 + k) / 127
    }
    color.setRGB(src.getUint8(offset + 9) / 255, src.getUint8(offset + 10) / 255,
      src.getUint8(offset + 11) / 255, THREE.SRGBColorSpace).toArray(colors, i * 3)
  }
  for (let i = 0; i < index.length; i++) index[i] = indices.getUint16(i * 2, true)
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  g.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
  g.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  if ('sprays' in model) {
    const sprays = bytes(model.sprays)
    const uv = new Float32Array(n * 2)
    for (let i = 0; i < n; i++) {
      const corner = sprays.getUint8(i) - 1
      if (corner < 0) continue
      uv[2 * i] = LEAF_U + LEAF_SPAN * ((corner >> 2) + (corner & 1)) * .5
      uv[2 * i + 1] = LEAF_V + LEAF_SPAN * ((corner >> 1) & 1)
    }
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2))
  }
  g.setIndex(new THREE.BufferAttribute(index, 1))
  templates.set(key, g)
  return g.clone()
}
