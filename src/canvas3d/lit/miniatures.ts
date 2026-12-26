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
import type { TrayFinish } from './trayFinish'
import { miniatureMesh } from '../decor/miniatureMesh'
import { dressPlanting } from '../decor/foliage'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'

const streetTree = miniatureMesh('streetTree')
const trimDial = miniatureMesh('dial')
const patchBay = miniatureMesh('patchBay')
const box = new THREE.BoxGeometry()
const display = new THREE.PlaneGeometry()
const wheel = new THREE.CylinderGeometry(.5, .5, 1, 16)
const cap = new THREE.CylinderGeometry(.5, .5, 1, 10)
const hedge = miniatureMesh('hedge')
const rounded = new RoundedBoxGeometry(1, 1, 1, 1, .09)
type RoadStation = { x: number; z: number; nx: number; nz: number }

/** Bake the small props into one opaque draw. display.z is the instrument type, display.w
 * the channel or phase. Only the display materials need a clock. */
class Miniatures {
  private pos: number[] = []
  private normals: number[] = []
  private colors: number[] = []
  private leafUV?: number[]
  private controls?: number[]
  private index: number[] = []
  private origin = new THREE.Matrix4()
  private tint = new THREE.Color()
  private v = new THREE.Vector3()
  private matrix = new THREE.Matrix4()
  private normalMatrix = new THREE.Matrix3()

  private readonly power: THREE.IUniform<number>

  constructor(time?: THREE.IUniform<number>, power = { value: 1 }) {
    this.power = power
    this.time = time
    if (time) this.controls = []
  }

  private readonly time?: THREE.IUniform<number>

  face(x: number, z: number, yaw: number, scale = 1) {
    this.origin.makeRotationY(yaw).scale(this.v.setScalar(scale)).setPosition(x, 0, z)
  }

  piece(shape: THREE.BufferGeometry, x: number, y: number, z: number, w: number, h: number, d: number,
    color: number, pitch = 0, channel = 0, phase = 0) {
    const m = this.matrix.makeRotationX(pitch).scale(this.v.set(w, h, d))
      .setPosition(x, y, z).premultiply(this.origin)
    const nm = this.normalMatrix.getNormalMatrix(m)
    const { position, normal, uv, color: paint } = shape.attributes
    const tint = this.tint.setHex(color)
    const first = this.pos.length / 3
    if ((shape === streetTree || shape === hedge) && !this.leafUV) this.leafUV = new Array(first * 2).fill(0)
    const v = this.v
    for (let i = 0; i < position.count; i++) {
      v.fromBufferAttribute(position, i).applyMatrix4(m)
      this.pos.push(v.x, v.y, v.z)
      v.fromBufferAttribute(normal, i).applyNormalMatrix(nm)
      this.normals.push(v.x, v.y, v.z)
      if (paint) this.colors.push(tint.r * paint.getX(i), tint.g * paint.getY(i), tint.b * paint.getZ(i))
      else this.colors.push(tint.r, tint.g, tint.b)
      this.leafUV?.push(uv?.getX(i) ?? 0, uv?.getY(i) ?? 0)
      this.controls?.push(uv?.getX(i) ?? 0, uv?.getY(i) ?? 0, channel, phase)
    }
    if (shape.index) for (const i of shape.index.array) this.index.push(i + first)
    else for (let i = 0; i < position.count; i++) this.index.push(i + first)
  }

  roadStrip(loop: RoadStation[], y: number, from: number, to: number, color: number) {
    const first = this.pos.length / 3
    this.tint.setHex(color)
    for (let i = 0; i < loop.length; i++) {
      const { x, z, nx, nz } = loop[i]
      this.pos.push(x + from * nx, y, z + from * nz, x + to * nx, y, z + to * nz)
      this.normals.push(0, 1, 0, 0, 1, 0)
      this.colors.push(...this.tint, ...this.tint)
      const a = first + i * 2
      const b = first + ((i + 1) % loop.length) * 2
      this.index.push(a, a + 1, b, b, a + 1, b + 1)
    }
  }

