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
import { unzlibSync } from 'three/examples/jsm/libs/fflate.module.js'
import bake from './studioRelief.json'

/** Independent layers keep the glazing and the roof from bleeding into
 * one another in oblique views or distant mip levels. Generated offline
 * by scripts/blender/studio_architecture.py, shared by cards and scenery. */
export type StudioFinish = Exclude<keyof typeof bake.layers, 'plex' | 'grey' | 'office' | 'tower'>
const { layers } = bake
let texture: THREE.DataArrayTexture | undefined

export function studioRelief(): THREE.DataArrayTexture {
  if (texture) return texture
  const packed = atob(bake.data)
  const buffer = new Uint8Array(packed.length)
  for (let i = 0; i < packed.length; i++) buffer[i] = packed.charCodeAt(i)
  const raw = unzlibSync(buffer)
  for (let i = 0; i < raw.length; i++) raw[i] = (raw[i] << 2) | (raw[i] >> 4)
  texture = new THREE.DataArrayTexture(raw, bake.size, bake.size, Object.keys(layers).length)
  texture.name = 'Studio architecture'
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping
  texture.generateMipmaps = true
  texture.minFilter = THREE.LinearMipmapLinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.anisotropy = 4
  texture.needsUpdate = true
  return texture
}

export function disposeStudioRelief(): void {
  texture?.dispose()
  texture = undefined
}

// Ten rows of 16 texels fit in the unused white strip above the roof
// patch. Encode both axes at the same scale to retain tangent directions.
export function finishUV(finish: StudioFinish, u: number, v: number): [number, number] {
  return [(490 + u) / 512, (353 + (layers[finish] - 4) * 16 + v) / 512]
}

const library = /* glsl */ `
  uniform highp sampler2DArray uStudioRelief;
  uniform float uStudioNight, uWindowPower;
  float roomKey(vec2 cell, float salt) {
    vec3 q = fract((cell.xyx + salt) * vec3(.1031, .1030, .0973));
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
  }
`

/** Keep the glass mask and channel normals in one sample. vMapUv in the
 * original four facade strips is in 1/32 bay units, while dedicated details
 * carry a tile ID and local coordinates from finishUV. */
