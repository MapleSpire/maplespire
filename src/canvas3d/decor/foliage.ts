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

import canopy from './canopy.json'

/** The two adjacent crown tiles share one 4-bit bake. Value zero is a gap.
 * Expand it only for a scene that needs trees. Mipmaps average the light
 * together with coverage, so the tips do not acquire black fringes. */
let texture: THREE.DataTexture | undefined

export function canopyTexture(): THREE.DataTexture {
  if (texture) return texture
  const packed = atob(canopy.leaves)
  const pixels = new Uint8Array(packed.length * 4)
  for (let i = 0; i < packed.length * 2; i++) {
    const tone = (packed.charCodeAt(i >> 1) >> ((i & 1) * 4)) & 15
    pixels[i * 2] = tone * 17
    pixels[i * 2 + 1] = tone ? 255 : 0
  }
  texture = new THREE.DataTexture(pixels, canopy.size * 2, canopy.size, THREE.RGFormat)
  texture.name = 'MapleSpire woodland'
  texture.generateMipmaps = true
  texture.minFilter = THREE.LinearMipmapLinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.needsUpdate = true
  return texture
}

export function disposeCanopyTexture(): void {
  texture?.dispose()
  texture = undefined
}

/** The flat white strip of the facade atlas is also neutral on materials
 * without a facade map. An 8 x 8 texel rectangle inside it encodes leaf UVs
 * without another vertex attribute or another draw. */
export const LEAF_U = 492 / 512
export const LEAF_V = 160 / 512
export const LEAF_SPAN = 8 / 512

export function shadeCanopy(shader: THREE.WebGLProgramParametersWithUniforms): void {
  shader.uniforms.canopyAtlas = new THREE.Uniform(canopyTexture())
  const varying = 'varying vec2 vBough;\n'
  shader.vertexShader = varying + shader.vertexShader.replace('#include <uv_vertex>', `
    #include <uv_vertex>
    vec2 leafCoord = (uv - vec2(${LEAF_U}, ${LEAF_V})) / ${LEAF_SPAN};
    vBough = all(lessThanEqual(abs(leafCoord - .5), vec2(.501))) ? leafCoord : vec2(-1.);
  `)
  shader.fragmentShader = varying + 'uniform sampler2D canopyAtlas;\n' + shader.fragmentShader
    .replace('#include <color_fragment>', `
      #include <color_fragment>
      vec2 dxLeaf = dFdx(vBough);
      vec2 dyLeaf = dFdy(vBough);
      if (vBough.x > -.5) {
        vec2 bough = textureGrad(canopyAtlas, vBough, dxLeaf, dyLeaf).rg;
        // The projected aspect ratio tends to zero at grazing angles.
        // Let gaps between leaves open up before a spray becomes a line.
        vec2 u = dxLeaf * vec2(2., 1.);
        vec2 v = dyLeaf * vec2(2., 1.);
        float face = 2. * abs(u.x*v.y - u.y*v.x) / max(dot(u,u) + dot(v,v), 1.e-12);
        float edge = 1. - smoothstep(.21, .82, face);
        vec2 local = fract(vBough * vec2(2., 1.)) * 2. - 1.;
        float rim = smoothstep(.29, .94, dot(local, local));
        // Open up a few light gaps on the diagonal folds of a crown.
        float fold = 1. - smoothstep(.01, .27, abs(abs(local.x) - abs(local.y)));
        if (.39*bough.g + .61*bough.r < .31 + .64*edge + .16*rim + .14*fold) discard;
        float detail = bough.r / bough.g;
        vec3 warm = vec3(1.12, 1.10, .90);
        diffuseColor.rgb *= mix(vec3(.27, .34, .27), warm * 1.58, detail);
        diffuseColor.rgb *= (1.09 - .22 * rim) * (1. - .25 * edge);
        diffuseColor.rgb /= 1. + diffuseColor.rgb * .34;
        diffuseColor.rgb += vec3(.029, .038, .012) * (.42 + detail);
      }`)
    .replace('#include <opaque_fragment>', `
      #ifdef STANDARD
        if (vBough.x > -.5) outgoingLight += diffuseColor.rgb * .245;
      #endif
      #include <opaque_fragment>`)
}

export function dressPlanting(mat: THREE.Material): void {
  mat.customProgramCacheKey = () => 'woodland'
  mat.onBeforeCompile = shadeCanopy
}
