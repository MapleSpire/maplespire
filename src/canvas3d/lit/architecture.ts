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
import {
  dressCityMaterial,
  FACADE_BAY_U,
  FACADE_COL_BAYS,
  FACADE_FLOOR_V,
  FACADE_STYLE_ORIGIN,
  FACADE_WHITE_UV,
  type FacadeStyle,
} from '../decor/cityFacade'
import { finishUV, shadeArchitecture, type StudioFinish } from '../decor/studioRelief'
import { shadeCanopy } from '../decor/foliage'
import { miniatureMesh } from '../decor/miniatureMesh'
import { fnv1a } from '../decor/decorSpec'
import { cardMesh, type CardBody } from './cardMesh'

type Point = [number, number, number]
type UV = readonly [number, number]

const STYLES = [
  // Brick piers, limestone ribbon windows, bronze curtain wall and charcoal glass.
  { pier: 0xb26448, lintel: 0x874530, trim: 0xe6c6a0, glass: 0xb36d51, style: 'plex', bay: 15, pierW: 2.15 },
  { pier: 0xe6dbc9, lintel: 0xdbc9b2, trim: 0x564139, glass: 0xfff7ee, style: 'office', bay: 14, pierW: 1.1 },
  { pier: 0xbe9068, lintel: 0xa68263, trim: 0xe5cfb0, glass: 0xe3c29b, style: 'grey', bay: 12, pierW: 1.8 },
  { pier: 0x8a8180, lintel: 0x736966, trim: 0xdbc3a5, glass: 0xc2c4be, style: 'office', bay: 15, pierW: 1.6 },
] as const

// Pale spandrels and anodized blue fins distinguish the systems, smaller
// containers and neutral external blocks. Reuse the same baked glass relief.
const CURTAIN_WALLS = [
  { pier: 0x9ccde8, lintel: 0x3977ab, trim: 0xd6f0ff, glass: 0x70b5e6, style: 'office', bay: 17, pierW: 1.6 },
  { pier: 0x4899cd, lintel: 0xa5d4e7, trim: 0xe0f6ff, glass: 0x8ed3ff, style: 'office', bay: 13, pierW: 1.45 },
  { pier: 0xdde6ed, lintel: 0x8294a6, trim: 0xcad9e1, glass: 0xaabfcc, style: 'grey', bay: 17, pierW: 1.25 },
] as const

const crown = miniatureMesh('hedge')
const SIDEWALK = 2.6 // top of Scene3D's plinth
const RECESS = 2

/** Each side has its own local frame. Left to right on the street is +x,
 * +z comes out towards the viewer. Emit hard creases directly into the
 * indexed hull, including the small sidewalk details. */
class Facade {
  position: number[] = []
  color: number[] = []
  uv: number[] = []
  index: number[] = []
  private tone = new THREE.Color()
  private trees: { first: number; dx: number; dz: number }[] = []
  private x = 0
  private z = 0
  private dx = 1
  private dz = 0

  orient(x: number, z: number, dx: number, dz: number) {
    this.x = x
    this.z = z
    this.dx = dx
    this.dz = dz
  }

  private vertex([x, y, z]: Point, u: number, v: number, light: number) {
    this.position.push(this.x + this.dx * x - this.dz * z, y, this.z + this.dz * x + this.dx * z)
    this.color.push(this.tone.r * light, this.tone.g * light, this.tone.b * light)
    this.uv.push(u, v)
  }

  quad(a: Point, b: Point, c: Point, d: Point, color: number, uv0: UV = FACADE_WHITE_UV, uv1: UV = FACADE_WHITE_UV, bottom = 1) {
    const n = this.position.length / 3
    this.tone.setHex(color)
    this.vertex(a, uv0[0], uv0[1], bottom)
    this.vertex(b, uv1[0], uv0[1], bottom)
    this.vertex(c, uv1[0], uv1[1], 1)
    this.vertex(d, uv0[0], uv1[1], 1)
    this.index.push(n, n + 1, n + 2, n, n + 2, n + 3)
  }