const surface = /* glsl */ `
  float glazing = 0.;
  float room = 0.;
  #if defined(USE_MAP) && defined(USE_COLOR) && defined(USE_NORMALMAP_TANGENTSPACE)
    // Undo the strip transform for the relief lookup. The three surface
    // maps use only columns 448..511 of the original 512-pixel layout.
    vec2 at = vec2(vMapUv.x * .125 + .875, vMapUv.y);
    vec2 tex = at;
    float layer = -1.;
    if (at.x < .875) {
      vec2 style = step(vec2(.4375, .5), at);
      layer = style.x * 2. + style.y;
      tex = at * 32. - style * vec2(14., 16.);
      #ifdef STUDIO_STREET
        if (tex.y < 1. && layer < 3.) layer = ${layers.shop}.;
      #endif
    } else if (at.x > .9375 && at.y > .6875) {
      float row = floor((at.y * 512. - 352.) / 16.);
      layer = row + 4.;
      tex = at * 512. - vec2(490., 353. + 16. * row);
    } else if (at.x > .9375 && at.y >= .625 && at.y <= .6875) {
      layer = ${layers.roof}.;
      tex = (at - vec2(.9375, .625)) * 16.;
    }
    vec2 dx = dFdx(tex), dy = dFdy(tex);
    if (layer >= 0.) {
      vec4 tile = textureGrad(uStudioRelief, vec3(tex, layer), dx, dy);
      vec2 slope = (tile.gb - vec2(.508)) * 1.5;
      // Three derives both tangent lengths from the transformed normal-map
      // coordinates. Remove the strip's 8x horizontal scale before using
      // this frame for the square relief tiles and the view into a room.
      mat3 frame = tbn;
      #ifndef USE_TANGENT
        frame[0] *= .125;
        float scale = inversesqrt(max(1e-10, max(dot(frame[0], frame[0]), dot(frame[1], frame[1]))));
        frame[0] *= scale;
        frame[1] *= scale;
      #endif
      normal = normalize(frame * vec3(slope, sqrt(max(.08, 1. - dot(slope, slope)))));
      glazing = tile.a;
      roughnessFactor = mix(.77, .21, glazing);
      vec3 paint = diffuse * vColor.rgb;
      // Sun on limestone or red brick. Raised pale lintels catch a warm rim.
      vec3 solid = mix(paint, vec3(.76,.66,.52), smoothstep(.79,.97,tile.r)*.82);
      solid *= .21 + 1.52 * tile.r * tile.r;
      if (layer == ${layers.plex}.) solid += vec3(.036,.017,.009) * tile.r;
      if (layer == ${layers.roof}.) {
        solid = mix(vec3(.265,.246,.23), paint, .52) * tile.r * tile.r;
        solid += vec3(.42,.36,.3) * smoothstep(.73,.88,tile.r);
      }
      if (glazing > 0.) {
        vec2 panes = layer == ${layers.tower}. ? vec2(4.,2.) : vec2(layer == ${layers.office}. ? 3. : 1., 1.);
        vec2 cell = tex * panes;
        float clarity = 1. - smoothstep(.19,.86,max(length(dx*panes),length(dy*panes)));
        vec3 eye = normalize(vViewPosition);
        vec3 viewRay = eye * frame;
        // The floor behind the glass shifts relative to the frame on orbit.
        vec2 inside = fract(cell) - .115 * viewRay.xy / max(.42, viewRay.z);
        room = mix(.48,roomKey(floor(cell), studioSeed),clarity);
        float blind = clarity * smoothstep(.86 - .49 * room, .9 - .49 * room, inside.y);
        float lit = mix(.8,.55 + .45 * smoothstep(.08,.4,inside.x) * (1.-smoothstep(.9,1.,inside.x)),clarity);
        vec3 pane = mix(vec3(.046,.051,.053),vec3(.158,.144,.122), room * room);
        pane = mix(pane, vec3(.235,.192,.151), blind * smoothstep(.43,.5,room));
        if (layer == ${layers.door}.) pane = vec3(.058,.099,.124);
        vec3 reflection = inverseTransformDirection(reflect(-eye, normal), viewMatrix);
        float sky = smoothstep(-.68,.45,reflection.y + .19*(room-.5));
        float sheen = .03 + .095 * sky + .06 * pow(1.-clamp(viewRay.z,0.,1.),3.);
        float light = (.42 + tile.r) * lit;
        solid = mix(solid, pane * light, glazing);
        totalEmissiveRadiance += glazing * light *
          (vec3(.73,.82,.93) * sheen * (1. - .79*uStudioNight) +
           uWindowPower * uStudioNight * mix(.12,smoothstep(.66,.82,room),clarity) * vec3(.95,.49,.175) * (.45+blind*.38));
      }
      diffuseColor.rgb = solid;
    }
  #endif
`

export function shadeArchitecture(shader: THREE.WebGLProgramParametersWithUniforms, night: boolean,
  card = false, power: THREE.IUniform<number> = { value: 1 }): void {
  shader.uniforms.uStudioRelief = new THREE.Uniform(studioRelief())
  shader.uniforms.uStudioNight = new THREE.Uniform(night ? 1 : 0)
  shader.uniforms.uWindowPower = power
  if (!card) {
    // Hash the wall plane, so occupancy never changes partway across a pane.
    const varying = 'flat varying float vStreetSeed;\n'
    shader.vertexShader = varying + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vStreetSeed = floor(dot(position, normal) * 2. + .5);
    `)
    shader.fragmentShader = '#define STUDIO_STREET\n' + varying + shader.fragmentShader
  }
  const seed = card ? 'uBlockSeed' : 'vStreetSeed'
  shader.fragmentShader = library + shader.fragmentShader.replace('#include <normal_fragment_maps>',
    `#include <normal_fragment_maps>
      float studioSeed = ${seed};
      ${surface}`)
}
