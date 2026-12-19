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
import { fnv1a } from '../decor/decorSpec'
import { cardMesh, type CardBody } from './cardMesh'

type Panel = CardBody & { light: boolean }
type Edge = { x: number; z: number; nx: number; nz: number }
type Point = [number, number, number]

const RUBBER = 0x17181d
const STEEL = 0xbcb3ab
const BRONZE = 0x65504a
const CHROME = 0xf0e6dc
const CYAN = 0x38fcf0

/** Walk the same quadratic corners as the lid. The outer ring carries
 * the normals used to inset the gasket and round the metal shoulders. */
function perimeter(w: number, h: number, radius: number) {
  const points: Edge[] = []
  const r = Math.min(Math.max(radius, 5), w / 3, h / 3)
  for (const [x, z, dx, dz] of [[w - r, h - r, 1, 0], [w - r, r, 0, -1], [r, r, -1, 0], [r, h - r, 0, 1]]) {
    for (let i = 0; i <= 6; i++) {
      const t = i / 6
      const u = 1 - t
      const len = Math.hypot(t, u)
      const a = r * (1 - u * u)
      const b = r * (1 - t * t)
      points.push({
        x: x + dx * a - dz * b, z: z + dz * a + dx * b,
        nx: (dx * t - dz * u) / len, nz: (dz * t + dx * u) / len,
      })
    }
  }
  return points
}

/** One indexed mesh. The UV channels carry surface roughness and an
 * optional LED threshold. All pieces share the same standard material. */
class Casing {
  private positions: number[] = []
  private normals: number[] = []
  private colors: number[] = []
  private parts: number[] = []
  private index: number[] = []
  private tone = new THREE.Color()

  private vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, roughness: number, led = 0) {
    this.positions.push(x, y, z)
    this.normals.push(nx, ny, nz)
    this.colors.push(this.tone.r, this.tone.g, this.tone.b)
    this.parts.push(roughness, led)
  }

  band(path: Edge[], y0: number, inset0: number, y1: number, inset1: number, color: number, roughness: number) {
    const start = this.positions.length / 3
    this.tone.setHex(color)
    const hyp = Math.hypot(y1 - y0, inset1 - inset0)
    const k = (y1 - y0) / hyp
    const ny = (inset1 - inset0) / hyp
    for (let j = 0; j < path.length; j++) {
      const { x, z, nx, nz } = path[j]
      this.vertex(x - nx * inset0, y0, z - nz * inset0, nx * k, ny, nz * k, roughness)
      this.vertex(x - nx * inset1, y1, z - nz * inset1, nx * k, ny, nz * k, roughness)
      const a = start + 2 * j
      const b = start + 2 * ((j + 1) % path.length)
      this.index.push(a, b, a + 1, b, b + 1, a + 1)
    }
  }

  plate(points: Point[], normal: Point, color: number, roughness: number, led = 0) {
    const n = this.positions.length / 3
    this.tone.setHex(color)
    for (const p of points) this.vertex(...p, ...normal, roughness, led)
    for (let i = 2; i < points.length; i++) this.index.push(n, n + i - 1, n + i)
  }

  decal(x: number, y: number, z: number, w: number, h: number, color: number, led = 0) {
    this.plate([[x, y, z + h], [x + w, y, z + h], [x + w, y, z], [x, y, z]], [0, 1, 0], color, 0.88, led)
  }

  screw(x: number, y: number, z: number, r: number, dial = false) {
    const path: Edge[] = []
    const face: Point[] = []
    for (let i = 0; i < 12; i++) {
      const a = i * Math.PI / 6
      const nx = Math.sin(a)
      const nz = Math.cos(a)
      path.push({ x: x + r * nx, z: z + r * nz, nx, nz })
      face.push([x + r * 0.72 * nx, y + 1.25, z + r * 0.72 * nz])
    }
    this.band(path, y, 0, y + 0.4, 0, RUBBER, 0.46)
    this.band(path, y + 0.4, 0, y + 1.25, r * 0.28, CHROME, 0.24)
    this.plate(face, [0, 1, 0], dial ? RUBBER : STEEL, dial ? 0.88 : 0.38)
    if (dial) {
      this.decal(x - 0.55, y + 1.36, z - r * 0.64, 1.1, r * 0.65, CHROME)
      for (let i = -2; i <= 2; i++) {
        const a = i * Math.PI / 4
        this.decal(x + 7.3 * Math.sin(a) - 0.6, y + 0.32, z - 7.3 * Math.cos(a) - 0.6, 1.2, 1.2, BRONZE)
      }
    } else if (x > 12) this.decal(x - 0.45, y + 1.36, z - r * 0.56, 0.9, r * 1.12, RUBBER)
    else this.decal(x - r * 0.56, y + 1.36, z - 0.45, r * 1.12, 0.9, RUBBER)
  }

  finish() {
    const g = new THREE.BufferGeometry()
    g.setIndex(this.index)
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3))
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3))
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3))
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.parts, 2))
    return g
  }
}

