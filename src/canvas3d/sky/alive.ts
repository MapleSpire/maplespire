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
import { streetUniforms, wetSurface } from './neon/wetStreet'
import { finish, finishNames, lamps, skyPalette, type DistrictLook, type Finish } from './paints'

/**
 * The one material of the district. Every window, roof and tree remembers
 * where it stands (mesher.ts), so the vertex shader can assemble the city,
 * lift the floors under the pointer or pass a wave of light through the
 * blocks without a draw call per piece. Paints are tables in uniforms: a new
 * theme crosses the board as a front between two tables.
 */

const paintCount = finishNames.length
/** Texels per node: offset + hover, then strength. */
const NODE_TEXELS = 2
const NODES_PER_ROW = 128
/** Rise of a roof right under the pointer, in units. The windows below it
 * rise by 0.2 to 0.44; the name on the roof follows (SkyWorld.lift). */
export const ROOF_NEAR = 0.32

const vertexHead = /* glsl */ `
uniform bool uReflecting;
uniform float uBuild;
uniform vec4 uPulse, uCursor;
uniform vec4 uBoard; // centre, size of a unit of the landscape, of the buildings
uniform vec2 uStorey; // height of a floor, gap that opens between two
uniform highp sampler2D tNodes;
uniform vec3 uFrom[${paintCount}], uTo[${paintCount}];
uniform vec2 uGlow[${paintCount}];
attribute vec4 aPiece, aMeta;
varying vec3 vPlace;
varying vec2 vShine;
varying float vSeed, vStrength, vHover, vGround, vGloss;
varying vec3 vBefore, vAfter;
vec4 nodeData(int which) {
  int node = int(aMeta.y + 0.5);
  return texelFetch(tNodes, ivec2((node % ${NODES_PER_ROW}) * ${NODE_TEXELS} + which, node / ${NODES_PER_ROW}), 0);
}
vec2 pieceTurn(float a, vec2 p) {
  float c = cos(a), s = sin(a);
  return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
}
void movePiece(inout vec3 p, inout vec3 n) {
  vec4 node = nodeData(0);
  vec3 pivot = aPiece.xyz;
  float seed = aPiece.w;
  vec2 plan = (pivot.xz + node.xz - uBoard.xy) / uBoard.z;
  float reach = length(plan);
  if (seed < 0.0) {
    // The board itself surfaces from the clouds first.
    p += node.xyz;
    p.y -= (1.0 - smoothstep(0.0, 0.34, uBuild)) * 7.0 * uBoard.z;
    return;
  }
  float tall = pivot.y / uBoard.w;
  float delay = 0.2 + 0.034 * reach + 0.075 * clamp(tall, 0.0, 3.4) + 0.1 * fract(seed * 13.71);
  float t = clamp((uBuild - delay) / 0.24, 0.0, 1.0) - 1.0;
  float e = 1.0 + 2.35 * t * t * t + 1.35 * t * t;
  float d = (reach - uPulse.x) / (0.75 + uPulse.x * 0.03);
  float hop = exp(-d * d) * uPulse.z;
  // A roof carries lettering: it hops straight up, with the name on it.
  float level = mod(aMeta.w, 100.0), roof = step(100.0, aMeta.w);
  float near = 0.0;
  vec2 away = (pivot.xz + node.xz - uCursor.xy) / uBoard.w;
  if (uCursor.z > 0.0 && tall > 0.02) near = exp(-dot(away, away) * 0.62) * uCursor.z;
  // The glass core neither grows nor rises: it would close over its windows.
  float still = max(roof, float(int(aMeta.x + 0.5) == ${finish.glass}));
  float size = max(e, 0.0) * (1.0 + near * 0.1 * (1.0 - still));
  if (aMeta.z > 0.5) {
    float inside = 1.0 - smoothstep(uPulse.x - 1.5, uPulse.x, reach);
    float k = aMeta.z < 1.5 ? inside : 1.0 - inside;
    size *= k * (1.0 + 0.55 * sin(k * 3.14159));
  }
  float angle = (1.0 - e) * (fract(seed * 7.13) - 0.5) * 5.0 + hop * (fract(seed * 5.3) - 0.5) * 1.3 * (1.0 - roof);
  p = (p - pivot) * size;
  p.xz = pieceTurn(angle, p.xz);
  n.xz = pieceTurn(angle, n.xz);
  p += pivot + node.xyz;
  float lift = (1.0 - e) * (4.2 + 4.0 * fract(seed * 3.77));
  lift += hop * mix(0.45 + 0.65 * fract(seed * 9.1), 0.8, roof) * smoothstep(-0.2, 0.06, tall);
  lift += near * mix((0.2 + 0.24 * fract(seed * 4.9)) * (1.0 - still), ${ROOF_NEAR}, roof);
  p.y += lift * uBoard.w + node.w * level * uStorey.y;
}
`

