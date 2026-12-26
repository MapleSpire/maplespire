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
import { cableProfileFor, cableYAt, type CableProfile } from './cableProfile'
import type { Position } from '../types'
import { CAMERA_PRESETS, FOV_REFERENCE_HEIGHT } from './presets'

// The centre ray and upper edge of the isometric frustum, in board units
// per unit of roof height. These stay fixed as the camera dollies.
const iso = CAMERA_PRESETS.iso
const polar = THREE.MathUtils.degToRad(iso.rx)
const azimuth = THREE.MathUtils.degToRad(iso.rz)
const centreRun = Math.tan(polar)
const farRun = Math.tan(polar + Math.atan(FOV_REFERENCE_HEIGHT / (2 * iso.persp)))
const towardCamera = new THREE.Vector3(Math.sin(azimuth), 0, Math.cos(azimuth))

export interface CableOptions {
  pts: Position[]
  fromY: number
  toY: number
  fromTop: number
  toTop: number
  supportY: number
  signal: string
  jacket: string
  clock: THREE.IUniform<number>
  phase: number
  opacity: number
  dash: readonly [number, number] | null
  highlighted: boolean
  compact: boolean
  neon: boolean
  sketch?: boolean
  lit: boolean
  /** Lit by the hour of the sky world and drawn like the pipes of the site. */
  sky?: SkyWire
}

/** Uniforms every cable of one sky world shares. */
export type SkyWire = Record<
  'uKey' | 'uKeyColor' | 'uSkyColor' | 'uGroundColor' | 'uPower' | 'uJoin' | 'uFitting', THREE.IUniform
>

type Station = {
  point: THREE.Vector3
  along: THREE.Vector3
  side: THREE.Vector3
  up: THREE.Vector3
  distance: number
}

/** Interpolate by path length for the machined fittings. Keep the original
 * parameterization everywhere a waypoint or an authored label refers to it. */
function atDistance(route: Station[], d: number): Station {
  let i = 1
  while (i < route.length - 1 && route[i].distance < d) i++
  const a = route[i - 1]
  const b = route[i]
  const t = (d - a.distance) / (b.distance - a.distance)
  return {
    point: a.point.clone().lerp(b.point, t),
    along: a.along.clone().lerp(b.along, t).normalize(),
    side: a.side.clone().lerp(b.side, t).normalize(),
    up: a.up.clone().lerp(b.up, t).normalize(),
    distance: d,
  }
}

function stations(pts: Position[], profile: CableProfile, distances: Float64Array): Station[] {
  const route: Station[] = []
  for (let i = 0; i < pts.length; i++) {
    if (i && distances[i] - distances[i - 1] < 1e-5) continue
    const p = pts[i]
    const point = new THREE.Vector3(p.x, cableYAt(profile, i / (pts.length - 1)), p.y)
    route.push({ point, distance: distances[i], along: new THREE.Vector3(), side: new THREE.Vector3(), up: new THREE.Vector3() })
  }
  for (let i = 0; i < route.length; i++) {
    const { point, along, side, up } = route[i]
    const prev = route[i - 1]?.point ?? point
    const next = route[i + 1]?.point ?? point
    along.subVectors(next, prev)
    if (along.lengthSq() < 1e-8) along.subVectors(next, point)
    along.normalize()
    side.set(-along.z, 0, along.x).normalize()
    up.crossVectors(side, along)
  }
  return route
}

// A single indexed mesh per connection. Channel 0 is the ferrule, 1 the
// live guide, 2 the jacket, 3 the lit rings, 4/5 the arrow and its rim,
// 6 the inset gasket and 7 the machined brass edge.
class Sweep {
  private positions: number[] = []
  private normals: number[] = []
  private coords: number[] = []
  private index: number[] = []

  tube(route: Station[], radius: number, offset: number, role: number, sides: number, endRadius = radius, rise = 0) {
    const start = this.positions.length / 3
    const n = new THREE.Vector3()
    // Bevel normals tilt along the actual socket axis. At the destination
    // the ring is built against the direction of travel.
    const slope = (radius - endRadius) / Math.max(.001, route[0].point.distanceTo(route[1].point))
    const tilt = route[1].distance > route[0].distance ? slope : -slope
    for (let i = 0; i < route.length; i++) {
      const s = route[i]
      const r = i === 0 ? radius : endRadius
      for (let j = 0; j < sides; j++) {
        const a = Math.PI * 2 * j / sides
        n.copy(s.up).multiplyScalar(Math.cos(a)).addScaledVector(s.side, Math.sin(a))
        this.positions.push(
          s.point.x + n.x * r + s.side.x * offset + s.up.x * rise,
          s.point.y + n.y * r + s.up.y * rise,
          s.point.z + n.z * r + s.side.z * offset + s.up.z * rise,
        )
        if (tilt) n.addScaledVector(s.along, tilt).normalize()
        this.normals.push(n.x, n.y, n.z)
        this.coords.push(s.distance, role)
        if (!i) continue
        const k = start + (i - 1) * sides
        const u = k + j
        const v = k + (j + 1) % sides
        this.index.push(u, u + sides, v, v, u + sides, v + sides)
      }
    }
  }