function faceplate(f: Casing, x: number, z: number, dx: number, dz: number, span: number, depth: number) {
  const at = (u: number, y: number, v: number): Point => [x + dx * u - dz * v, y, z + dz * u + dx * v]
  const front: Point = [-dz, 0, dx]
  const panel = (l: number, r: number, b: number, t: number, v: number, color: number, roughness: number, led = 0) =>
    f.plate([at(l, b, v), at(r, b, v), at(r, t, v), at(l, t, v)], front, color, roughness, led)
  const metal = (l: number, r: number, b: number, t: number, v: number, color: number) => {
    panel(l, r, b, t, v, color, 0.34)
    f.plate([at(l, b, -1), at(l, b, v), at(l, t, v), at(l, t, -1)], [-dx, 0, -dz], BRONZE, 0.35)
    f.plate([at(r, b, v), at(r, b, -1), at(r, t, -1), at(r, t, v)], [dx, 0, dz], BRONZE, 0.35)
    f.plate([at(l, t, v), at(r, t, v), at(r, t, -1), at(l, t, -1)], [0, 1, 0], STEEL, 0.3)
  }

  const lo = 3.5
  const hi = depth - 5.3
  const mount = Math.min(span * 0.42, 23)
  // A rubberised socket channel with two machined lips. Cable ferrules
  // seat directly in it, leaving free space for off-centre anchors.
  metal(-mount, mount, lo, hi, 0.4, CHROME)
  panel(-mount + 1, mount - 1, lo + 0.75, hi - 0.75, 0.65, 0x504943, 0.52)
  if (mount > 16 && hi - lo > 8) {
    for (const u of [5 - mount, mount - 5]) {
      // Sockets flanking the central ferrule. The raised rims catch the key light.
      for (const [r, v, color] of [[2.9, 0.84, STEEL], [2.05, 1, RUBBER]]) {
        const face: Point[] = []
        for (let i = 0; i < 8; i++) {
          const a = i * Math.PI / 4
          face.push(at(u + r * Math.cos(a), (lo + hi) / 2 + r * Math.sin(a), v))
        }
        f.plate(face, front, color, 0.46)
      }
    }
  }
  if (span < 67) return
  const end = span / 2 - 2
  const start = mount + 5
  const count = Math.min(8, Math.floor((end - start) / 4))
  if (count < 2) return
  const pitch = (end - start) / count
  for (const dir of [-1, 1]) {
    const a = dir > 0 ? start : -end
    const b = dir > 0 ? end : -start
    panel(a, b, lo + 0.5, hi - 0.5, 0.05, RUBBER, 0.65)
    for (let i = 0; i < count; i++) {
      const p = a + pitch * i
      if (dir > 0 && dx !== 0) {
        const color = i < count * 0.6 ? CYAN : i < count * 0.8 ? 0xffac1b : 0xfc4889
        panel(p + 0.8, p + pitch - 0.8, lo + 1.6, hi - 1.6, 0.3, color, 0.32, (i + 1) / count)
      } else {
        metal(p + 0.45, p + pitch * 0.49, lo + 0.5, hi - 0.5, 0.9, STEEL)
      }
    }
  }
}