const fragmentHead = /* glsl */ `
uniform float uTime;
uniform vec4 uPulse, uMist, uRimLight, uLamp, uBoard;
uniform vec3 uFlash, uGridFrom, uGridTo, uQuiet;
uniform vec2 uNight, uGrid, uNeon;
varying vec3 vPlace;
varying vec2 vShine;
varying float vSeed, vStrength, vHover, vGround, vGloss;
varying vec3 vBefore, vAfter;
${wetSurface}
float gridLine(vec2 p, float pitch, float width) {
  vec2 q = p / pitch, w = fwidth(q);
  vec2 a = abs(fract(q - 0.5) - 0.5) / max(w * width, 1e-5);
  // lines closer than a few pixels melt into the ground
  return (1.0 - min(min(a.x, a.y), 1.0)) * (1.0 - smoothstep(0.12, 0.34, max(w.x, w.y)));
}
`

export function createAlive(street = streetUniforms()) {
  const shared = {
    ...street,
    uNeon: { value: new THREE.Vector2() },
    uTime: { value: 0 }, uBuild: { value: 2 },
    uPulse: { value: new THREE.Vector4(1e4, 1, 0, 0) },
    uCursor: { value: new THREE.Vector4() },
    uMist: { value: new THREE.Vector4(1, 1, 1, 0) },
    uRimLight: { value: new THREE.Vector4(1, 1, 1, 0) },
    uNight: { value: new THREE.Vector2() },
    uLamp: { value: new THREE.Vector4(1, 0.43, 0.12, 0.62) },
    uFlash: { value: new THREE.Color(0xffb060) },
    uSignal: { value: 1 },
    uJoin: { value: 1 },
    uBoard: { value: new THREE.Vector4(0, 0, 1, 1) },
    uStorey: { value: new THREE.Vector2(1, 0) },
    tNodes: { value: null as THREE.DataTexture | null },
    uFrom: { value: finishNames.map(() => new THREE.Color()) },
    uTo: { value: finishNames.map(() => new THREE.Color()) },
    uGlow: { value: finishNames.map((name) => new THREE.Vector2(...(lamps[name] ?? [0, 1]))) },
    uGridFrom: { value: new THREE.Color() }, uGridTo: { value: new THREE.Color() },
    // the paint a dimmed shape fades to
    uQuiet: { value: new THREE.Color() },
    // strength of the main lines and of the full pitch
    uGrid: { value: new THREE.Vector2(1, 0) },
  }

  function attach(shader: THREE.WebGLProgramParametersWithUniforms) {
    Object.assign(shader.uniforms, shared)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${vertexHead}`)
      .replace('#include <begin_vertex>', /* glsl */ `#include <begin_vertex>
        vec3 pieceNormal = vec3(0.0, 1.0, 0.0);
        movePiece(transformed, pieceNormal);
        int pieceFinish = int(aMeta.x + 0.5);
        vBefore = uFrom[pieceFinish];
        vAfter = uTo[pieceFinish];
        vShine = uGlow[pieceFinish];
        vSeed = aPiece.w;
        vStrength = aMeta.y > 0.5 ? nodeData(1).x : 1.0;
        vHover = aMeta.y > 0.5 ? nodeData(0).w : 0.0;
        vGround = float(pieceFinish == ${finish.ground});
        vGloss = pieceFinish == ${finish.street} ? 1.22 : pieceFinish == ${finish.garden} ? .32 : .9 * vGround;
        // Flatten non-luminous triangles in the mirror. In particular the
        // board and its glowing seam must not hide the lamps above them.
        if (uReflecting && (vShine.x == 0. || pieceFinish == ${finish.seam})) transformed = vec3(0.);
        vec3 piecePlace = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vPlace = vec3((piecePlace.xz - uBoard.xy) / uBoard.z, piecePlace.y / (piecePlace.y < 0.0 ? uBoard.z : uBoard.w)).xzy;`)
  }

  const material = new THREE.MeshLambertMaterial({ name: 'sky-district' })
  material.onBeforeCompile = (shader) => {
    attach(shader)
    shader.vertexShader = shader.vertexShader.replace('#include <beginnormal_vertex>', /* glsl */ `#include <beginnormal_vertex>
      vec3 pieceProbe = position;
      movePiece(pieceProbe, objectNormal);`)
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${fragmentHead}`)
      .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
        float aliveSwept = 1.0 - smoothstep(uPulse.x - uPulse.y, uPulse.x, length(vPlace.xz));
        diffuseColor.rgb = mix(vBefore, vAfter, aliveSwept);
        if (vGround > 0.5 && uGrid.x + uGrid.y > 0.0) {
          vec2 q = vPlace.xz * uBoard.z + uBoard.xy;
          float line = max(gridLine(q, 100.0, 1.5) * uGrid.x, gridLine(q, 20.0, 1.0) * uGrid.y);
          diffuseColor.rgb = mix(diffuseColor.rgb, mix(uGridFrom, uGridTo, aliveSwept), line);
        }
        diffuseColor.rgb = mix(uQuiet, diffuseColor.rgb, vStrength);`)
      .replace('#include <emissivemap_fragment>', /* glsl */ `#include <emissivemap_fragment>
        float aliveNight = mix(uNight.x, uNight.y, aliveSwept);
        float aliveClock = floor(uTime * 0.045 + vSeed * 9.0);
        float aliveOn = step(fract(vSeed * 91.7 + aliveClock * 0.377), vShine.y);
        vec3 aliveLamp = mix(diffuseColor.rgb, uLamp.rgb, uLamp.w);
        totalEmissiveRadiance += aliveLamp * vShine.x * aliveOn * aliveNight * vStrength;
        // Light spills out between the floors that part.
        totalEmissiveRadiance += aliveLamp * vHover * 0.3 * step(0.001, vShine.x);`)
      .replace('#include <opaque_fragment>', /* glsl */ `
        outgoingLight *= mix(1.0, 0.68 + 0.32 * smoothstep(0.02, 0.62, vPlace.y), step(0.021, vPlace.y) * step(0.0, vSeed));
        float aliveEdge = pow(1.0 - abs(dot(normal, normalize(vViewPosition))), 3.0);
        outgoingLight += uRimLight.rgb * aliveEdge * uRimLight.w;
        float wetness = uWet.z * mix(uNeon.x, uNeon.y, aliveSwept);
        if (vGloss > 0. && wetness > .001) {
          vec3 reflected = wetSurface(outgoingLight, dot(normal, normalize(vViewPosition)), vGloss, 1. - aliveNight);
          outgoingLight = mix(outgoingLight, reflected, wetness);
        }
        float aliveRing = exp(-abs(length(vPlace.xz) - uPulse.x) / (0.16 + uPulse.x * 0.02)) * uPulse.z;
        outgoingLight += uFlash * aliveRing * 2.4;
        outgoingLight = mix(outgoingLight, uMist.rgb, uMist.w * smoothstep(0.1, -1.5, vPlace.y));
        #include <opaque_fragment>
        // What sinks into the clouds dissolves there.
        gl_FragColor *= mix(1.0, smoothstep(-4.8, -2.0, vPlace.y), step(0.001, uMist.w));`)
  }
  material.customProgramCacheKey = () => 'sky-district'

  // Shadows have to follow the same moves.
  const depth = new THREE.MeshDepthMaterial()
  depth.onBeforeCompile = attach
  depth.customProgramCacheKey = () => 'sky-district-depth'

  function wear(look: DistrictLook, own: Partial<Record<Finish, string>> = {}) {
    const before = skyPalette(look.from, look.fromDark).finishes
    const after = skyPalette(look.to, look.toDark).finishes
    const roofs = skyPalette(look.lettering, look.dark).finishes
    finishNames.forEach((name, i) => {
      // The editor rebuilds labels immediately, even if another wave is
      // queued. Keep their backing and ink together on both sides of it.
      const fixed = own[name] ?? (name === 'roof' || name === 'guest' || name === 'api' ? roofs[name] : undefined)
      shared.uFrom.value[i].set(fixed ?? before[name])
      shared.uTo.value[i].set(fixed ?? after[name])
    })
    shared.uGridFrom.value.set(own.grid ?? before.grid)
    shared.uGridTo.value.set(own.grid ?? after.grid)
    shared.uQuiet.value.set(own.ground ?? after.ground)
  }

  return {
    shared, material, depth, wear,
    dispose() {
      material.dispose()
      depth.dispose()
      shared.tNodes.value?.dispose()
    },
  }
}
export type Alive = ReturnType<typeof createAlive>

/** Position, hover and strength of every shape, read by the vertex shader:
 * dragging or dimming a shape writes a few floats and rebuilds nothing. */
export class NodeTable {
  readonly texture: THREE.DataTexture
  private data: Float32Array
  constructor(count: number) {
    const rows = Math.max(1, Math.ceil((count + 1) / NODES_PER_ROW))
    this.data = new Float32Array(NODES_PER_ROW * NODE_TEXELS * rows * 4)
    this.texture = new THREE.DataTexture(this.data, NODES_PER_ROW * NODE_TEXELS, rows, THREE.RGBAFormat, THREE.FloatType)
    this.texture.needsUpdate = true
  }
  private at(node: number): number {
    return node * NODE_TEXELS * 4
  }
  place(node: number, x: number, y: number, z: number): void {
    const i = this.at(node)
    if (this.data[i] === Math.fround(x) && this.data[i + 1] === Math.fround(y) && this.data[i + 2] === Math.fround(z)) return
    this.data[i] = x
    this.data[i + 1] = y
    this.data[i + 2] = z
    this.texture.needsUpdate = true
  }
  hover(node: number, value: number): void {
    this.data[this.at(node) + 3] = value
    this.texture.needsUpdate = true
  }
  strength(node: number, value: number): void {
    this.data[this.at(node) + 4] = value
    this.texture.needsUpdate = true
  }
}