  finish() {
    const { time, power } = this
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3))
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3))
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3))
    if (this.leafUV) g.setAttribute('uv', new THREE.Float32BufferAttribute(this.leafUV, 2))
    g.setIndex(this.index)
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: time ? .45 : .83, metalness: time ? .33 : .04 })
    if (time && this.controls) {
      g.setAttribute('display', new THREE.Float32BufferAttribute(this.controls, 4))
      m.onBeforeCompile = shader => {
        shader.uniforms.uDisplayTime = time
        shader.uniforms.uDisplayPower = power
        shader.vertexShader = 'attribute vec4 display; varying vec4 vDisplay;\n' + shader.vertexShader.replace(
          '#include <begin_vertex>', '#include <begin_vertex>\nvDisplay = display;')
        shader.fragmentShader = 'uniform float uDisplayTime, uDisplayPower; varying vec4 vDisplay;\n' + shader.fragmentShader.replace(
          '#include <emissivemap_fragment>', displayShader)
      }
      m.customProgramCacheKey = () => 'instrument-display-4'
    }
    const mesh = new THREE.Mesh(g, m)
    mesh.castShadow = mesh.receiveShadow = true
    return mesh
  }
}

const displayShader = /* glsl */ `
  #include <emissivemap_fragment>
  if (vDisplay.z > .5) {
    vec2 p = vDisplay.xy;
    float t = uDisplayTime + vDisplay.w;
    vec3 phosphor = diffuseColor.rgb;
    float led = smoothstep(.0, .3, sin(t * 2.) + .7);
    vec3 amber = vec3(1., .46, .075);
    if (vDisplay.z > 4.5) {
      // Backlit moving-coil meter. Derivative widths keep fine ticks from
      // turning into a second, flickering needle in the distance.
      vec2 d = (p - vec2(.5, .07)) * vec2(1.5, 1.);
      float radius = length(d);
      float angle = atan(d.x, d.y);
      float aa = max(.01, fwidth(radius));
      float span = 1. - smoothstep(.94, .94 + aa, abs(angle));
      float arc = (1. - smoothstep(.016, .016 + aa, abs(radius - .70))) * span;
      float ticks = step(.2, cos(angle * 30.)) * (1. - smoothstep(.035,.12,aa));
      arc += ticks * span * step(.72, radius) * step(radius, .81);
      float arm = .46 * sin(t * 2.3) + .17 * sin(t * 6.6) + .12;
      float needle = 1. - smoothstep(.012, .012 + aa, abs(d.x*cos(arm)-d.y*sin(arm)));
      needle *= 1. - smoothstep(.68,.68+aa,radius);
      phosphor = mix(vec3(.96,.66,.29), angle > .54 ? vec3(.94,.06,.01) : vec3(.025), min(1.,arc));
      phosphor = mix(phosphor, vec3(.075,.018,.008), max(needle,1.-smoothstep(.07,.07+aa,radius)));
      led = .73;
    } else if (vDisplay.z > 3.5) {
      // Scan down the rows of short data blocks, each with its own level bar.
      float row = floor(p.y * 7.);
      float level = .5 + .32 * sin(row * 5.7 + t * .45);
      float bar = step(.59, p.x) * step(p.x, .59 + .38 * level);
      float bits = step(.48, fract((floor(p.x * 31.) + row * 7.) * .716));
      float data = step(p.x,.5) * (.32 + .68 * bits) * step(.28, fract(p.x * 31.));
      led = step(.45, fract(p.y * 7.)) * (data + bar);
      if (row == floor(mod(t * 1.35, 7.))) phosphor = amber;
    } else if (vDisplay.z > 2.5) {
      // Oscilloscope. Soften a trace by its projected width at distant zooms.
      vec2 grid = abs(fract(p * vec2(12., 6.)) - .5);
      float trace = p.y - .52 - .21 * sin(p.x * 13. + t * 2.) - .11 * sin(p.x * 36. - t * 3.);
      float beam = 1. - smoothstep(.012, .021 + fwidth(trace), abs(trace));
      float scan = fract(t * .29 - p.x);
      led = .075 * step(.43,max(grid.x,grid.y)) + beam * (.68 + .8 * exp(-scan * 4.));
      if (scan < .014) { phosphor = amber; led = .72; }
    } else if (vDisplay.z > 1.5) {
      vec2 cell = p * vec2(16., 10.);
      float x = floor(cell.x);
      float level = 5. + 1.8 * sin(x * 1.7 + t * 2.) + 2.4 * sin(.63 * x - t);
      led = step(floor(cell.y), level) * step(.2, fract(cell.x)) * step(.24, fract(cell.y));
      if (cell.y > 6.) phosphor = amber;
    }
    totalEmissiveRadiance += phosphor * (led * 1.45 + .02) * uDisplayPower;
    diffuseColor.rgb *= .045;
  }
`