function panelGeometry({ w, h, radius, depth, light, external }: Panel, dial: boolean) {
  const f = new Casing()
  const path = perimeter(w, h, radius)
  const shell = light ? 0xd1d9dd : external ? 0xa98633 : 0xd28c20
  // Rubber foot, rolled bottom edge, enamel shell and a recessed gasket
  // beneath the lid. The ceramic lid's bevel extends below its origin.
  f.band(path, 0, 3, 2.2, 3, RUBBER, 0.77)
  f.band(path, 2.2, 3, 3.4, 0.5, BRONZE, 0.3)
  f.band(path, 3.4, 0.5, depth - 6.3, 0.5, shell, 0.48)
  f.band(path, depth - 6.3, 0.5, depth - 5.7, 1, STEEL, 0.26)
  f.band(path, depth - 5.7, 1, depth - 4.3, 1, RUBBER, 0.65)
  f.band(path, depth - 4.3, 1, depth, 0.6, shell, 0.51)
  const r = Math.max(5, radius)
  faceplate(f, w / 2, h, 1, 0, w - 2 * r, depth)
  faceplate(f, w / 2, 0, -1, 0, w - 2 * r, depth)
  faceplate(f, w, h / 2, 0, -1, h - 2 * r, depth)
  faceplate(f, 0, h / 2, 0, 1, h - 2 * r, depth)

  // Leave the expand button (upper right), label area and bottom stripe free.
  const y = depth + 8
  f.screw(12, y, 11, dial ? 5.5 : 3.1, dial)
  f.screw(11, y, h - 10, 2.8)
  f.screw(w - 11, y, h - 10, 2.8)
  if (w >= 120 && h >= 84) {
    f.decal(21, y + 0.32, 7, 24, 8, RUBBER)
    for (let i = 0; i < 4; i++) {
      f.decal(22.5 + 5.7 * i, y + 0.5, 8.3, 4.1, 5.4, i < 3 ? CYAN : 0xff8650, (i + 1) / 4)
    }
  }
  return f.finish()
}

const METER = /* glsl */ `
  #include <emissivemap_fragment>
  if (vPanel.y > 0.0) {
    float t = uPanelSeconds * 3.0 + uPanelPhase;
    float level = 0.58 + 0.24 * sin(t) + 0.18 * sin(t * 1.68) + 0.09 * sin(t * 3.56);
    float power = smoothstep(vPanel.y - 0.1, vPanel.y + 0.07, level);
    totalEmissiveRadiance += diffuseColor.rgb * (0.025 + 2.1 * power);
    diffuseColor.rgb *= 0.07;
  }
`

export function buildPatchPanel(
  opts: Panel,
  cache?: Map<string, THREE.BufferGeometry>,
  used?: Set<string>,
  time: THREE.IUniform<number> = { value: 0 },
): THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> {
  const { w, h, depth, radius, id, kind, external, light } = opts
  const dial = kind === 'system' && w >= 120 && h >= 84
  const key = `panel|${w}|${h}|${depth}|${radius}|${dial}|${external}|${light}`
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true })
  const phase = (fnv1a(id) % 1024) * Math.PI / 512
  mat.onBeforeCompile = shader => {
    shader.uniforms.uPanelSeconds = time
    shader.uniforms.uPanelPhase = { value: phase }
    shader.vertexShader = 'varying vec2 vPanel;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>', '#include <begin_vertex>\nvPanel = uv;',
    )
    shader.fragmentShader = 'varying vec2 vPanel;\nuniform float uPanelSeconds;\nuniform float uPanelPhase;\n' +
      shader.fragmentShader
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = vPanel.x;')
        .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = vPanel.x < 0.4 ? 0.45 : 0.04;')
        .replace('#include <emissivemap_fragment>', METER)
  }
  mat.customProgramCacheKey = () => 'neon-panel-1'
  return cardMesh(key, () => panelGeometry(opts, dial), mat, cache, used)
}