  /** Follow the actual shoulder of the cable. The exact same sloping triangle
   * goes to the picker and the screen-space label solver. */
  arrow(route: Station[], tip: number, length: number, halfW: number, height: number, role: number, notch = 0.72) {
    const k = this.positions.length / 3
    const corners = []
    for (const [dx, dz] of [[0, 0], [-length, halfW], [-length * notch, 0], [-length, -halfW]]) {
      const s = atDistance(route, tip + dx)
      const { x, y, z } = s.point.addScaledVector(s.side, dz).addScaledVector(s.up, height)
      this.positions.push(x, y, z, x, y - 1.6, z)
      this.normals.push(s.up.x, s.up.y, s.up.z, 0, -1, 0)
      this.coords.push(s.distance, role, s.distance, 5)
      corners.push({ x, y, z })
    }
    this.index.push(k, k + 2, k + 4, k, k + 4, k + 6, k + 1, k + 5, k + 3, k + 1, k + 7, k + 5)
    for (let i = 0; i < 4; i++) {
      const a = k + i * 2
      const b = k + ((i + 1) % 4) * 2
      this.index.push(a, a + 1, b, b, a + 1, b + 1)
    }
    return [corners[0], corners[1], corners[3]]
  }

  geometry() {
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3))
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3))
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(this.coords, 2))
    geo.setIndex(this.index)
    return geo
  }
}

const vertexShader = /* glsl */ `
  varying vec2 vWire;
  varying vec3 vNormalW;
  varying vec3 vEye;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.);
    vWire = uv;
    vNormalW = mat3(modelMatrix) * normal;
    vEye = cameraPosition - world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`

// The highlight moves along arc length. The lit front, smaller trailing
// glints and continuous filament stay aligned even on multi-bend routes.
const fragmentShader = /* glsl */ `
  varying vec2 vWire;
  varying vec3 vNormalW;
  varying vec3 vEye;
  uniform vec3 uJacket;
  uniform vec3 uSignal;
  uniform float uClock;
  uniform float uPhase;
  uniform float uPeriod;
  uniform float uAlpha;
  uniform float uCopper;
  uniform vec2 uDash;
  void main() {
    float d = vWire.x;
    float role = vWire.y;
    vec3 n = normalize(vNormalW);
    vec3 eye = normalize(vEye);
    vec3 r = reflect(-eye, n);
    float key = max(0., dot(n, normalize(vec3(-.7, .8, .55))));
    float rim = pow(max(0., 1. - abs(dot(n, eye))), 3.);
    float reflection = pow(max(0., r.y), 9.) + .5 * pow(max(0., dot(r, normalize(vec3(.8,.3,-.2)))), 24.);
    float dash = uDash.x == 0. ? 1. : 1. - smoothstep(uDash.x - .45, uDash.x + .45, mod(d, max(1., uDash.x + uDash.y)));
    float delta = mod(uClock * 88. + uPhase * uPeriod - d + 0.5 * uPeriod, uPeriod) - 0.5 * uPeriod;
    float live = step(0., uClock);
    float spark = live * (exp(-.09 * delta * delta) + .48 * exp(-.19 * (delta - 9.) * (delta - 9.)));
    float wake = live * exp(-abs(delta) * (delta > 0. ? .067 : .46));
    vec3 tint = role < .5 ? vec3(.28,.23,.2) : uJacket;
    vec3 c = tint * (.2 + .42 * n.y + .65 * key) + vec3(1.,.89,.73) * (.65 * reflection + .24 * rim + .05);
    if (role > 5.5) {
      c = (role < 6.5 ? vec3(.051,.037,.032) : vec3(.48,.285,.11)) * (.42 + key)
        + vec3(1.,.83,.6) * (.24*rim + .45*reflection);
    } else if (role > 4.5) {
      c = vec3(.05,.029,.024);
    } else if (role > 3.5) {
      c = uSignal * (1.2 + wake) + vec3(.10);
    } else if (role > 1.5 && role < 2.5) {
      c *= mix(.37, .8, dash);
      c += uSignal * (.015 + .16 * wake) * max(0., n.y);
    } else if (role > .5) {
      float on = role > 2.5 ? 1. : dash;
      float core = pow(max(0., dot(n, eye)), 7.);
      vec3 glow = uSignal * (.58 + .45 * n.y + wake * 4.) + vec3(1.,.85,.68) * (.04 + .45 * core + 5. * spark);
      vec3 enamel = vec3(.66,.47,.3) * (.4 + .6 * key) + .15 * rim;
      c = mix(c * .48, mix(glow, enamel, uCopper * (1. - smoothstep(.0,.36,wake))), on);
    }
    gl_FragColor = vec4(max(vec3(0.), c), uAlpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`

