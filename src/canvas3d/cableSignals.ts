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
import type { ResolvedConnectionAnimation } from '../skins/connectionAnimation'
import { motionTime, signalOpacity, signalPhase, TRAIL_COUNT, TRAIL_STEP, type ConnectionMotion } from '../themes/connectionMotion'
import type { ConnectionHighlightStyle } from '../types'

export type SignalStyle = Exclude<ConnectionHighlightStyle, 'none'>

export interface SignalRoute {
  /** The run of the cable, layer-local. */
  line: readonly { x: number; y: number; z: number }[]
  phase: number
  index?: number
  colors?: ResolvedConnectionAnimation
  /** Thickness of the cable: every effect is sized after it. */
  radius: number
  strength: number
  /** Colour of the cable; the hottest parts of an effect leave it. */
  color: string
}

type Shape = 'pixel' | 'pearl' | 'bolt' | 'beam' | 'ring' | 'spark'

/** Most pieces one cable needs, and what they are made of. */
const KIT: Record<SignalStyle, { shape: Shape; pieces: number }> = {
  'traveling-dot': { shape: 'pearl', pieces: TRAIL_COUNT + 1 },
  'gradient-flow': { shape: 'pearl', pieces: 22 },
  lightning: { shape: 'bolt', pieces: 16 },
  pulse: { shape: 'ring', pieces: 4 },
  sparkle: { shape: 'spark', pieces: 14 },
  'energy-beam': { shape: 'beam', pieces: 16 },
  'neon-dash': { shape: 'bolt', pieces: 24 },
  strands: { shape: 'bolt', pieces: 36 },
  electric: { shape: 'bolt', pieces: 28 },
}
/** Pieces of a whole diagram: past it, each cable gets fewer of them. */
export const SIGNAL_BUDGET = 6000

/** Pace of a signal, world px per second: long routes are a little faster. */
const pace = (length: number) => 74 + length * 0.12

function shapeOf(shape: Shape): THREE.BufferGeometry {
  if (shape === 'pixel') return new THREE.BoxGeometry(2, 2, 2)
  if (shape === 'pearl') return new THREE.SphereGeometry(1, 12, 8)
  if (shape === 'ring') return new THREE.TorusGeometry(1, 0.1, 5, 24)
  if (shape === 'spark') return new THREE.OctahedronGeometry(1)
  // rods of length 1 along y: plain ends that join into a beam, or soft ones
  if (shape === 'beam') return new THREE.CylinderGeometry(1, 1, 1.04, 9)
  return new THREE.LatheGeometry([[0, -0.52], [0.7, -0.5], [1, -0.44], [1, 0.44], [0.7, 0.5], [0, 0.52]].map(([x, y]) => new THREE.Vector2(x, y)), 6)
}

/** Steady noise in 0..1. */
function dice(a: number, b: number): number {
  const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453
  return s - Math.floor(s)
}
const clamp = (v: number) => Math.min(1, Math.max(0, v))
const ease = (v: number) => {
  const t = clamp(v)
  return t * t * (3 - 2 * t)
}

/** Even steps along a cable: at each, the point, the side and the top. */
interface Track {
  route: SignalRoute
  total: number
  step: number
  steps: number
  frame: Float32Array
  cool: THREE.Color
  hot: THREE.Color
  strands?: THREE.Color[]
}