const INK = 0x36313a
const ALLOY = 0xbfb3a4
const GRAPHITE = 0x6a5a54
const TEAL = 0x38f9dc
const AMBER = 0xffbc52
const RED = 0xcc4643
const STEREO_METER = 6
const FAN_RACK = 7

function knob(m: Miniatures, x: number, z: number, size: number, pale: boolean) {
  m.piece(cap, x, 16.7, z, size, 4, size, INK)
  m.piece(wheel, x, 21, z, size * .86, 7, size * .86, pale ? ALLOY : GRAPHITE)
  m.piece(cap, x, 24.7, z, size * .71, .8, size * .71, pale ? GRAPHITE : INK)
  m.piece(box, x, 25.3, z + size * .21, 1.1, .5, size * .26, 0xffecba)
}

function faders(m: Miniatures, x: number, z: number, width: number, seed: number) {
  const count = Math.max(3, Math.min(7, Math.floor(width / 12)))
  const pitch = width / count
  for (let j = 0; j < count; j++) {
    const cx = x + (j + .5 - count / 2) * pitch
    const slide = z + 6 * Math.sin(j * 3.7 + seed)
    m.piece(box, cx, 15.1, z, 2.8, .8, 20, INK)
    m.piece(box, cx, 17, slide, pitch * .75, 4, 6, j === 1 ? RED : ALLOY, .16)
    m.piece(box, cx, 19.1, slide, pitch * .52, .4, 1.2, INK)
  }
}

function monitor(m: Miniatures, x: number, w: number, kind: number, seed: number) {
  const tall = kind === 3
  const pitch = tall ? -.25 : kind === STEREO_METER ? -.4 : -.17
  const height = tall ? 74 : kind === 2 ? 63 : kind === FAN_RACK ? 58 : 53
  const y = height / 2 + 12
  const z = tall ? 11 : 9
  const bezel = w - 10
  const pane = bezel * (tall ? .72 : .85)
  const center = x - (bezel - pane) / 2 + 7
  const part = (cx: number, rise: number, offset: number, width: number, h: number, depth: number,
    tint: number, channel = 0, phase = seed) => {
    m.piece(channel ? display : box, cx,
      y + rise * Math.cos(pitch) - offset * Math.sin(pitch),
      z + rise * Math.sin(pitch) + offset * Math.cos(pitch),
      width, h, depth, tint, pitch, channel, phase)
  }
  m.piece(rounded, x, y, z, bezel, height, 13, tall ? 0x473d41 : INK, pitch)
  if (kind === STEREO_METER) {
    part(x, 0, 6.6, bezel - 4, height - 5, 1, 0xab8257)
    for (const side of [-1, 1]) {
      const cx = x + side * bezel * .236
      part(cx, 1, 7.5, bezel * .435, height - 12, 2, 0x1e161b)
      part(cx, 1, 8.6, bezel * .39, height - 18, 1, AMBER, 5, seed + side * .27)
    }
    return
  }
  if (kind === FAN_RACK) {
    for (let i = -2; i <= 2; i++) {
      const cx = x + i * bezel * .182
      part(cx, 0, 7, bezel * .16, 46, 3, i % 2 ? GRAPHITE : ALLOY)
      part(cx, 0, 8.7, bezel * .122, 39, 1, 0x1a1821)
      for (let row = 0; row < 7; row++) {
        const tint = i === 0 ? TEAL : i === 2 ? 0xc374ff : GRAPHITE
        part(cx, row * 5 - 15, 9.6, bezel * .099, 2.7, 1.4, tint,
          tint === GRAPHITE ? 0 : 1, seed + i + row * .32)
      }
    }
    return
  }
  part(center, 0, 6.6, pane, height - 10, 1, ALLOY)
  part(center, 0, 7.3, pane - 3, height - 13, 1, 0x0f191d)
  part(center, 0, 8, pane - 10, height - 21, 1, kind === 4 ? AMBER : TEAL, kind)
  if (tall) {
    const cx = (center + pane / 2 + x + bezel / 2) / 2
    const width = Math.min(19, bezel - pane - 10)
    for (let j = 0; j < 5; j++) part(cx, 23 - j * 5, 6.8, width, 2.2, 1, INK)
    for (let j = 0; j < 2; j++) part(cx, -9 - j * 12, 9, width * .7, 7, 7, j ? RED : ALLOY)
  }
}

