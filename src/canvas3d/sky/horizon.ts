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

/** Where a table or a city dissolves into the light behind it. The district is
 * seen from low enough to show the end of whatever it stands on. */
export interface Horizon {
  center: THREE.IUniform<THREE.Vector2>
  /** Distances from the centre where the fade starts and ends, world px. */
  reach: THREE.IUniform<THREE.Vector2>
  color: THREE.IUniform<THREE.Color>
}

export const createHorizon = (): Horizon => ({
  center: { value: new THREE.Vector2() },
  reach: { value: new THREE.Vector2(1e5, 2e5) },
  color: { value: new THREE.Color() },
})

/** Fade the standard materials of `root` with the distance to the board. Keeps
 * the patch a material may already carry; calling it twice changes nothing. */
export function fadeToHorizon(root: THREE.Object3D, horizon: Horizon): void {
  root.traverse((object) => {
    const { material } = object as THREE.Mesh
    for (const each of Array.isArray(material) ? material : [material]) {
      if (!(each instanceof THREE.MeshStandardMaterial) || each.onBeforeCompile === each.userData.horizon) continue
      const { onBeforeCompile } = each
      const key = each.customProgramCacheKey()
      each.onBeforeCompile = (program, renderer) => {
        onBeforeCompile.call(each, program, renderer)
        Object.assign(program.uniforms, { uMiddle: horizon.center, uReach: horizon.reach, uHorizon: horizon.color })
        program.vertexShader = 'varying vec2 vAfar;\n' + program.vertexShader.replace('#include <project_vertex>', `#include <project_vertex>
          vec4 afar = vec4(transformed, 1.0);
          #ifdef USE_INSTANCING
            afar = instanceMatrix * afar;
          #endif
          vAfar = (modelMatrix * afar).xz;`)
        program.fragmentShader = 'varying vec2 vAfar; uniform vec2 uMiddle, uReach; uniform vec3 uHorizon;\n' + program.fragmentShader
          .replace('#include <opaque_fragment>', `#include <opaque_fragment>
          gl_FragColor.rgb = mix(gl_FragColor.rgb, uHorizon, smoothstep(uReach.x, uReach.y, distance(vAfar, uMiddle)));`)
      }
      each.customProgramCacheKey = () => `${key}|horizon`
      each.userData.horizon = each.onBeforeCompile
      each.needsUpdate = true
    }
  })
}