function trackOf(route: SignalRoute, style: SignalStyle, hot: string): Track | null {
  const { line } = route
  const reach = [0]
  for (let i = 1; i < line.length; i++) {
    reach[i] = reach[i - 1] + Math.hypot(line[i].x - line[i - 1].x, line[i].y - line[i - 1].y, line[i].z - line[i - 1].z)
  }
  const total = reach[reach.length - 1]
  if (!(total > 1)) return null
  const steps = Math.min(128, Math.max(2, Math.ceil(total / 7)))
  const frame = new Float32Array((steps + 1) * 9)
  for (let k = 0, i = 1; k <= steps; k++) {
    const d = (total * k) / steps
    while (i < line.length - 1 && reach[i] < d) i++
    const a = line[i - 1], b = line[i], span = Math.max(1e-6, reach[i] - reach[i - 1]), t = clamp((d - reach[i - 1]) / span)
    const ax = (b.x - a.x) / span, ay = (b.y - a.y) / span, az = (b.z - a.z) / span
    const flat = Math.hypot(ax, az)
    const sx = flat > 1e-4 ? -az / flat : 1, sz = flat > 1e-4 ? ax / flat : 0
    // top = side x along
    frame.set([a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t, sx, 0, sz, -sz * ay, sz * ax - sx * az, sx * ay], k * 9)
  }
  const { colors } = route
  const base = style === 'electric' ? colors?.electric : colors?.color
  return {
    route, total, step: total / steps, steps, frame,
    cool: new THREE.Color(base ?? route.color),
    hot: new THREE.Color(colors?.highlight ?? hot),
    strands: style === 'strands' ? colors?.strands.map(css => new THREE.Color(css)) : undefined,
  }
}

/** The signals that travel along the cables, one look per animation style.
 * All of them are solid shapes around the cable, drawn in a single call for
 * the whole diagram. */
export class CableSignals {
  readonly mesh: THREE.InstancedMesh<THREE.BufferGeometry, THREE.ShaderMaterial>
  private tracks: Track[] = []
  private style: SignalStyle = 'traveling-dot'
  private shapes = new Map<Shape, THREE.BufferGeometry>()
  private motion?: ConnectionMotion
  private hot = new THREE.Color()
  private n = 0
  /** The moment the pieces were last laid out for. */
  private shown = -1
  /** Set by at(): point, side and top of the cable, seven units apart at most. */
  private f = new Float64Array(9)
  private cool = this.hot