  /** Relief rises from a backing plane. Omit the buried back faces. */
  relief(left: number, right: number, low: number, high: number, back: number, front: number, color: number,
    finish?: StudioFinish, repeats = 1, courses = 1) {
    const a: Point = [left, low, front]
    const b: Point = [right, low, front]
    const c: Point = [right, high, front]
    const d: Point = [left, high, front]
    this.quad(a, b, c, d, color, finish && finishUV(finish, 0, 0),
      finish && finishUV(finish, Math.min(6, repeats), courses), 0.85)
    this.quad([left, low, back], a, d, [left, high, back], color)
    this.quad(b, [right, low, back], [right, high, back], c, color)
    this.quad(d, c, [right, high, back], [left, high, back], color)
    if (low > SIDEWALK) this.quad([left, low, back], [right, low, back], b, a, color)
  }

  /** Window rows wrap continuously from a straight run onto a quarter-round corner. */
  glazing(x0: number, z0: number, x1: number, z1: number, height: number, style: FacadeStyle, floors: number,
    bay: number, span: number, color: number) {
    const { u0, v0 } = FACADE_STYLE_ORIGIN[style]
    this.quad([x0, SIDEWALK, z0], [x1, SIDEWALK, z1], [x1, height, z1], [x0, height, z0], color,
      [u0 + bay * FACADE_BAY_U, v0], [u0 + (bay + span) * FACADE_BAY_U, v0 + floors * FACADE_FLOOR_V], 0.68)
  }

  /** A clipped crown in a bronze well. Tint the underside where leaves
   * self-shadow even when the renderer has ambient occlusion disabled. */
  tree(x: number, height: number, color: number, spread = 1) {
    this.relief(x - 2.4, x + 2.4, SIDEWALK, SIDEWALK + 0.8, 1, 6, 0x645243)
    this.relief(x - 0.45, x + 0.45, SIDEWALK, height - 4, 3, 4, 0x624438)
    const n = this.position.length / 3
    this.tone.setHex(color)
    this.trees.push({ first: n, dx: this.dx, dz: this.dz })
    const { position, color: leaf, uv } = crown.attributes
    for (let i = 0; i < position.count; i++) {
      this.vertex([x + position.getX(i) * spread * .88, height - 9 + 1.31 * position.getY(i),
        3.5 + .77 * position.getZ(i)], uv.getX(i), uv.getY(i), leaf.getY(i))
    }
    for (const i of crown.index!.array) this.index.push(n + i)
  }

  /** A walking silhouette. Taper the coat and separate the trouser legs
   * so it still reads at street level from either end of the sidewalk. */
  pedestrian(x: number, z: number, coat: number, hair: number) {
    const layer = (y: number, dx: number, w: number, d: number): Point[] => [
      [x + dx - w, SIDEWALK + y, z + d], [x + dx + w, SIDEWALK + y, z + d],
      [x + dx + w, SIDEWALK + y, z - d], [x + dx - w, SIDEWALK + y, z - d],
    ]
    const join = (a: Point[], b: Point[], color: number) => {
      for (let i = 0; i < 4; i++) this.quad(a[i], a[(i + 1) % 4], b[(i + 1) % 4], b[i], color)
    }
    for (const s of [-1, 1]) join(layer(0, s * 0.95, 0.35, 0.37), layer(3, s * 0.36, 0.34, 0.46), 0x41383d)
    const shoulders = layer(5.3, 0.2, 0.85, 0.96)
    const chin = layer(5.7, 0.32, 0.61, 0.56)
    const brow = layer(6.75, 0.39, 0.65, 0.62)
    const crown = layer(7.25, 0.3, 0.51, 0.5)
    join(layer(2.4, 0, 0.89, 0.81), shoulders, coat)
    join(shoulders, chin, coat)
    join(chin, brow, 0xc58356)
    join(brow, crown, hair)
    this.quad(crown[0], crown[1], crown[2], crown[3], hair)
  }

  finish() {
    const g = new THREE.BufferGeometry()
    g.setIndex(this.index)
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.position, 3))
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.color, 3))
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2))
    g.computeVertexNormals()
    const normal = crown.attributes.normal
    const v = new THREE.Vector3()
    for (const { first, dx, dz } of this.trees) {
      for (let i = 0; i < normal.count; i++) {
        v.fromBufferAttribute(normal, i).normalize()
        g.attributes.normal.setXYZ(first + i, dx * v.x - dz * v.z, v.y, dz * v.x + dx * v.z)
      }
    }
    return g
  }
}

