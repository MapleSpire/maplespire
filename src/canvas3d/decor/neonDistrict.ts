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

const vertex = /* glsl */ `
  attribute vec4 block;
  varying vec4 vBlock;
  varying vec3 vNormalW;
  varying vec2 vUv;
  varying vec2 vSize;
  varying vec3 vStreet;
  void main() {
    vBlock = block;
    vNormalW = normalize(mat3(instanceMatrix) * normal);
    vUv = uv;
    vec3 extent = vec3(length(instanceMatrix[0].xyz),length(instanceMatrix[1].xyz),length(instanceMatrix[2].xyz));
    vSize = vec2(abs(normal.x) > .5 ? extent.z : extent.x, abs(normal.y) > .5 ? extent.z : extent.y);
    vec4 p = instanceMatrix * vec4(position,1.);
    // A cutaway on the camera side keeps a low orbit clear of the towers.
    // Every piece in a street shares a setback and a street normal.
    vec3 eye = normalize(cameraPosition - modelMatrix[3].xyz);
    float facing = dot(eye, normalize(instanceMatrix[2].xyz));
    if (block.w > 0.) p.y *= mix(.21, 1., smoothstep(-.52,.12,facing));
    vStreet = p.xyz;
    gl_Position = projectionMatrix * modelViewMatrix * p;
  }
`

const fragment = /* glsl */ `
  varying vec4 vBlock;
  varying vec3 vNormalW;
  varying vec2 vUv;
  varying vec2 vSize;
  varying vec3 vStreet;
  uniform float uSeconds;
  uniform float uNight;
  uniform float uPower;
  uniform float uAlpha;
  float hash(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * vec3(.1031,.1079,.1313));
    q += dot(q, q.yzx + 33.33);
    return fract((q.x+q.y)*q.z);
  }
  float band(float t, float width, float aa) {
    return 1. - smoothstep(width, width+aa,abs(t));
  }
  void main() {
    float face = vBlock.x;
    float seed = vBlock.z;
    vec3 neon = vBlock.y < .5 ? vec3(.015,1.2,1.85) : vBlock.y < 1.5 ? vec3(2.1,.027,.38) :
      vBlock.y < 2.5 ? vec3(1.9,.59,.052) : vec3(.42,.17,2.);
    neon *= mix(.76,1.15,uNight) * uPower;
    // On a grazing face an MSAA pixel centre can be outside the triangle.
    // Extrapolated UVs turn the edge falloff into exponential gain and
    // overflow the half-float bloom chain across neighbouring tiles.
    vec2 faceUV = clamp(vUv, 0., 1.);
    vec2 p = faceUV * vSize;
    vec2 rim = min(vSize-p,p);
    float edge = min(rim.x,rim.y);
    float up = max(0.,vNormalW.y);
    float light = .26 + .56 * up + .22 * max(0.,dot(vNormalW, vec3(.6,.4,-.78)));
    vec3 steel = mix(vec3(.22,.27,.37),vec3(.034,.043,.094),uNight);
    vec3 c = steel * light * (.7+.7*seed);
    vec2 aa = max(fwidth(p),vec2(.1));
    float filterWidth = max(aa.x,aa.y);
    if (face < 1.5) {
      vec2 tile = p / vec2(7.,9.);
      vec2 inside = abs(fract(tile)-.5);
      float detail = 1.-smoothstep(2.,10.,filterWidth);
      float k = hash(floor(tile)+seed);
      float panes = (1. - smoothstep(.24,.4,inside.x)) * (1. - smoothstep(.14,.3,inside.y));
      float lit = smoothstep(.67,.86,k + .07*sin(uSeconds*.63+k*61.));
      float louvers = smoothstep(.34,.46,inside.y) * detail;
      c *= 1. - louvers*.58;
      if (face > .5 && up < .5) {
        c += (neon*.25+vec3(.17,.11,.092)*uPower)*mix(.045,lit*panes,detail);
        c += neon * .08 * exp(-rim.x*.13);
      } else if (up > .5) {
        c *= .9 + detail * (.14*k-.37*step(.455, max(inside.x,inside.y)));
        c += neon * .17 * exp(-edge*.18);
      }
      c += vec3(.12,.18,.28)*band(edge,.25,filterWidth*.26);
    } else if (face < 2.5) {
      c = neon * (.49 + .12 * sin(seed*11.+uSeconds)) + mix(steel * light, vec3(.09), uPower);
      if (up > .5 && min(vSize.x,vSize.y) > 9.) {
        c = steel * (.66 + .14 * seed) + neon * .11 * exp(-edge * .38);
      }
    } else if (face < 3.5) {
      // Light boxes. A slatted setting sun, chevrons and a stack of
      // geometric monograms are drawn analytically at any resolution.
      vec2 q = faceUV-.5;
      float beam = fract(q.y*3. + uSeconds*.14);
      float scan = .79 + .21 * cos(p.y * 3.14) * (1.-smoothstep(.4,1.6,aa.y));
      float mark;
      if (seed < .25) {
        vec2 signUv = vec2(q.x, q.y * 1.45);
        float spiral = length(signUv);
        mark = band(spiral-.29,.025,.015) + band(spiral-.15,.04,.012);
        mark *= step(.0,signUv.x) + step(signUv.x,-.07);
      } else if (seed < .56) {
        float sun = 1.-smoothstep(.33,.37,length((q-vec2(0.,.13))*vec2(1.2,1.67)));
        float slats = smoothstep(.1,.23,fract(q.y*17.));
        mark = sun * max(slats,smoothstep(.0,.18,q.y));
        mark += .8 * band(abs(q.x)*.44+q.y+.353,.016,.016);
      } else if (seed < .8) {
        vec2 a = vec2(q.x, fract(q.y*3.)-.5);
        float ring = band(max(abs(a.x),abs(a.y))-.28,.035,.016);
        float slash = band(a.x+a.y,.047,.03)*step(abs(a.x),.23);
        mark = max(ring,slash);
      } else {
        mark = band(fract((q.y - .65*abs(q.x)) * 4. + uSeconds*.22)-.5,.12,.036)
             * (1. - step(.34,abs(q.x)));
      }
      c = (neon * (.092 + .084*beam + .68*mark) + vec3(.23)*mark*uPower) * scan + (1.-uPower)*steel*.4;
      c += neon*.7*band(edge,1.,.5*filterWidth);
    } else if (face < 4.5) {
      float travel = mod(p.x - uSeconds * 64. + seed * 290., 335.);
      float train = 1. - smoothstep(34.,36.,travel);
      c += neon * (.21 + train * (.57 + .61 * step(.35,fract(travel*.16))));
      c += vec3(uPower)*band(travel-33.,1.,filterWidth);
    } else if (face > 5.5) {
      vec2 grid = p / 13.;
      vec2 seam = abs(fract(grid) - .5);
      float tile = hash(floor(grid));
      c = steel * (.32+.12*tile);
      c *= .9 + .17 * step(max(seam.x,seam.y),.46);
      c += neon * .08 * smoothstep(.24,.85, tile) * exp(-rim.y*.05);
      c += neon * .14 * band(rim.y-11.,1.,aa.y*.5);
    } else {
      // Pools of reflected colour and broken lane dividers on the viaduct.
      float t = p.y / vSize.y;
      c = steel * .36 + neon * .075 * pow(abs(sin(p.x*.048)),5.) * (.5+t);
      c += vec3(.5,.39,.19) * band(p.y - .5*vSize.y,.6,.5*aa.y) * step(.45,fract(p.x*.046));
      c += neon*.56*band(rim.y-2.,.55,.45*aa.y);
    }
    // Keep the moonlit edges and window relief when the signs go dark.
    c += (1.-uPower) * steel * (.28+.26*light);
    float haze = smoothstep(230.,1080.,vBlock.w);
    c = mix(c, mix(vec3(.37,.46,.62),vec3(.043,.019,.084),uNight), haze*.79);
    gl_FragColor = vec4(c,uAlpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`