// The pipes of the site: a painted casing, an inlaid filament and a broad V.
// They take the light of the hour, and reach their service once both
// buildings stand.
const skyFragmentShader = /* glsl */ `
  varying vec2 vWire;
  varying vec3 vNormalW;
  varying vec3 vEye;
  uniform vec3 uJacket, uSignal, uKey, uKeyColor, uSkyColor, uGroundColor, uFitting;
  uniform float uAlpha, uPower, uJoin, uTotal;
  uniform vec2 uDash;
  void main() {
    float d = vWire.x, role = vWire.y;
    if (d > uTotal * uJoin || uJoin <= 0.) discard;
    vec3 n = normalize(vNormalW);
    vec3 eye = normalize(vEye);
    if (!gl_FrontFacing) n = -n;
    vec3 light = mix(uGroundColor, uSkyColor, .5 + .5 * n.y) + uKeyColor * max(0., dot(n, uKey));
    vec3 c = (role < .5 ? uFitting : uJacket) * light * .318;
    c += .16 * uSkyColor * pow(1. - abs(dot(n, eye)), 3.);
    float dash = uDash.x == 0. ? 1. : 1. - smoothstep(uDash.x - .45, uDash.x + .45, mod(d, max(1., uDash.x + uDash.y)));
    if (role > .5 && role < 1.5) c = mix(c * .5, uSignal * uPower, dash);
    if (role > 2.5) c = uSignal * uPower;
    gl_FragColor = vec4(c, uAlpha);
  }
`

// A bend or node drag changes only incident routes. Reuse the others,
// including their GPU buffers. At most one entry is held per live edge.
export function sameCable(a: CableOptions, b: CableOptions): boolean {
  return a.fromY === b.fromY && a.toY === b.toY && a.fromTop === b.fromTop && a.toTop === b.toTop &&
    a.supportY === b.supportY && a.signal === b.signal && a.jacket === b.jacket && a.clock === b.clock &&
    a.phase === b.phase && a.opacity === b.opacity && a.highlighted === b.highlighted &&
    a.compact === b.compact && a.neon === b.neon && a.sketch === b.sketch && a.lit === b.lit && a.sky === b.sky &&
    a.dash?.[0] === b.dash?.[0] && a.dash?.[1] === b.dash?.[1] &&
    a.pts.length === b.pts.length && a.pts.every((p, i) => p.x === b.pts[i].x && p.y === b.pts[i].y)
}