function lobby(f: Facade, x: number, width: number, height: number, trim: number) {
  const l = x - width / 2
  const r = x + width / 2
  // Brass-framed double door, shadow line, projecting canopy and two steps.
  f.relief(l, r, SIDEWALK, height, -RECESS, -1.5, 0xe1c49c, 'door')
  for (const jamb of [l, x, r]) f.relief(jamb - 0.33, jamb + 0.33, SIDEWALK, height, -1.5, -0.3, 0xd7b680)
  // Brass nosing around a glazed marquee. Keep it shallow enough that
  // the entrance remains visible from the diagram's oblique camera.
  f.relief(l - 1, r + 1, height - .72, height, -1.5, 3.9, 0x463836)
  f.relief(l - 1.4, r + 1.4, height, height + .42, -1.5, 4.6, 0xd9ad75)
  const y = height + .45
  f.quad([l - 1, y, 4.2], [r + 1, y, 4.2], [r + 1, y, -.05], [l - 1, y, -.05],
    0xb69876, finishUV('skylight', 0, 0), finishUV('skylight', 1, 1))
  f.relief(l - 2, r + 2, SIDEWALK, SIDEWALK + 0.5, -1.5, 5.5, 0xb09d85)
  f.relief(l - 1, r + 1, SIDEWALK + 0.5, SIDEWALK + 1, -1.5, 3, trim)
}

function facadeGeometry({ w, h, radius, depth, external }: CardBody, variant: number, curtainWall: boolean) {
  const f = new Facade()
  const style = curtainWall ? CURTAIN_WALLS[variant] : STYLES[variant]
  // Leave room under the cap's bevel for a recessed fascia.
  const height = depth - Math.min(depth * .16, 3.4)
  const visible = height - SIDEWALK
  const floors = Math.max(1, Math.min(12, Math.round(visible / 11.5)))
  const pitch = visible / floors
  const brick = style.style === 'plex'
  const masonry = brick ? 'brick' : 'stone'
  const corner = Math.max(RECESS, Math.min(radius, w / 3, h / 3))
  const arc = corner - RECESS
  const sides = [
    [w / 2, h, 1, 0, w],
    [w, h / 2, 0, -1, h],
    [w / 2, 0, -1, 0, w],
    [0, h / 2, 0, 1, h],
  ]
  for (const [x, z, dx, dz, length] of sides) {
    f.orient(x, z, dx, dz)
    const end = length / 2 - corner
    const bays = Math.max(1, Math.min(FACADE_COL_BAYS, Math.round(end * 2 / style.bay)))
    const bayW = end * 2 / bays
    const halfPier = Math.min(bayW / 5, style.pierW / 2)
    f.glazing(-end, -RECESS, end, -RECESS, height, style.style, floors, 0, bays, style.glass)
    // A recessed cornice and a broad stone water table bookend the glazing.
    f.relief(-end, end, height, depth, -RECESS, -.32, style.trim, 'cornice', bays / 2)
    f.relief(-end, end, 0, SIDEWALK + .68, -RECESS, -.08, curtainWall ? 0xa9c3d9 : 0xb29b82, 'stone', bays / 2)
    for (let i = 0; i <= bays; i++) {
      const cx = -end + i * bayW
      f.relief(cx - halfPier, cx + halfPier, SIDEWALK, height, -RECESS, -.15, style.pier,
        masonry, .18, floors * (brick ? .67 : 1))
    }
    for (let i = 1; i < floors; i++) {
      const y = SIDEWALK + pitch * i
      f.relief(-end, end, y - .67, y + .68, -RECESS, -.65, style.lintel, masonry, bays / 2, .15)
    }
    if (curtainWall) {
      // A continuous projecting sunshade and alternate bay fins cast real
      // shadows on the glazing, batched with the other façade surfaces.
      f.relief(-end, end, height - 1.1, height, -.45, 2.2, style.trim, 'cornice', bays / 2)
      for (let i = 1; i < bays; i += 2) {
        const x = -end + i * bayW
        f.relief(x - .5, x + .5, SIDEWALK + 2, height - 1.1, -.25, 1.5, style.pier, 'stone', .12, floors)
      }
    }
    if (arc > 0) {
      for (let i = 0; i < 6; i++) {
        const a = i * Math.PI / 12
        const b = (i + 1) * Math.PI / 12
        const x0 = end + arc * Math.sin(a)
        const z0 = arc * Math.cos(a) - corner
        const x1 = end + arc * Math.sin(b)
        const z1 = arc * Math.cos(b) - corner
        f.glazing(x0, z0, x1, z1, height, style.style, floors, i / 3, 1 / 3, style.glass)
        f.quad([x0, height, z0], [x1, height, z1], [x1, depth, z1], [x0, depth, z0], style.lintel)
      }
    }
    // Keep a clear patch on each side for the central cable socket.
    if (end > 42 && depth >= 18) {
      // Leave two opposite corners open on the external glass buildings
      // for diagonally arriving cables.
      const direction = external ? dx - dz : (variant + dz) % 2 === 0 ? 1 : -1
      if (dx !== 0 && bays >= 6) {
        const entry = end - (Math.floor(bays / 4) + 0.5) * bayW
        lobby(f, -direction * entry, Math.min(bayW - 2 * halfPier - 1, 13), SIDEWALK + pitch - .5, style.trim)
      }
      f.tree(direction * (end - 5), Math.min(20 - variant, depth), 0x516532, 1.3)
      if (end > 68 || dz !== 0) f.tree(direction * (end - 14), 15, 0x748343)
      if (!external && end > 60) f.tree(-direction * (end - 6), 17, 0x62772c, 1.15)
      if (end > 53 && dx !== 0) {
        const walk = direction * (end - 27)
        f.pedestrian(walk, 3, variant % 2 ? 0x36557c : 0xa34129, 0x392e24)
        if (end > 68 && dx > 0 && variant < 2) f.pedestrian(walk - 5, 4.7, 0x415447, 0xe4b26e)
      }
    }
  }
  return f.finish()
}