function meter(m: Miniatures, x: number, z: number, width: number, phase: number) {
  m.piece(box, x, 15.1, z, width, .8, 15, INK)
  for (let j = 0; j < 12; j++) {
    const tint = j < 6 ? TEAL : j < 9 ? AMBER : 0xfb4671
    m.piece(box, x + (j - 5.5) * width / 13, 15.7, z, width / 17, .5, 10, tint, 0, 1, .26 * j + phase)
  }
}

/** Kinds 0–1 are sliders and LEDs, 2–4 are displays and 5 is a patch bay. */
function instrument(m: Miniatures, x: number, width: number, kind: number, seed: number) {
  const high = kind >= 2 && kind !== 5
  const deep = high ? 48 : kind === 5 ? 29 : 35
  m.piece(rounded, x, 6, deep / 2, width, 12, deep, INK)
  m.piece(rounded, x, 13, deep / 2, width - 2, 4, deep - 2, kind === 0 ? 0x89766b : GRAPHITE)
  // Recessed grille below the control plate.
  m.piece(box, x, 12, deep / 2, width - 1, 1.4, deep - 1, 0xc69663)
  m.piece(box, x, 7, deep, width * .78, 6.5, .8, GRAPHITE)
  for (let j = -4; j <= 4; j++) m.piece(display, x + j * width * .08, 7, deep + .52, width * .052, 4.5, 1, 0x211c24)
  if (high) monitor(m, x, width, kind, seed)
  const z = high ? 35 : deep * .5
  if (kind === 5) m.piece(patchBay, x - width * .12, 15, z, width / 127, 1, 1, 0xffffff)
  else if (kind === 1 || kind === FAN_RACK) meter(m, x - width * .14, z, width * .54, seed)
  else if (!high || kind === 4 || kind === STEREO_METER) faders(m, x - width * .14, z, width * .55, seed)
  else {
    const n = Math.min(7, Math.floor(width / 20))
    for (let j = 0; j < n; j++) {
      const px = x - width * .4 + j * 13
      m.piece(box, px, 16, z, 11, 3, 13, INK)
      m.piece(box, px, 18.5, z, 10, 4, 11, j === 0 ? RED : j === 3 ? GRAPHITE : ALLOY, j % 3 ? .22 : -.22)
    }
  }
  const scale = kind === 0 ? 1 : .74
  m.piece(trimDial, x + width * .35, 15, z, scale, 1, scale, 0xffffff)
  if (kind !== 0 && kind !== 5) knob(m, x + width * .21, z, 13, false)
}

/** A single hardware mesh per tray. Furniture screws and side mouldings
 * are modelled in profile so the bevel catches light at low camera angles.
 * Leave the street and instruments free when they occupy the apron. */
