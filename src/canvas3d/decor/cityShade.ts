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
import type { BoardStyle3D } from '../boardStyle'
import type { Palette3d } from '../palette'
import type { Lighting3D } from '../specs'
import { shadeArchitecture } from './studioRelief'
import { canopyTexture, LEAF_SPAN, LEAF_U, LEAF_V, shadeCanopy } from './foliage'

import { graphite } from '../lit/sketch'

export const CITY_SUN = { azimuthDeg: -105, elevationDeg: 33 }

/** Match the baked shadows. A night stone board has its own neutral key and
 * fill so the city cannot recolor the whole board with blue moonlight. */
export function cityLighting(lighting: Lighting3D, palette: Palette3d, keepLight = false): Lighting3D {
  const sun = { ...lighting.sun, ...CITY_SUN }
  if (keepLight || palette.nightStone) return { ...lighting, sun }
  return {
    ...lighting,
    sun: {
      ...sun,
      color: palette.dark ? '#abbcff' : '#FFD3A1',
      intensity: (sun.intensity ?? 2.2) * (palette.dark ? .72 : 1.36),
    },
    ambient: {
      ...lighting.ambient,
      skyColor: palette.dark ? '#b8ceff' : '#FFE8D7',
      groundColor: palette.dark ? '#9484ac' : '#BF9887',
      intensity: (lighting.ambient?.intensity ?? .55) * (palette.dark ? .9 : .61),
    },
  }
}

/** A city is static for the lifetime of a layout. Project its indexed
 * triangles onto the street along the sun just once, alongside the sliced
 * geometry build. Each R8 texel holds the highest surface in half-height
 * units. The city stays outside the diagram's live shadow frustum. */
export interface CityShade {
  map: THREE.DataTexture
  origin: THREE.Vector3
  projection: THREE.Vector4
}

interface Sun { azimuthDeg?: number; elevationDeg?: number }

export function* bakeCityShade(
  parts: readonly { geometry: THREE.BufferGeometry }[],
  origin: THREE.Vector3, radius: number, sun: Sun,
  size = 1536,
): Generator<void, CityShade> {
  const heights = new Uint8Array(size * size)
  const az = THREE.MathUtils.degToRad(sun.azimuthDeg ?? -55)
  const slope = 1 / Math.tan(THREE.MathUtils.degToRad(Math.max(10, sun.elevationDeg ?? 38)))
  const dx = Math.sin(az) * slope
  const dz = Math.cos(az) * slope
  const scale = size / (radius * 1.64)
  const mid = (size - 1) / 2
  const xyh = new Float64Array(9)
  const coords = new Float32Array(6)
  let atlas: THREE.DataTexture['image'] | undefined
  let budget = 0
  for (const { geometry: geo } of parts) {
    const p = geo.attributes.position
    const uv = geo.attributes.uv
    const indices = geo.index?.array
    const count = indices?.length ?? p.count
    for (let i = 0; i < count; i += 3) {
      if (++budget >= 1800) {
        budget = 0
        yield
      }
      for (let k = 0; k < 3; k++) {
        const j = indices ? indices[i + k] : i + k
        const y = p.getY(j) - origin.y
        xyh[k * 3] = (p.getX(j) - origin.x - y * dx) * scale + mid
        xyh[k * 3 + 1] = (p.getZ(j) - origin.z - y * dz) * scale + mid
        xyh[k * 3 + 2] = y * .5
      }
      const ax = xyh[0], ay = xyh[1], ah = xyh[2]
      const bx = xyh[3], by = xyh[4], bh = xyh[5]
      const cx = xyh[6], cy = xyh[7], ch = xyh[8]
      if (Math.max(ah, bh, ch) < 2) continue
      const l = Math.max(0, Math.ceil(Math.min(ax, bx, cx)))
      const r = Math.min(size - 1, Math.floor(Math.max(ax, bx, cx)))
      const t = Math.max(0, Math.ceil(Math.min(ay, by, cy)))
      const b = Math.min(size - 1, Math.floor(Math.max(ay, by, cy)))
      const determinant = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
      if (l > r || t > b || Math.abs(determinant) < .001) continue
      const ux = (cy - ay) / determinant, uy = (ax - cx) / determinant
      const vx = (ay - by) / determinant, vy = (bx - ax) / determinant
      // Project the same silhouette as the visible branches. Using the
      // opaque support triangles here casts square shadows on the paths.
      const a = indices ? indices[i] : i
      const leaf = uv && uv.getX(a) >= LEAF_U && uv.getX(a) <= LEAF_U + LEAF_SPAN &&
        uv.getY(a) >= LEAF_V && uv.getY(a) <= LEAF_V + LEAF_SPAN
      if (leaf) {
        atlas ??= canopyTexture().image
        for (let k = 0; k < 3; k++) {
          const j = indices ? indices[i + k] : i + k
          coords[k * 2] = (uv.getX(j) - LEAF_U) * (atlas.width - 1) / LEAF_SPAN
          coords[k * 2 + 1] = (uv.getY(j) - LEAF_V) * (atlas.height - 1) / LEAF_SPAN
        }
      }
      for (let row = t; row <= b; row++) {
        let u = (l - ax) * ux + (row - ay) * uy
        let v = (l - ax) * vx + (row - ay) * vy
        for (let x = l; x <= r; x++, u += ux, v += vx) {
          if (u < 0 || v < 0 || u + v > 1) continue
          if (leaf && atlas) {
            const tx = Math.round(coords[0] * (1 - u - v) + coords[2] * u + coords[4] * v)
            const ty = Math.round(coords[1] * (1 - u - v) + coords[3] * u + coords[5] * v)
            if (!atlas.data![(ty * atlas.width + tx) * 2 + 1]) continue
          }
          const idx = row * size + x
          const h = ah + (bh - ah) * u + (ch - ah) * v
          if (h > heights[idx]) heights[idx] = Math.min(255, Math.round(h))
        }
      }
    }
    yield
  }
  const map = new THREE.DataTexture(heights, size, size, THREE.RedFormat)
  map.minFilter = map.magFilter = THREE.LinearFilter
  map.needsUpdate = true
  return { map, origin, projection: new THREE.Vector4(dx, dz, scale / size, 1 / size) }
}


