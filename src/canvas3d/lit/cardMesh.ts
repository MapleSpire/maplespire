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

/** Dimensions in the card's local frame. Depth excludes the label lid. */
export interface CardBody {
  w: number
  h: number
  depth: number
  radius: number
  id: string
  external: boolean
  kind: string
}

/** Reuse the scene's slab cache and its eviction pass. Every build must
 * mark cache hits too. The material stays local for focus and animation. */
export function cardMesh(
  key: string,
  buildGeometry: () => THREE.BufferGeometry,
  material: THREE.MeshStandardMaterial,
  cache?: Map<string, THREE.BufferGeometry>,
  used?: Set<string>,
) {
  const shared = cache !== undefined && used !== undefined
  const hit = shared ? cache.get(key) : undefined
  const mesh = new THREE.Mesh(hit ?? buildGeometry(), material)
  if (shared) {
    if (!hit) cache.set(key, mesh.geometry)
    used.add(key)
    mesh.userData.sharedGeometry = true
  }
  mesh.castShadow = mesh.receiveShadow = true
  return mesh
}