export function trayHardware(w: number, h: number, depth: number, variant: TrayFinish, apron: boolean) {
  const metal = {
    wood: 0xe3b666, 'paper-grid': 0x97b2ba, museum: 0xb9c8d4, clay: 0xe0a279, console: 0xa48f76,
  }[variant]
  const shade = {
    wood: 0x42291e, 'paper-grid': 0x344b55, museum: 0x495766, clay: 0x7c3d29, console: 0x292432,
  }[variant]
  const m = new Miniatures()
  const run = (length: number) => {
    const span = length - 68
    if (span < 17) return
    m.piece(box, 0, -depth*.78, 0, span, 2.4, 1.5, shade)
    m.piece(box, 0, -depth*.66, -.6, span, 1.35, 1.35, metal)
    if (apron) return
    const screws = Math.max(2,Math.min(9, Math.ceil(span/250)))
    for (let i=0; i<screws; i++) {
      const x = (i/(screws-1) - .5) * (span-12)
      m.piece(wheel,x,.66,9,8,1.6,8,shade)
      m.piece(wheel,x,1.72,9,6.7,1.1,6.7,metal)
      m.piece(box,x,2.34,9,4.7,.25,1.15,shade)
    }
    if (span < 155) return
    if (variant === 'paper-grid') {
      for (const dir of [-1,1]) {
        const x = span * dir * .27
        m.piece(rounded,x,1.75,6,46,3.5,21,metal)
        m.piece(rounded,x,4,-2,43,7.6,7.6,shade)
        m.piece(box,x,3.6,9,32,.7,1.3,shade)
      }
    } else if (variant === 'console') {
      for (let j=0; j<17; j++) m.piece(box,(j-8)*6,-depth*.31,-.61,3,depth*.38,1.4,shade)
    } else {
      for (const dir of [-1,1]) {
        const x = (span/2 - 20)*dir
        m.piece(box, x, -depth*.45, -.55, 23, depth*.69, 1.8, metal)
        m.piece(wheel, x, -depth*.45, -1.6, 5, 1.1, 5, shade, Math.PI/2)
      }
    }
  }
  m.face(w/2,0,0)
  run(w)
  m.face(w/2,h,Math.PI)
  run(w)
  m.face(0,h/2,Math.PI/2)
  run(h)
  m.face(w,h/2,-Math.PI/2)
  run(h)
  const mesh = m.finish()
  mesh.name = 'tray-hardware'
  mesh.material.metalness = .57
  mesh.material.roughness = .33
  return mesh
}

/** Positive z faces the board interior. Keep the tall displays off the near edges. */
export function instrumentRail(w: number, h: number, time: THREE.IUniform<number>, power?: THREE.IUniform<number>) {
  const m = new Miniatures(time, power)
  const strip = (span: number, rear: boolean, side: number) => {
    const count = Math.min(4, Math.max(1, Math.floor((span - 100) / 207)))
    const width = Math.min(188, (span - 110) / count - 12)
    if (width < 112) return
    for (let i = 0; i < count; i++) {
      const x = (i - (count - 1) / 2) * (width + 12)
      const kind = rear ? [3, 0, 2, 4][(i + side) % 4] : [0, 1, 5][(i + side) % 3]
      instrument(m, x, width, kind, i * 1.39 + side)
    }
  }
  m.face(w / 2, 5, 0)
  strip(w, true, 0)
  m.face(7, h / 2, Math.PI / 2)
  strip(h, true, 2)
  m.face(w / 2, h - 6, Math.PI)
  strip(w, false, 1)
  m.face(w - 7, h / 2, -Math.PI / 2)
  strip(h, false, 3)
  return m.finish()
}

/** Larger instruments sit on the desk, beyond the board and its focal plane.
 * Keep the foreground low so the controls never hide a nearby card. */
export function deskHardware(w: number, h: number, time: THREE.IUniform<number>, gap = 0, power?: THREE.IUniform<number>) {
  const m = new Miniatures(time, power)
  for (const [x, z, yaw, span, variant] of [
    [w / 2, -183 - gap, 0, w, FAN_RACK],
    [-160 - gap, h / 2, Math.PI / 2, h, STEREO_METER],
    [w / 2, h + 141 + gap, Math.PI, w, 0],
    [w + 149 + gap, h / 2, -Math.PI / 2, h, 1],
  ]) {
    const n = span < 610 || variant > 1 ? 1 : 2
    const scale = Math.min(1.64, (span - 28) / (n * 172))
    m.face(x, z, yaw, scale)
    for (let i = 0; i < n; i++) {
      const offset = (i - (n - 1) / 2) * span * .54 / scale
      instrument(m, offset, 157, i ? 5 : variant, 3.5 * variant + i)
      m.piece(rounded, offset, -.6, variant > 1 ? 24 : 16, 162, 2, variant > 1 ? 52 : 39, 0x201c27)
    }
  }
  return m.finish()
}