export function buildCable(o: CableOptions) {
  const { pts, compact, highlighted } = o
  const distances = new Float64Array(pts.length)
  for (let i = 1; i < pts.length; i++) {
    distances[i] = distances[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
  }
  const total = distances[pts.length - 1]
  if (!Number.isFinite(total) || total < 0.01) return null
  const radius = (highlighted ? 4.8 : o.sky ? 4.3 : 3.9) * Math.min(1, Math.max(.45, total / 55))
  const profile = cableProfileFor(o.fromY, o.toY, o.supportY + radius + 0.6, total)
  // On a close pair the face in front would hide the whole run. Move the
  // sockets up the walls and bridge the gap without moving either shape.
  const range = o.sky ? 0 : o.neon ? 132 : 210
  if (total < range) {
    const f = THREE.MathUtils.smoothstep(range - total, 0, range * .55)
    profile.yFrom += Math.max(0, o.fromTop - 7 - o.fromY) * f
    profile.yTo += Math.max(0, o.toTop - 7 - o.toY) * f
    profile.bridge = { height: Math.max(o.fromTop, o.toTop) + 3, weight: f }
  }
  profile.distances = distances
  const route = stations(pts, profile, distances)
  if (route.length < 2) return null
  const sweep = new Sweep()
  if (o.sky) {
    const sides = compact ? 7 : 12
    const fit = Math.min(1, total / 60)
    sweep.tube(route, radius, 0, 2, sides)
    sweep.tube(route, radius * .57, 0, 1, compact ? 5 : 8, radius * .57, radius * .66)
    for (const end of [false, true]) {
      const anchor = end ? total : 0, dir = end ? -1 : 1
      const ring = (a: number, b: number, r: number, role: number) => {
        const p = atDistance(route, anchor + dir * a * fit), q = atDistance(route, anchor + dir * b * fit)
        sweep.tube(end ? [q, p] : [p, q], r, 0, role, sides)
      }
      ring(-1.5, 7.2, radius * 1.76, 0)
      if (!compact) ring(7, 9.6, radius * 1.58, 3)
    }
  } else if (compact || total < 35) {
    sweep.tube(route, radius * .72, 0, 1, 7)
  } else {
    const offset = radius * (o.sketch ? 1.24 : o.neon ? 1.14 : .92)
    const rail = radius * (o.sketch ? .53 : o.neon ? .47 : .34)
    for (const sign of [-1, 1]) sweep.tube(route, rail, sign * offset, 2, 8)
    sweep.tube(route, radius * .55, 0, 1, 10)
    for (const end of [false, true]) {
      const dir = end ? -1 : 1
      const anchor = end ? total : 0
      const fit = Math.min(1, total / 115)
      const studio = !o.neon && o.lit
      const ring = (a: number, b: number, r: number, role: number, endR = r) => {
        const p = atDistance(route, anchor + dir * (a > 0 ? a * fit : a))
        const q = atDistance(route, anchor + dir * b * fit)
        sweep.tube([p, q], radius * r, 0, role, studio ? 24 : 12, radius * endR)
      }
      if (studio) {
        ring(-3.2, .38, 1.94, 6)
        ring(.38, .93, 1.94, 7, 1.8)
        ring(.93, 1.12, 1.8, 6, 1.6)
        ring(1.12, 2.74, 1.6, 0)
        ring(2.74, 3.26, 1.6, 7, 1.43)
        ring(3.26, 4.12, 1.43, 3)
        ring(4.12, 6.6, 1.43, 0)
        ring(6.6, 7.04, 1.43, 6, .54)
        continue
      }
      ring(-3, 3.1, 1.97, 0)
      ring(3.1, 3.7, 1.97, 0, 1.77)
      ring(3.7, 5, 1.77, 3)
      ring(5, 9, 1.77, 0)
      ring(9, 9.9, 1.77, 0, .54)
    }
  }
  const arrowLength = Math.min(total * .25, 19)
  const halfW = Math.min(10, total * .15)
  // Project the far roof edge along the final approach. A cable arriving
  // from behind needs more room in a close view. Preserve the label space
  // on side and front approaches and the same fixed mesh through an orbit.
  const rise = o.toTop - profile.yRest
  const base = Math.min(total * .37, Math.max(34, rise * centreRun))
  const approach = atDistance(route, total - base).along.dot(towardCamera)
  const clearance = Math.max(base, Math.min(total * .41, rise * farRun * approach))
  const tip = THREE.MathUtils.lerp(total - clearance, total * .675, profile.bridge?.weight ?? 0)
  const triangle = o.sky
    ? sweep.arrow(route, tip, arrowLength, halfW, radius * 1.32, 4, .5)
    : sweep.arrow(route, tip, arrowLength, halfW, radius * .78, 5)
  if (!o.sky) sweep.arrow(route, tip - .12 * arrowLength, arrowLength * .7, halfW * .7, radius * .92, 4)
  const material = new THREE.ShaderMaterial({
    name: o.sky ? 'Sky cable' : 'Signal cable',
    uniforms: {
      ...o.sky,
      uTotal: { value: total },
      uClock: o.clock,
      uSignal: { value: new THREE.Color(o.signal) },
      uJacket: { value: new THREE.Color(o.jacket) },
      uDash: { value: new THREE.Vector2(o.dash?.[0] ?? 0, o.dash?.[1] ?? 0) },
      uAlpha: { value: o.opacity },
      uCopper: { value: o.sketch && !highlighted ? 1 : 0 },
      uPeriod: { value: Math.min(155, Math.max(42, total)) },
      uPhase: { value: o.phase },
    },
    vertexShader, fragmentShader: o.sky ? skyFragmentShader : fragmentShader,
    opacity: o.opacity, transparent: o.opacity < 1, depthWrite: o.opacity === 1, side: THREE.DoubleSide,
  })
  const mesh = new THREE.Mesh(sweep.geometry(), material)
  mesh.name = 'Signal cable'
  mesh.castShadow = o.lit && !compact && o.opacity === 1
  const [point, left, right] = triangle
  const head = { ...point, angle: Math.atan2(2 * point.z - left.z - right.z, 2 * point.x - left.x - right.x) }
  return { options: o, mesh, profile, line: route.map(s => s.point), head, triangle, arrowLength, halfW, radius }
}
