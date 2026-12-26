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
import { BlockField, streets } from './blockField'

/** A cartridge-like raised edge, screen-printed corner pads and pixel trim.
 * The central area stays flat to protect the type's original contrast. */
export function cartridgeFace(mat: THREE.Material, w: number, h: number, dark: boolean) {
  mat.customProgramCacheKey = () => 'cartridge'
  mat.onBeforeCompile = shader => {
    shader.uniforms.uSize = new THREE.Uniform(new THREE.Vector2(w,h))
    shader.uniforms.uPlastic = new THREE.Uniform(new THREE.Color(dark ? '#77C9FE' : '#2B4795'))
    const coord = 'varying vec2 vTile;\n'
    shader.vertexShader = coord + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vTile = position.xz;`)
    shader.fragmentShader = coord + 'uniform vec2 uSize; uniform vec3 uPlastic;\n'
      + shader.fragmentShader.replace('#include <color_fragment>', `
        #include <color_fragment>
        vec2 q = floor(min(vTile, uSize-vTile)/2.);
        float d = min(q.x,q.y);
        float bevel = step(min(vTile.x,vTile.y),min(uSize.x-vTile.x,uSize.y-vTile.y));
        if (d < 1.) diffuseColor.rgb = mix(uPlastic*.28, vec3(.96), bevel);
        else if (d < 2.) diffuseColor.rgb *= .67;
        if (max(q.x,q.y) < 7. && d >= 3.) {
          diffuseColor.rgb = max(q.x,q.y) < 5. ? vec3(.88) : uPlastic;
        }
        if (q.y == 3. && q.x > 9. && q.x < 16. && mod(q.x,2.) == 0.) diffuseColor.rgb = uPlastic;
      `)
  }
}

/** The flat facets keep their own vertex colours behind the stacked
 * storage bays. The lid carries a punched three-slot vent. */
export function arcadeDrive(material: THREE.Material, lid: boolean, night: boolean) {
  material.customProgramCacheKey = () => lid ? 'pixel-vent' : 'pixel-drive'
  material.onBeforeCompile = shader => {
    const coord = 'varying vec3 vDrive;\n'
    shader.uniforms.uTrim = new THREE.Uniform(new THREE.Color(night ? '#499CDD' : '#344D85'))
    shader.vertexShader = coord + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vDrive = position;`)
    shader.fragmentShader = coord + 'uniform vec3 uTrim;\n'
      + shader.fragmentShader.replace('#include <color_fragment>', `
        #include <color_fragment>
        ${lid ? `
          vec2 p = abs(floor(vDrive.xy / 4.)+.5);
          if (p.x < 4. && (p.y < 1. || (p.y > 2. && p.y < 4.))) diffuseColor.rgb = uTrim * .37;
          if (length(p) > 9.5) diffuseColor.rgb = uTrim;` : `
          float y = abs(vDrive.y);
          float u = abs(atan(vDrive.x, vDrive.z))*46.;
          if (y > 27. || abs(y-16.)<2.) diffuseColor.rgb = uTrim;
          else if (y < 11. && u > 19.) {
            vec2 px = floor(vec2(u,vDrive.y+12.)/4.);
            diffuseColor.rgb = mod(px.x,4.) < 2. && px.y < 3. ? vec3(.16,.88,.63) : uTrim*.3;
          }`}
      `)
  }
}

const vertex = /* glsl */ `
  attribute vec4 block;
  varying vec3 vLocal;
  varying vec3 vParams;
  varying vec3 vN;
  varying vec2 vTex;
  varying vec2 vCells;
  void main() {
    vec4 p = instanceMatrix * vec4(position,1.);
    vLocal = (modelMatrix * p).xyz;
    vParams = block.xyz;
    vN = normalize(mat3(instanceMatrix) * normal);
    vTex = uv;
    vec3 d = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
    vCells = max(vec2(1.), floor(vec2(abs(normal.x) > .5 ? d.z : d.x, abs(normal.y)>.5 ? d.z : d.y) / 5.));
    gl_Position = projectionMatrix * modelViewMatrix * p;
  }
`