  /** `composed`: the frame goes through a stack that maps the tones itself. */
  constructor(power: THREE.IUniform<number>, capacity: number, composed: boolean) {
    const material = new THREE.ShaderMaterial({
      name: 'cable-signals',
      uniforms: { uPower: power, uMarker: { value: 0 }, uRim: { value: new THREE.Color() } },
      vertexShader: /* glsl */ `
        varying vec3 vTint;
        varying vec3 vNormalView;
        varying vec3 vLocal;
        void main() {
          vNormalView = normalMatrix * normal;
          vLocal = position;
          vec4 p = vec4(position, 1.0);
          vTint = vec3(1.0);
          #ifdef USE_INSTANCING
            p = instanceMatrix * p;
          #endif
          #ifdef USE_INSTANCING_COLOR
            vTint = instanceColor;
          #endif
          gl_Position = projectionMatrix * modelViewMatrix * p;
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vTint;
        varying vec3 vNormalView;
        varying vec3 vLocal;
        uniform float uPower;
        uniform float uMarker;
        uniform vec3 uRim;
        void main() {
          vec3 color = vTint * uPower;
          if (uMarker > 1.5) {
            vec3 a = abs(vLocal);
            float edge = max(min(a.x, a.y), min(max(a.x, a.y), a.z));
            color = mix(color, uRim, smoothstep(0.74, 0.86, edge));
          } else if (uMarker > 0.5) {
            vec3 n = normalize(vNormalView);
            color *= 0.65 + 0.35 * max(0.0, n.z);
            color = mix(color, uRim, 1.0 - smoothstep(0.36, 0.55, n.z));
            color += vec3(1.0, 0.98, 0.78) * smoothstep(0.93, 0.99, dot(n, normalize(vec3(-0.32, 0.42, 1.0))));
          }
          gl_FragColor = vec4(color, 1.0);
          ${composed ? '' : '#include <tonemapping_fragment>\n#include <colorspace_fragment>'}
        }`,
    })
    const room = Math.max(1, capacity)
    this.mesh = new THREE.InstancedMesh(this.shape('pearl'), material, room)
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(room * 3), 3)
    this.mesh.name = 'cable-signals'
    // The signals outlive the builds of the board. Thrown away with one, their
    // program was linked again inside the next frame, for up to 270 ms.
    this.mesh.userData.sharedAsset = true
    this.mesh.frustumCulled = false
    this.mesh.count = 0
  }

  /** Room for `routes` cables in any style. */
  static room(routes: number): number {
    return Math.min(Math.max(SIGNAL_BUDGET, routes), Math.ceil(routes * 1.5) * KIT.strands.pieces)
  }

  get power(): THREE.IUniform<number> {
    return this.mesh.material.uniforms.uPower
  }

  get capacity(): number {
    return this.mesh.instanceMatrix.count
  }

  get count(): number {
    return this.tracks.length
  }

  private shape(shape: Shape): THREE.BufferGeometry {
    let geometry = this.shapes.get(shape)
    if (!geometry) this.shapes.set(shape, (geometry = shapeOf(shape)))
    return geometry
  }

  /** `hot`: colour of the brightest parts. */
  follow(routes: readonly SignalRoute[], hot: string, style: SignalStyle, motion?: ConnectionMotion): void {
    this.motion = motion
    const marker = style === 'traveling-dot' && motion
    const uniforms = this.mesh.material.uniforms
    uniforms.uMarker.value = marker ? marker.steps ? 2 : 1 : 0
    uniforms.uRim.value.set(motion?.rim ?? '#ffffff')
    this.style = style
    this.shown = -1
    this.mesh.geometry = this.shape(motion?.steps && (style === 'traveling-dot' || style === 'sparkle' || style === 'gradient-flow') ? 'pixel' : KIT[style].shape)
    this.tracks = routes.flatMap((route) => (route.line.length > 1 && route.strength > 0.5 ? trackOf(route, style, hot) ?? [] : []))
  }

  /** `time` is negative while the connection animations are off. */
  update(time: number, joined: number): void {
    this.mesh.visible = time >= 0 && joined > 0.98 && this.tracks.length > 0
    if (!this.mesh.visible || !this.mesh.parent || time === this.shown) return
    this.shown = time
    this.n = 0
    const pieces = Math.max(1, Math.min(KIT[this.style].pieces, Math.floor(this.capacity / this.tracks.length)))
    const clock = this.style === 'traveling-dot' ? time : motionTime(time, this.style, this.motion)
    for (const track of this.tracks) {
      this.cool = track.cool
      this.hot = track.hot
      this[this.style](track, clock, pieces)
    }
    this.mesh.count = this.n
    this.mesh.instanceMatrix.needsUpdate = true
    this.mesh.instanceColor!.needsUpdate = true
  }

  /** Where the signal of the first cable is, for the probe. */
  lead(time: number): { x: number; z: number; phase: number } | null {
    const track = this.tracks[0]
    if (!track || time < 0) return null
    const phase = this.travel(track, time)
    this.at(track, track.total * phase)
    return { x: this.f[0], z: this.f[2], phase }
  }

  private travel({ total, route }: Track, time: number, speed = 1): number {
    if (this.style === 'traveling-dot' && this.motion) return signalPhase(time, route.index ?? 0, this.motion)
    return ((time * speed * pace(total)) / total + route.phase) % 1
  }

  /** The cable at distance `d`; beyond an end, that end. */
  private at({ total, step, steps, frame }: Track, d: number): Float64Array {
    const s = Math.min(total, Math.max(0, d)) / step
    const k = Math.min(steps - 1, Math.floor(s)), t = s - k
    for (let i = 0; i < 9; i++) this.f[i] = frame[k * 9 + i] * (1 - t) + frame[k * 9 + 9 + i] * t
    return this.f
  }

  /** A point beside the cable: `side` and `top` from its middle. */
  private beside(track: Track, d: number, side: number, top: number, out: number[]): number[] {
    const f = this.at(track, d)
    out[0] = f[0] + f[3] * side + f[6] * top
    out[1] = f[1] + f[4] * side + f[7] * top
    out[2] = f[2] + f[5] * side + f[8] * top
    return out
  }
  private a = [0, 0, 0]
  private b = [0, 0, 0]

  /** One piece, by its three axes. `heat`: 0 the colour of the cable, 1 hot. */
  private piece(
    xx: number, xy: number, xz: number, yx: number, yy: number, yz: number, zx: number, zy: number, zz: number,
    px: number, py: number, pz: number, heat: number,
  ): void {
    if (this.n >= this.capacity) return
    const m = this.mesh.instanceMatrix.array, c = this.mesh.instanceColor!.array
    const o = this.n * 16, q = this.n * 3
    m[o] = xx; m[o + 1] = xy; m[o + 2] = xz; m[o + 3] = 0
    m[o + 4] = yx; m[o + 5] = yy; m[o + 6] = yz; m[o + 7] = 0
    m[o + 8] = zx; m[o + 9] = zy; m[o + 10] = zz; m[o + 11] = 0
    m[o + 12] = px; m[o + 13] = py; m[o + 14] = pz; m[o + 15] = 1
    c[q] = this.cool.r + (this.hot.r - this.cool.r) * heat
    c[q + 1] = this.cool.g + (this.hot.g - this.cool.g) * heat
    c[q + 2] = this.cool.b + (this.hot.b - this.cool.b) * heat
    this.n++
  }

  private ball(p: readonly number[], r: number, heat: number, tall = 1): void {
    this.piece(r, 0, 0, 0, r * tall, 0, 0, 0, r, p[0], p[1], p[2], heat)
  }

  /** A rod from `a` to `b`. */
  private rod(a: readonly number[], b: readonly number[], r: number, heat: number): void {
    const x = b[0] - a[0], y = b[1] - a[1], z = b[2] - a[2]
    const length = Math.hypot(x, y, z)
    if (length < 0.01 || r < 0.05) return
    // any two axes across it
    const flat = Math.hypot(x, z)
    const sx = flat > 1e-3 ? -z / flat : 1, sz = flat > 1e-3 ? x / flat : 0
    const ux = (-sz * y) / length, uy = (sz * x - sx * z) / length, uz = (sx * y) / length
    this.piece(sx * r, 0, sz * r, x, y, z, ux * r, uy * r, uz * r, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2, heat)
  }

  /** A rod along the cable that follows its bends. */
  private run(track: Track, from: number, to: number, r: number, top: number, heat: number, pieces: number): void {
    const { total } = track, start = Math.max(0, from), end = Math.min(total, to)
    if (end - start < 0.5) return
    this.beside(track, start, 0, top, this.a)
    for (let i = 1; i <= pieces; i++) {
      this.beside(track, start + ((end - start) * i) / pieces, 0, top, this.b)
      this.rod(this.a, this.b, r, heat)
      this.swap()
    }
  }

  private swap(): void {
    [this.a, this.b] = [this.b, this.a]
  }

  /** The pearl of the site, on top of the cable. */
  private 'traveling-dot'(track: Track, time: number, pieces: number): void {
    const { total, route: { radius } } = track
    const travel = this.travel(track, time)
    if (this.motion) {
      const fade = signalOpacity(travel)
      if (fade === 0) return
      const r = Math.max(4, radius * 1.8) * fade
      this.ball(this.beside(track, total * travel, 0, radius, this.a), r, 0)
      if (this.motion.trail) {
        for (let i = 1; i < pieces && travel - i * TRAIL_STEP > 0.026; i++) {
          const d = total * (travel - i * TRAIL_STEP)
          this.ball(this.beside(track, d, 0, radius, this.a), r * 0.69 * (1 - i / pieces), 0)
        }
      }
      return
    }
    const p = this.at(track, Math.min(total, 6 + Math.max(0, total - 12) * travel))
    this.ball([p[0], p[1] + radius * 1.2, p[2]], radius * 1.35 * (0.6 + 0.5 * Math.sin(Math.PI * travel)), 1)
  }

  /** A comet: the cable swells with light that cools along its tail. */
  private 'gradient-flow'(track: Track, time: number, pieces: number): void {
    const { total, route: { radius } } = track
    const tail = Math.min(88, total * 0.7)
    const head = (total + tail) * this.travel(track, time, 1.15)
    for (let i = 0; i < pieces; i++) {
      const s = i / pieces, d = head - tail * s
      if (d < 0 || d > total) continue
      this.ball(this.beside(track, d, 0, radius * 0.25, this.a), radius * (0.7 + 1.1 * (1 - s) ** 1.6), (1 - s) ** 4)
    }
  }

  /** One bolt that strikes from the source to the target, then dies out. */
  private lightning(track: Track, time: number, pieces: number): void {
    const { total, route: { radius, phase } } = track
    const beat = time / 1.45 + phase, strike = Math.floor(beat), at = beat - strike
    if (at > 0.5) return
    const front = total * ease(at / 0.16)
    const life = at < 0.3 ? 1 : 1 - 0.75 * ((at - 0.3) / 0.2)
    // the bolt breaks elsewhere while it shines
    const seed = strike * 7 + phase * 91 + Math.floor(at * 20)
    const parts = Math.max(4, Math.min(pieces, Math.round(total / 13)))
    this.beside(track, 0, 0, radius, this.a)
    for (let i = 1; i <= parts; i++) {
      const s = i / parts, loose = Math.sin(Math.PI * s) ** 0.5
      const reach = radius * (1.4 + 3.4 * dice(seed, i)) * loose
      const angle = (dice(seed, i + 40) - 0.5) * 3.4
      if (total * s - total / parts > front) break
      this.beside(track, total * s, Math.sin(angle) * reach, radius + Math.cos(angle) * reach, this.b)
      this.rod(this.a, this.b, radius * 0.62 * life, 0.35 + 0.65 * life)
      this.swap()
    }
  }

  /** Rings around the cable, that open and close as they travel. */
  private pulse(track: Track, time: number, pieces: number): void {
    const { total, route: { radius } } = track
    const rings = Math.max(1, Math.min(pieces, Math.round(total / 60)))
    const base = this.travel(track, time, 0.8)
    for (let i = 0; i < rings; i++) {
      const s = (base + i / rings) % 1
      const f = this.at(track, total * s)
      const r = radius * (1.1 + 2.3 * Math.sin(Math.PI * s) ** 0.7 * (0.8 + 0.2 * Math.sin(time * 9 + i * 2)))
      const [px, py, pz, sx, sy, sz, ux, uy, uz] = f
      const thick = 1.5 * r
      this.piece(
        sx * r, sy * r, sz * r, ux * r, uy * r, uz * r,
        (sy * uz - sz * uy) * thick, (sz * ux - sx * uz) * thick, (sx * uy - sy * ux) * thick,
        px, py, pz, 0.25 + 0.75 * Math.sin(Math.PI * s),
      )
    }
  }

  /** A live point that throws sparks; they fly off and fall. */
  private sparkle(track: Track, time: number, pieces: number): void {
    const { total, route: { radius, phase } } = track
    const here = this.travel(track, time, 0.75)
    this.ball(this.beside(track, total * here, 0, radius * 1.1, this.a), radius * (1.5 + 0.4 * Math.sin(time * 31)), 1, 1.3)
    const sparks = pieces - 1, life = 0.95
    for (let i = 0; i < sparks; i++) {
      const clock = time / life + i / sparks, born = Math.floor(clock), age = clock - born
      const thrown = time - age * life
      if (thrown < 0) continue
      const d = total * this.travel(track, thrown, 0.75)
      const seed = born * 13 + i + phase * 57
      const wide = (dice(seed, 1) - 0.5) * radius * 11 * age
      const up = radius * (1.2 + (7 + 7 * dice(seed, 2)) * age - 13 * age * age)
      this.beside(track, d + (dice(seed, 3) - 0.5) * radius * 9 * age, wide, up, this.a)
      this.ball(this.a, radius * 1.05 * (1 - age) * (0.65 + 0.35 * Math.sin(time * 40 + i * 9)), 1 - age * 0.9, 1.7)
    }
  }

  /** The cable fills with a thick beam, that then runs out at the target. */
  private 'energy-beam'(track: Track, time: number, pieces: number): void {
    const { total, route: { radius, phase } } = track
    const beat = (time / 2.1 + phase) % 1
    const head = total * ease(beat / 0.42), tail = total * ease((beat - 0.46) / 0.42)
    const thick = radius * (1.2 + 0.14 * Math.sin(time * 26))
    const parts = Math.max(2, Math.min(pieces, Math.ceil((head - tail) / 14)))
    this.run(track, tail, head, thick, radius * 0.15, 0.75 + 0.25 * Math.sin(time * 26), parts)
  }

  /** Short tubes of light that march above the cable. */
  private 'neon-dash'(track: Track, time: number, pieces: number): void {
    const { total, route: { radius } } = track
    const dashes = Math.max(1, Math.min(pieces - 1, Math.floor(total / 21)))
    const span = total / dashes, first = ((time * 48) / span) % 1
    for (let i = -1; i < dashes; i++) {
      const from = (i + first) * span
      this.run(track, from, from + span * 0.52, radius * 0.66, radius * 2.5, i % 3 === 0 ? 1 : 0.45, 1)
    }
  }

  /** Three filaments braided around the cable, that slide along it. */
  private strands(track: Track, time: number, pieces: number): void {
    const { total, route: { radius } } = track
    const long = Math.min(170, total * 0.85), parts = Math.max(3, Math.floor(pieces / 3))
    const from = (total + long) * this.travel(track, time, 0.75) - long
    for (let strand = 0; strand < 3; strand++) {
      if (track.strands?.length) this.cool = track.strands[strand % track.strands.length]
      let drawn = false
      for (let i = 0; i <= parts; i++) {
        const s = i / parts, d = from + long * s
        if (d < 0 || d > total) {
          drawn = false
          continue
        }
        const angle = d * 0.085 + (strand * Math.PI * 2) / 3 - time * 3.2
        const reach = radius * (0.7 + 1.9 * Math.sin(Math.PI * s))
        this.beside(track, d, Math.sin(angle) * reach, Math.cos(angle) * reach, this.b)
        if (drawn) this.rod(this.a, this.b, radius * 0.42, track.strands ? 0 : strand / 2)
        this.swap()
        drawn = true
      }
    }
  }

  /** Small arcs that crackle here and there around the cable. */
  private electric(track: Track, time: number, pieces: number): void {
    const { total, route: { radius, phase } } = track
    const parts = 7, arcs = Math.max(1, Math.min(Math.floor(pieces / parts), Math.ceil(total / 45)))
    for (let k = 0; k < arcs; k++) {
      const clock = time * 8.5 + k / arcs, seed = Math.floor(clock) * 3 + k * 17 + phase * 83
      if (dice(seed, 0) < 0.22) continue
      const fade = 1 - 0.6 * (clock - Math.floor(clock))
      const long = Math.min(total * 0.8, 26 + 26 * dice(seed, 1))
      const from = (total - long) * ((k + dice(seed, 2)) / arcs)
      let angle = (dice(seed, 3) - 0.5) * 4
      for (let i = 0; i <= parts; i++) {
        const s = i / parts
        angle += (dice(seed, 10 + i) - 0.5) * 2.2
        // in and out by turns: an arc has corners
        const reach = radius * (0.9 + 3 * Math.sin(Math.PI * s) * (i % 2 ? 1 : 0.25) * (0.5 + 0.5 * dice(seed, 20 + i)))
        this.beside(track, from + long * s, Math.sin(angle) * reach, Math.cos(angle) * reach, this.b)
        if (i) this.rod(this.a, this.b, radius * 0.4 * fade, 0.4 + 0.6 * fade)
        this.swap()
      }
    }
  }

  dispose(): void {
    this.mesh.removeFromParent()
    for (const geometry of this.shapes.values()) geometry.dispose()
    this.mesh.material.dispose()
    this.mesh.dispose()
  }
}