/** Small drafting station for the empty workbench. Tools from a selected
 * pack replace this group because their placement owns the desk annulus. */
export function draftingTools(w: number, h: number) {
  const m = new Miniatures()
  const rule = miniatureMesh('rule')
  m.face(w * .7, h + 43, .106, 1.48)
  m.piece(rule, 0, 0, 0, 1, 1, 1, 0xffffff)
  m.face(w * .17, -45, 1.49)
  for (const [x, color] of [[-15, 0xe8b950], [0, 0x6f8c86], [14, 0xc6613c]]) {
    m.piece(cap, x, 4.2, 0, 7.8, 124, 7.8, color, Math.PI / 2)
    m.piece(cap, x, 4.2, -60, 8.2, 10, 8.2, ALLOY, Math.PI / 2)
  }
  // Sketchpad at the left edge with brass wire binding.
  m.face(-58, h * .46, -.074)
  m.piece(rounded, 0, 5, 0, 88, 10, 134, 0x593e30)
  m.piece(rounded, 0, 10.2, 0, 84, 6, 131, 0xffe6bf)
  m.piece(rounded, 0, 14, 0, 88, 2, 133, 0x315356)
  m.piece(box, -3, 15.25, -25, 51, .8, 20, 0xd1b890)
  for (let j = 0; j < 3; j++) m.piece(box, -8, 15.8, -29 + 4 * j, 28 - 6 * j, .36, 1.6, GRAPHITE)
  for (let j = 0; j < 13; j++) m.piece(cap, -42, 14, j * 9 - 54, 4, 12, 4, 0xbf9553, Math.PI / 2)
  return m.finish()
}

export function drumHousing(r: number, h: number, neon: boolean, time: THREE.IUniform<number>) {
  const m = new Miniatures(time)
  for (let i = 0; i < 4; i++) {
    const y = 5 + (h - 10) * i / 3
    m.piece(wheel, 0, y, 0, r * 2 + 3, 3, r * 2 + 3, neon ? ALLOY : 0xd7c0aa)
    m.piece(wheel, 0, y - 2, 0, r * 2 + 2, 1.3, r * 2 + 2, INK)
  }
  for (let i = 0; i < 40; i++) {
    const yaw = i * Math.PI / 20
    m.face(r * Math.sin(yaw), r * Math.cos(yaw), yaw)
    if (i < 3 || i > 37) continue
    m.piece(box, 0, h / 2, 0, neon ? 2 : 2.6, h - 9, 2.5, neon ? GRAPHITE : 0xd4bfa4)
    if (i % 2 === 0) m.piece(box, 3.4, h - 10, .3, 3.4, 2, 1, neon ? 0x31ffec : 0xffb060, 0, 1, i * 1.3)
  }
  m.face(0, 0, 0)
  m.piece(wheel, 0, h + .5, 0, r * 1.36, 1, r * 1.36, neon ? INK : 0x9f8569)
  m.piece(wheel, 0, h + 1.3, 0, r * 1.26, 1, r * 1.26, neon ? 0x413a46 : 0xe1cdb5)
  for (let i = -2; i <= 2; i++) m.piece(box, 0, h + 2, i * 6, 30 - 3 * Math.abs(i), 1, 2.8, neon ? 0x40e5e0 : 0x766458, 0, neon ? 1 : 0, i)
  return m.finish()
}

const ROAD = 0x6b6765
const WALK = 0xc7b8a6
const TRACK_INSET = 20

function circuit(w: number, h: number) {
  const path = new THREE.Path()
  const s = TRACK_INSET
  const r = 25
  const q = Math.PI / 2
  path.moveTo(s + r, s)
  path.lineTo(w - s - r, s)
  path.absarc(w - s - r, s + r, r, -q, 0)
  path.lineTo(w - s, h - s - r)
  path.absarc(w - s - r, h - s - r, r, 0, q)
  path.lineTo(s + r, h - s)
  path.absarc(s + r, h - s - r, r, q, 2 * q)
  path.lineTo(s, s + r)
  path.absarc(s + r, s + r, r, 2 * q, 3 * q)
  return path
}

/** The path is a circuit with four tangent arcs. Sample each corner in
 * its own parameter space so a long straight cannot consume the turns. */