/** At low angles the camera sees past the last row of towers. A single
 * ground plane continues the road grid out to the haze, using the same
 * switch as the signs. Fade subpixel details before they can shimmer. */
/** `far` is the colour the streets dissolve into. */
export function neonGround(span: number, dark: boolean, power: THREE.IUniform<number>, far: THREE.IUniform<THREE.Color>) {
  const material = new THREE.ShaderMaterial({
    name: 'District horizon',
    uniforms: { uPower: power, uSpan: { value: span }, uAlpha: { value: 1 }, uNight: { value: Number(dark) }, uFar: far },
    vertexShader: /* glsl */ `
      varying vec2 vGround;
      varying float vDepth;
      void main() {
        vGround = position.xy;
        vec4 p = modelViewMatrix * vec4(position, 1.);
        vDepth = -p.z;
        gl_Position = projectionMatrix * p;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uAlpha, uNight, uPower, uSpan;
      uniform vec3 uFar;
      varying vec2 vGround;
      varying float vDepth;
      void main() {
        vec2 uv = vGround / vec2(162.,118.);
        vec2 cell = floor(uv);
        vec2 p = abs(fract(uv) - .5);
        vec2 aa = max(vec2(.0001),fwidth(uv));
        float detail = 1. - smoothstep(.09,.47,max(aa.x,aa.y));
        float seed = fract(dot(mod(cell,37.),vec2(.637,.357)));
        float edge = max(p.x,p.y);
        float street = smoothstep(.36,.46,edge);
        vec3 base = mix(vec3(.19,.25,.36),vec3(.031,.042,.098),uNight);
        vec3 tile = base * (.85 + .45*seed - .56*street);
        vec3 light = mix(vec3(.036,.36,.81),vec3(.64,.05,.32),step(.74,seed));
        float road = 1. - smoothstep(.003,.003+max(aa.x,aa.y),abs(edge-.442));
        tile += light * uPower * (.32 * road + .06 * street);
        vec3 c = mix(mix(base,tile,detail),uFar,smoothstep(1.1,4.,vDepth / uSpan));
        gl_FragColor = vec4(c,uAlpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  })
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(span * 12, span * 12), material)
  ground.rotation.x = -Math.PI / 2
  return ground
}

/** Rows of stepped towers, aerials, light boxes and an elevated express line.
 * One draw and one clock, including all animated signage and rail traffic. */
export function neonDistrict(w: number, h: number, seed: number, dark: boolean, time: THREE.IUniform<number>, power = { value: 1 }) {
  const field = new BlockField()
  let state = seed >>> 0
  const roll = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296
  for (const { x, z, yaw, span } of streets(w, h)) {
    field.street(x,z,yaw)
    const accent = Math.floor(roll()*4)
    // One station at the clockwise end of each side. Both tracks meet
    // inside its canopy and the roadway below wraps the corner once.
    const run = span + 58
    const hub = span/2+42
    field.box(41.5,2,-45,span+83,3,76,5,accent,roll())
    field.box(hub,12,-42,13,22,13,0,accent,roll())
    field.box(hub,21,-42,28,7,28,1,accent,roll())
    field.box(hub,26,-42,22,6,22,1,accent,roll())
    field.box(hub,30,-42,28,2,28,2,accent,roll())
    field.box(hub,33,-42,16,4,16,0,accent,roll())
    field.box(0,20,-42,run,4,17,0,accent,roll())
    field.box(0,23,-33,run,3,1.4,4,accent,roll())
    field.box(0,23,-51,run,2,1.4,4,(accent+1)%4,roll())
    const spacing = Math.max(78, run / 72)
    for (let i = -run/2 + spacing/2; i < run/2; i += spacing) field.box(i,11,-42,6,18,9,0,accent,roll())
    for (let row = 0; row < 5; row++) {
      const offset = 83 + row*159
      field.box(79.5,1,-offset-79.5,span + 2*offset+159,2,159,6,accent,roll())
      const width = span + 2 * offset
      const count = Math.min(24, Math.max(3, Math.floor(width/(row < 2 ? 110 : 160))))
      const pitch = width/count
      for (let i = 0; i < count; i++) {
        const u = -width/2+(i+.5)*pitch
        const v = -offset-69-(roll()-.5)*24
        const key = roll()
        const ink = Math.floor(roll()*4)
        const bw = Math.min(pitch * (.56 + roll()*.31), 129)
        const depth = 65+roll()*39
        const top = 34 + (offset+52) * (.22 + Math.pow(roll(), 1.5) * (row === 0 ? .97 : 1.4))
        const add = (a: number, b: number, c: number, dx: number, dy: number, dz: number, type: number, color = ink) =>
          field.box(u+a,b,v+c,dx,dy,dz,type,color,type === 3 ? (key-.31)/.69 : key,offset)
        add(0,top*.38,0,bw,top*.76,depth,1)
        const taper = .46 + key*.47
        const axis = bw*(taper-1)*.43
        add(axis,top*.875,0,bw*taper,top*.25,depth*.78,1)
        add(0,top*.75,0,bw+3,3.3,depth+3,key > .68 ? 2 : 0)
        add(axis,top,0,bw*taper+1,2.4,depth*.8,key < .43 ? 2 : 0)
        add(bw*.48,top*.41,0,7,top*.82,depth*.48,0)
        add(bw*.514,top*.41,depth*.25,2,top*.81,2.4,2)
        if (row >= 3) continue
        add(0,4,0,bw+7,4,depth+7,0)
        if (key > .52) {
          add(axis,top+6,-9,bw*.42,11,depth*.32,0)
          add(axis,top+24,-9,2.2,33,2.2,0)
          add(axis,top+42,-9,2.9,3,2.9,2,1)
          add(axis+7,top+20,-9,1.6,22,1.6,0)
          add(-bw*.45,top*.38,depth*.5,2,top*.73,2,2)
        } else {
          for (let j=0; j<3; j++) add(axis,top+4,j*14-14,bw*.31,6,10,0)
          add(0,top*.58,0,bw+1,2,depth+1,2)
        }
        if (key > .31) {
          const signW = Math.min(bw*.55,top*.29)
          const sx = key > .68 ? -bw*.26 : bw*.19
          add(sx,top*.43,depth*.5+2,signW+3,top*.45,5,0)
          add(sx,top*.43,depth*.5+5,signW,top*.41,1.4,3,(ink+1)%4)
        } else {
          add(0,top*.44,depth*.5, bw*.87,top*.37,9,1)
          add(0,top*.61,depth*.5+5,bw*.87,2,1,2)
        }
        if (i+1<count && key > .53) {
          add(pitch*.5,32,0,pitch,12,19,0)
          add(pitch*.5,32,10,pitch,2,1,2)
        }
      }
    }
  }
  const mesh = field.mesh(new THREE.ShaderMaterial({
    name: 'Electric district',
    uniforms: { uSeconds: time, uPower: power, uNight: { value: dark ? 1 : 0 }, uAlpha: { value: 1 } },
    vertexShader: vertex, fragmentShader: fragment,
  }))
  mesh.name = 'neon-district'
  return mesh
}
