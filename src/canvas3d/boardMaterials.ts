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
import { colorAlpha } from './palette'

export function unlit(css: string, opts: { side?: THREE.Side; depthWrite?: boolean } = {}): THREE.MeshBasicMaterial {
  const { color, alpha } = colorAlpha(css)
  return new THREE.MeshBasicMaterial({
    color,
    transparent: alpha < 1,
    opacity: alpha,
    side: opts.side ?? THREE.FrontSide,
    depthWrite: opts.depthWrite ?? alpha >= 1,
  })
}

/** A css color as RAW sRGB components (0..1), bypassing three's working-space
 * conversion. Our custom shaders output these verbatim: with NoToneMapping +
 * an sRGB canvas that reproduces the CSS hex EXACTLY — the built-in-material
 * pipeline does its own round-trip, but a raw ShaderMaterial must not. */
export function srgbUniform(css: string): THREE.Color {
  const { color } = colorAlpha(css)
  const c = new THREE.Color()
  c.setStyle(color, THREE.LinearSRGBColorSpace) // "already linear" → no conversion
  return c
}

/** Wall material — mixes the kit's front/side wall colors by face normal so
 * the extruded rounded corners blend the two, exactly like the poster look.
 * `band` (pixel-snap themes): a hard lighter strip along the wall's top edge
 * — the pixel-art bevel highlight, posterized (a step, not a gradient). */
export function wallMaterial(front: string, side: string, band?: { h: number; depth: number }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    // fog: the scene's (clamped) FogExp2 carries a raw-sRGB color (see
    // applyEnvironment), so mixing it with our raw-sRGB outputs stays exact.
    fog: true,
    defines: band ? { PIXEL_BAND: '' } : {},
    uniforms: {
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      uFront: { value: srgbUniform(front) },
      uSide: { value: srgbUniform(side) },
      uOpacity: { value: 1 },
      uBandTop: { value: band ? band.depth - band.h : 0 },
    },
    vertexShader: /* glsl */ `
      #include <fog_pars_vertex>
      varying vec3 vNormalW;
      varying float vLocalY;
      varying vec2 vEdge;
      void main() {
        vEdge = position.xz;
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vLocalY = position.y;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }
    `,
    fragmentShader: /* glsl */ `
      #include <fog_pars_fragment>
      uniform vec3 uFront;
      uniform vec3 uSide;
      uniform float uOpacity;
      uniform float uBandTop;
      varying vec3 vNormalW;
      varying float vLocalY;
      varying vec2 vEdge;
      void main() {
        float m = smoothstep(0.25, 0.75, abs(normalize(vNormalW).x));
        vec3 col = mix(uFront, uSide, m);
        #ifdef PIXEL_BAND
        float along = mix(vEdge.x, vEdge.y, m);
        vec2 px = floor(vec2(along, vLocalY)/3.);
        float bank = mod(px.x, 6.);
        float y = mod(px.y, 5.);
        if (vLocalY > uBandTop) {
          col = mix(col, vec3(1.), .21 + .13*step(3.,bank));
        } else {
          col *= .66 + .09*mod(px.y,2.);
          bool socket = y >= 2. && y < 4. && bank > 0. && bank < 5.;
          if (socket) {
            vec3 light = mod(floor(px.x/6.), 3.) == 0. ? vec3(1.,.72,.21) : vec3(.08,.83,.99);
            col = mix(vec3(.12,.13,.26),light, y == 3. && bank < 4. ? .9 : .04);
          }
        }
        if (vLocalY < 2.) col *= .52;
        #endif
        gl_FragColor = vec4(col, uOpacity);
        #include <fog_fragment>
      }
    `,
  })
}

/** Floor-top material: flat fill + the kit's radial dot grid (20px spacing),
 * procedural so it stays crisp at every zoom. An optional theme floorTexture
 * tiles under the dots at the same 20-unit pitch (raw-sRGB passthrough —
 * the texture is set to LinearSRGB so sampling returns authored values). */
export function floorMaterial(bg: string, grid: string, map: THREE.Texture | null, pixelDots: boolean): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    fog: true,
    defines: {
      ...(map ? { USE_FLOOR_MAP: '' } : {}),
      // pixel-snap themes: the grid dots are square "pixels", not discs
      ...(pixelDots ? { PIXEL_DOTS: '' } : {}),
    },
    uniforms: {
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      uBg: { value: srgbUniform(bg) },
      uGrid: { value: srgbUniform(grid) },
      uMap: { value: map },
      uOpacity: { value: 1 },
    },
    vertexShader: /* glsl */ `
      #include <fog_pars_vertex>
      varying vec3 vWorld;
      void main() {
        vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }
    `,
    fragmentShader: /* glsl */ `
      #include <fog_pars_fragment>
      uniform vec3 uBg;
      uniform vec3 uGrid;
      uniform float uOpacity;
      #ifdef USE_FLOOR_MAP
      uniform sampler2D uMap;
      #endif
      varying vec3 vWorld;
      void main() {
        vec3 base = uBg;
        #ifdef USE_FLOOR_MAP
        base = texture2D(uMap, vWorld.xz / 20.0).rgb;
        #endif
        vec2 cell = mod(vWorld.xz, 20.0) - 10.0;
        #ifdef PIXEL_DOTS
        float d = max(abs(cell.x), abs(cell.y)); // Chebyshev → square dot
        float dot = 1.0 - smoothstep(1.4, 1.9, d);
        #else
        float d = length(cell);
        float dot = 1.0 - smoothstep(1.0, 1.6, d);
        #endif
        gl_FragColor = vec4(mix(base, uGrid, dot), uOpacity);
        #include <fog_fragment>
      }
    `,
  })
}

/** Soft ground shadow for a ROUNDED-RECT caster: an SDF falloff that hugs
 * the slab's real footprint (w×h, corner r) with a `soft` penumbra
 * straddling the edge. A radial blob reads as an OVAL under rectangular
 * cards — drums keep the blob, they are round.
 * Mount on a plane sized (w + 2·soft) × (h + 2·soft), centered. */
export function shadowMaterial(
  w: number,
  h: number,
  r: number,
  css: string,
  alphaMul: number,
  soft: number,
): THREE.ShaderMaterial {
  const { alpha } = colorAlpha(css)
  return new THREE.ShaderMaterial({
    fog: true,
    transparent: true,
    depthWrite: false,
    uniforms: {
      ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      uColor: { value: srgbUniform(css) },
      uAlpha: { value: alpha * alphaMul },
      uOpacity: { value: 1 },
      uHalf: { value: new THREE.Vector2(Math.max(0, w / 2 - r), Math.max(0, h / 2 - r)) },
      uRadius: { value: r },
      uSoft: { value: soft },
      uSize: { value: new THREE.Vector2(w + 2 * soft, h + 2 * soft) },
    },
    vertexShader: /* glsl */ `
      #include <fog_pars_vertex>
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }
    `,
    fragmentShader: /* glsl */ `
      #include <fog_pars_fragment>
      uniform vec3 uColor;
      uniform float uAlpha;
      uniform float uOpacity;
      uniform vec2 uHalf;
      uniform float uRadius;
      uniform float uSoft;
      uniform vec2 uSize;
      varying vec2 vUv;
      void main() {
        vec2 p = (vUv - 0.5) * uSize;
        vec2 q = abs(p) - uHalf;
        float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uRadius;
        float fall = 1.0 - smoothstep(-uSoft, uSoft, d);
        gl_FragColor = vec4(uColor, uAlpha * uOpacity * fall);
        #include <fog_fragment>
      }
    `,
  })
}