function pave(m: Miniatures, path: THREE.Path) {
  const loop: RoadStation[] = []
  for (const curve of path.curves) {
    if (!(curve instanceof THREE.EllipseCurve)) continue
    for (let i = 0; i <= 12; i++) {
      const p = curve.getPoint(i / 12)
      loop.push({ x: p.x, z: p.y, nx: (curve.aX - p.x) / curve.xRadius, nz: (curve.aY - p.y) / curve.yRadius })
    }
  }
  m.roadStrip(loop, .24, -8.4, 8.4, ROAD)
  m.roadStrip(loop, .31, -7, -6.5, 0xe2bf7b)
  m.roadStrip(loop, .44, -10, -8.4, WALK)
  m.roadStrip(loop, .44, 8.4, 10, WALK)
  m.roadStrip(loop, .28, 10, 18, 0xb9a793)
}

function bench(m: Miniatures, x: number) {
  m.piece(box, x, .5, 22, 20, 1, 13, WALK)
  for (const dx of [-5, 5]) m.piece(box, x + dx, 2.3, 22, 1.2, 4.6, 5, GRAPHITE)
  for (const dz of [-1.8, 0, 1.8]) m.piece(box, x, 4.8, 22 + dz, 15, .85, 1.5, 0x985b34)
  m.piece(box, x, 6.7, 24.1, 15, 3, 1, 0xb87846, .16)
}

function lamp(m: Miniatures, x: number) {
  m.piece(box, x, 2.25, 13, 2, 4.5, 2, GRAPHITE)
  m.piece(box, x, 11.5, 13, .8, 23, .8, INK)
  m.piece(box, x, 23.4, 8, .9, .95, 11, INK, .1)
  m.piece(box, x, 23.9, 3, 2.9, 1.3, 5, GRAPHITE)
  m.piece(box, x, 22.9, 3, 2.5, 1.1, 4.5, 0xffd493)
}

function planting(m: Miniatures, x: number, z: number, green: number, height: number, random: () => number) {
  const radius = .84 + .26 * random()
  m.piece(streetTree, x, 2.4, z, radius, (height + 14) / 29, radius, green)
}

function plantStrip(m: Miniatures, length: number, side: number, bare: boolean) {
  let seed = 711 + 31 * side
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const n = Math.max(1, Math.min(9, Math.floor((length - 100) / 108)))
  const spacing = (length - 100) / n
  const crossing = n >= 2 ? (n % 2) * spacing * (side % 2 ? .5 : -.5) : null
  if (crossing !== null) {
    for (let i = -2; i <= 2; i++) {
      m.piece(display, crossing + i * 3.8, .34, 0, 2.4, 12, 1, 0xede5d4, -Math.PI / 2)
    }
    if (!bare) for (const sign of [-1, 1]) {
      m.piece(box, crossing + sign * 11, 2.4, 12, 1.4, 4.8, 1.4, GRAPHITE)
      m.piece(box, crossing + sign * 11, 4.6, 12, 1.6, .95, 1.6, 0xe7b262)
    }
  }
  const markings = Math.min(58, Math.floor((length - 96) / 20))
  for (let i = 0; i < markings; i++) {
    const x = (i - (markings - 1) / 2) * (length - 96) / markings
    if (crossing !== null && Math.abs(x - crossing) < 16) continue
    m.piece(display, x, .33, 6, 6.5, .7, 1, 0xe1d8c7, -Math.PI / 2)
    m.piece(display, x, .36, 14, .5, 8, 1, 0x8f8276, -Math.PI / 2)
  }

  if (bare) return
  for (let i = 0; i < n; i++) {
    const x = (i - (n - 1) / 2) * spacing + (random() - .5) * 13
    const kind = (i + side) % 3
    const width = [58, 30, 45][kind]
    m.piece(box, x, 1.1, 22, width, 2.2, 13, WALK)
    m.piece(box, x, 2.3, 22, width - 2, .45, 11, 0x636337)
    const count = [3, 1, 2][kind]
    for (let j = 0; j < count; j++) {
      const px = x + (j - (count - 1) / 2) * 18
      const green = [0x536925, 0x657530, 0x8c903b, 0x395127][Math.floor(random() * 4)]
      planting(m, px, 20.5 + random() * 3, green, 9 + 9 * random(), random)
      m.piece(hedge, px - 5, 2.35, 23, .98, .98, .98, 0x718235)
    }
    if (kind === 1) bench(m, x - 25)
    if (kind === 2) m.piece(box, x + 29, 3, 22, 5, 6, 5, GRAPHITE)
    if (kind !== 2 || i === 0) lamp(m, x + width / 2 + 4)
  }
}