// The alpha channel of the relief bake masks the glass. Give each room
// its own occupancy phase, fading the light out as panes merge in mips.
const WINDOW_LIGHTS = /* glsl */ `
  #include <emissivemap_fragment>
  // Warm reflected light from the pavement in the shadow of the lip.
  totalEmissiveRadiance += diffuseColor.rgb * vec3(0.028, 0.018, 0.009);
  if (glazing > 0.0) {
    float key = room;
    float wave = sin(uStudioSeconds * (0.18 + 0.13 * key) + key * 49.0);
    float light = smoothstep(0.71, 0.88, key) * (0.07 + 0.36 * smoothstep(-0.3, 0.75, wave));
    totalEmissiveRadiance += vec3(0.87, 0.42, 0.13) * glazing * light;
  }
`

/** A single draw per building. Share dimensional variants through the
 * scene's slab cache. Opacity is per node, the atlas belongs to the city. */
export function buildArchitecture(
  opts: CardBody,
  cache?: Map<string, THREE.BufferGeometry>,
  used?: Set<string>,
  time: THREE.IUniform<number> = { value: 0 },
  night = false,
  curtainWall = false,
): THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> {
  const { w, h, depth, radius, kind, external, id } = opts
  const hash = fnv1a(id)
  const variant = curtainWall ? (external ? 2 : kind === 'system' ? 0 : 1)
    : external ? 3 : kind === 'system' ? 0 : hash % 3
  const key = `architecture|${curtainWall ? 'curtain' : 'stone'}|${w}|${h}|${depth}|${radius}|${variant}`
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.86 })
  dressCityMaterial(mat, 'strip')
  mat.onBeforeCompile = shader => {
    shadeCanopy(shader)
    shadeArchitecture(shader, night, true)
    shader.uniforms.uStudioSeconds = time
    shader.uniforms.uBlockSeed = { value: (hash % 1024) / 16 }
    shader.fragmentShader = 'uniform float uStudioSeconds;\nuniform float uBlockSeed;\n' +
      shader.fragmentShader.replace('#include <emissivemap_fragment>', WINDOW_LIGHTS)
  }
  if (curtainWall) mat.color.setRGB(.79, .95, 1.1)
  mat.customProgramCacheKey = () => 'studio-windows-2'
  return cardMesh(key, () => facadeGeometry(opts, variant, curtainWall), mat, cache, used)
}