const fragment = /* glsl */ `
  uniform float uSeconds;
  uniform float uNight;
  uniform float uPower;
  uniform float uAlpha;
  varying vec3 vLocal;
  varying vec3 vParams;
  varying vec3 vN;
  varying vec2 vTex;
  varying vec2 vCells;
  float rand(vec2 p) {
    vec3 q = fract(p.xyx * vec3(.113,.097,.104));
    q += dot(q,q.yzx+33.33);
    return fract((q.x+q.y)*q.z);
  }
  void main() {
    vec2 cell = floor(vTex * round(vCells));
    float key = rand(cell+vParams.z);
    float face = vParams.x;
    float k = vParams.y;
    vec3 ink = vec3(.068,.073,.17);
    vec3 tint = k < .5 ? vec3(.09,.59,.82) : k < 1.5 ? vec3(.96,.32,.24) :
      k < 2.5 ? vec3(1.,.73,.21) : k < 3.5 ? vec3(.18,.76,.55) : vec3(.6,.48,.89);
    float lamp = 0.;
    float lit = .71 + .23 * vN.y + .08 * vN.z - .11 * vN.x;
    vec3 c = tint;
    if (face < .5) {
      c = mix(vec3(.31,.61,.48),vec3(.45,.73,.48),step(.8,key));
      if (vN.y < .5) c = mix(vec3(.56,.33,.26),vec3(.8,.55,.31), step(.62,key));
    } else if (face < 1.5) {
      c = mix(vec3(.99,.87,.68),tint,.35);
      vec2 pane = mod(cell,vec2(4.,5.));
      if (pane.x > .5 && pane.x < 2.5 && pane.y > .5 && pane.y < 4. && vN.y<.5) {
        float room = rand(floor(cell/vec2(4.,5.))+vParams.z);
        bool on = uPower > .5 && room > .47 + .09*sin(floor(uSeconds*.64)*.83+room*3.);
        c = on ? mix(vec3(1.,.83,.49),vec3(1.55,1.28,.52),uNight) : ink;
        lamp = on ? .5 : 0.;
        if (pane.y == 1.) c *= .57;
      }
    } else if (face < 2.5) {
      c = tint * (.9 + .12*mod(cell.x+step(.5,mod(cell.y,2.)),2.));
      if (cell.y < 1. && vN.y < .5) c *= .48;
    } else if (face < 3.5) {
      float phase = rand(vec2(cell.y, vParams.z));
      c = mix(vec3(.11,.54,.72),vec3(.15,.59,.77),step(.78,key));
      float wave = mod(cell.x + floor(uSeconds*2.) + floor(phase*82.),47.);
      if (wave < 4. && phase > .43) c = vec3(.52,.81,.92);
    } else if (face < 4.5) {
      c = k < .5 ? vec3(.41,.23,.25) : tint * (.84 + .26*step(.4,key));
    } else if (face < 5.5) {
      c = vec3(.31,.33,.44);
      if (vN.y > .5 && cell.y == floor(.5*round(vCells.y)) && mod(cell.x,7.)<4.) c = vec3(.99,.82,.46);
    } else {
      c = vec3(1.5,1.28,.74);
      lamp = .72 * uPower;
      c = mix(ink,c,uPower);
    }
    c *= lit * mix(vec3(1.),vec3(.54,.61,.81)+lamp,uNight);
    float fog = smoothstep(1650.,3700.,length(cameraPosition - vLocal));
    c = mix(c, mix(vec3(.55,.74,.86),vec3(.09,.1,.24),uNight), .35*fog);
    // a display-space palette, for a stage that works in linear light
    gl_FragColor = vec4(pow(c,vec3(2.2)),uAlpha);
  }
`

/** Leave room for the breakaway tiles between the board and the first lane. */
export const ARCADE_VERGE = 48

/** Canal houses, stepped trees and lamp posts. No per-window geometry or
 * textures and no additional picking targets among the loose edge tiles. */
export function arcadeTown(w: number, h: number, seed: number, night: boolean, clock: THREE.IUniform<number>, power = { value: 1 }) {
  const field = new BlockField()
  let state = seed >>> 0
  const roll = () => (state = (Math.imul(1664525,state)+1013904223) >>> 0) / 4294967296
  for (const { x,z,yaw,span } of streets(w + 2 * ARCADE_VERGE, h + 2 * ARCADE_VERGE)) {
    field.street(x,z,yaw)
    // The sidewalk falls away below the fractured rim. The canal is a
    // continuous loop, with one corner owned by each street.
    field.box(0,-36,35 + ARCADE_VERGE / 2,span,40,100 + ARCADE_VERGE,0,0,roll())
    field.box(38,-23,-38,span+76,24,76,5,0,roll())
    field.box(56,-33,-132,span+264,20,112,3,0,roll())
    field.box(0,-14,-73,span+140,8,6,2,4,roll())
    for (let row=0; row<3; row++) {
      const inset = 188 + row * 174
      const len = span + 2*inset
      const count = Math.min(27, Math.max(3,Math.floor(len/138)))
      const step = len/count
      field.box(87,-45,-inset-87,len+174,70,174,0,0,roll())
      field.box(87,-10,-inset-150,len+174,3,38,5,0,roll())
      for (let i=0; i<count; i++) {
        const u = -len/2 + (i+.5)*step + Math.floor(roll()*5-2)*4
        const v = -inset-80 + Math.floor(roll()*5-2)*5
        const color = Math.floor(roll()*5)
        const key = roll()
        const size = 55+Math.floor(key*4)*10
        const height = 25*(1+Math.floor(roll()*(row+2)))
        const add = (dx: number, y: number, dz: number, a: number,b: number,c: number, face: number, tint=color) =>
          field.box(u+dx,y-10,v+dz,a,b,c,face,tint,key)
        if (key > .17) {
          add(0,height/2,0,size,height,65,1)
          add(0,height+4,0,size+10,8,75,2)
          if (key > .57) {
            for (let j=0; j<3; j++) add(0,height+12+j*9,0,size-6-j*16,9,59-j*16,2)
          } else {
            add(-11,height+13,4,20,10,22,1)
            add(12,height+19,0,5,23,5,4,0)
            add(12,height+32,0,6,5,6,6)
          }
          add(0,10,34,12,20,5,2,4)
          add(0,21,39,24,5,14,2)
        }
        const bridge = row === 0 && i%4 === 1 && Math.abs(u) < span/2-38
        const tx = key > .17 ? -size/2-9 : bridge ? -44 : 0
        const leaves = key < .22 ? 1 : 3
        add(tx,14,41,10,28,10,4,0)
        add(tx,32,41,35,25,35,4,leaves)
        add(tx,49,41,24,12,24,4,leaves)
        if (row !== 0) continue
        add(33,14,62,4,28,4,4,0)
        add(33,30,62,9,9,9,6)
        if (bridge) {
          const crossing = -v - 132
          add(0,1,crossing,40,5,135,2,2)
          for (const side of [-18,18]) add(side,7,crossing,5,10,135,2,1)
        }
      }
    }
  }
  const mesh = field.mesh(new THREE.ShaderMaterial({
    name: 'Pixel canal', uniforms: { uSeconds: clock, uPower: power, uNight: { value: night ? 1 : 0 }, uAlpha: { value: 1 } },
    vertexShader: vertex, fragmentShader: fragment,
  }))
  mesh.name = 'arcade-town'
  return mesh
}