/** `bare` leaves the paving and its markings: no trees, benches, lamps or cars. */
export function avenue(w: number, h: number, bare = false) {
  const m = new Miniatures()
  const path = circuit(w, h)
  const total = path.getLength()
  pave(m, path)
  m.face(w / 2, TRACK_INSET, 0)
  plantStrip(m, w, 0, bare)
  m.face(TRACK_INSET, h / 2, Math.PI / 2)
  plantStrip(m, h, 1, bare)
  m.face(w - TRACK_INSET, h / 2, -Math.PI / 2)
  plantStrip(m, h, 2, bare)
  m.face(w / 2, h - TRACK_INSET, Math.PI)
  plantStrip(m, w, 3, bare)
  const streets = m.finish()
  dressPlanting(streets.material)
  const car = new Miniatures()
  car.piece(box, 0, .4, 0, 18, .2, 8.6, 0x302c29)
  car.piece(rounded, 0, 3.1, 0, 17, 4, 7.6, 0xffddaf)
  car.piece(rounded, -1, 5.6, 0, 11, 3.6, 7.1, 0x233039)
  car.piece(rounded, -1, 7.2, 0, 10.5, 1, 7.3, 0xffddaf)
  car.piece(box, -1, 5.5, 0, .65, 3.4, 7.3, 0xc7aa95)
  for (const sign of [-1, 1]) {
    car.piece(box, 8.5, 3.6, sign * 2.5, .3, 1.3, 1.6, 0xfffcdb)
    car.piece(box, -8.5, 3.3, sign * 2.5, .3, 1.5, 1.6, 0xfa3022)
    for (const x of [-5, 5]) {
      car.piece(cap, x, 1.9, sign * 3.55, 3.4, 1.3, 3.4, INK, Math.PI / 2)
      car.piece(cap, x, 1.9, sign * 4.21, 1.7, .25, 1.7, ALLOY, Math.PI / 2)
    }
  }
  const model = car.finish()
  const count = bare ? 0 : Math.min(14, Math.max(4, Math.ceil(total / 310)))
  const cars = new THREE.InstancedMesh(model.geometry, model.material, count)
  const matrix = new THREE.Matrix4()
  const a = new THREE.Vector2()
  const b = new THREE.Vector2()
  const paint = [0xfbf1e5, 0xff673e, 0x86aeb2, 0x516474, 0xffbf54]
  const sizes = [new THREE.Vector3(1, 1, 1), new THREE.Vector3(.88, 1, .9), new THREE.Vector3(1.1, 1.22, 1.04)]
  for (let i = 0; i < count; i++) cars.setColorAt(i, new THREE.Color(paint[i % paint.length]))
  cars.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
  cars.boundingSphere = new THREE.Sphere(new THREE.Vector3(w / 2, 0, h / 2), Math.hypot(w / 2, h / 2))
  cars.receiveShadow = true
  cars.visible = !bare
  // The dark contact plate moves with the car. Casting into the static
  // directional shadow map would leave a shadow behind after it moved.
  cars.castShadow = false
  const advance = (seconds: number) => {
    for (let i = 0; i < count; i++) {
      const t = ((i + .34 + .14 * Math.sin(i * 4)) / count + seconds * 32 / total) % 1
      // CurvePath.getPoint already walks arc length across child curves.
      path.getPoint(t, a)
      path.getPoint((t + 1 / total) % 1, b)
      matrix.makeRotationY(-Math.atan2(b.y - a.y, b.x - a.x)).scale(sizes[i % sizes.length]).setPosition(a.x, .05, a.y)
      cars.setMatrixAt(i, matrix)
    }
    cars.instanceMatrix.needsUpdate = true
  }
  advance(0)
  return { streets, cars, advance }
}