const detail = /* glsl */ `
  uniform sampler2D cityHeight;
  uniform float cityEvening;
  uniform vec4 cityLight;
  varying vec3 town;

  float cityOcclusion(vec2 st, float h) {
    return smoothstep(2.5, 10., 510. * texture2D(cityHeight, st).r - h);
  }
  vec3 cityLightAt(vec3 p) {
    vec2 uv = (p.xz - cityLight.xy * p.y) * cityLight.z;
    float edge = max(abs(uv.x), abs(uv.y));
    if (edge >= .5) return vec3(1.);
    // Interpolate visibility after the depth comparison. Filtering heights
    // first gave the tallest roofs hard stair-step shadows on the street.
    vec2 d = vec2(cityLight.w, 0.);
    vec2 pixel = (uv + .5) / cityLight.w - .5;
    vec2 f = fract(pixel);
    vec2 st = (floor(pixel) + .5) * cityLight.w;
    float a = mix(cityOcclusion(st, p.y), cityOcclusion(st + d, p.y), f.x);
    float b = mix(cityOcclusion(st + d.yx, p.y), cityOcclusion(st + d.xx, p.y), f.x);
    float shadow = mix(a, b, f.y);
    return vec3(1.) - vec3(.528, .480, .364) * shadow * (1. - smoothstep(.435, .5, edge));
  }

`

export function applyCityShade(material: THREE.Material, shade: CityShade, ground = false, evening = false,
  style?: BoardStyle3D['town'], power?: THREE.IUniform<number>): void {
  material.customProgramCacheKey = () => (ground ? 'city-street' : 'city-skyline') + (style ?? '')
  material.onBeforeCompile = (program) => {
    program.uniforms.cityHeight = new THREE.Uniform(shade.map)
    program.uniforms.cityEvening = new THREE.Uniform(evening && !ground ? 1 : 0)
    program.uniforms.cityOrigin = new THREE.Uniform(shade.origin)
    program.uniforms.cityLight = new THREE.Uniform(shade.projection)
    if (!ground) {
      shadeCanopy(program)
      shadeArchitecture(program, evening, false, power)
    }
    const point = ground ? 'vec3(position.x, 0., -position.y)' : 'position - cityOrigin'
    program.vertexShader = 'varying vec3 town; uniform vec3 cityOrigin;\n' + program.vertexShader
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        town = ${point};`)
    const canopyTint = ground ? '' : `
      if (vBough.x > -.5) outgoingLight *= mix(vec3(1.), vec3(.48, .59, .78), cityEvening);`
    const sketch = style === 'drawn'
    program.uniforms.cityNight = new THREE.Uniform(evening ? 1 : 0)
    program.fragmentShader = detail + ('uniform float cityNight;\n' + (sketch ? graphite : '')) + program.fragmentShader
      .replace('#include <opaque_fragment>', `outgoingLight *= cityLightAt(town);
        ${canopyTint}
        ${sketch ? 'outgoingLight = drawTown(outgoingLight, town, cityNight);' : ''}
        ${style === 'blueprint' ? `
          float steel = dot(outgoingLight, vec3(.26,.62,.12));
          vec3 model = (vec3(.32,.59,.89) * steel + vec3(.28,.39,.53)) * mix(1., .11, cityNight);
          outgoingLight = mix(outgoingLight * mix(1., .34, cityNight), model, .72);` : ''}

        #include <opaque_fragment>`)
  }
  material.needsUpdate = true
}
