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

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as THREE from 'three'
import { expect, it } from 'vitest'
import { canopyTexture, disposeCanopyTexture, LEAF_SPAN, LEAF_U, LEAF_V } from './foliage'
import { montRoyalGeometry } from './backgrounds'
import { decodeGlbGeometry } from './glbAssets'

const bytes = readFileSync(fileURLToPath(new URL('./assets/mont-royal.glb', import.meta.url)))
const mesh = decodeGlbGeometry(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
const uv = mesh.getAttribute('uv')
const position = mesh.getAttribute('position')
const index = mesh.getIndex()!

it('keeps the foliage tag separate from the terrain, water and lit steel after Blender flips V', () => {
  const tag = (i: number) => uv.getY(i) > .6 ? 'leaf' : uv.getX(i).toFixed(1)
  const counts = new Map<string, number>()
  const mapped = montRoyalGeometry({ geometry: mesh, map: null, normalMap: null, roughness: .88 },
    { x: 0, z: 0, r: 100 }, 0)
  const atlas = mapped.getAttribute('uv')
  let mixed = 0
  let broad = 0
  let fir = 0
  let invalid = 0
  const leaders = new Map<number, number>()
  for (let i = 0; i < index.count; i += 3) {
    const ids = [index.getX(i), index.getX(i + 1), index.getX(i + 2)]
    const a = tag(ids[0])
    if (a !== tag(ids[1]) || a !== tag(ids[2])) mixed++
    counts.set(a, (counts.get(a) ?? 0) + 1)
    if (a !== 'leaf') continue
    const u = ids.map(j => (atlas.getX(j) - LEAF_U) / LEAF_SPAN)
    const v = ids.map(j => (atlas.getY(j) - LEAF_V) / LEAF_SPAN)
    // A branch covers half a tile per triangle. A raised leader has four
    // triangles meeting at the midpoint of the broadleaf tile. Losing the
    // V=.64 corners previously turned a whole branch into an opaque square.
    const area = Math.abs((u[1]-u[0]) * (v[2]-v[0]) - (u[2]-u[0]) * (v[1]-v[0]))
    const peak = v.indexOf(.5)
    if (peak >= 0) {
      const j = ids[peak]
      leaders.set(j, (leaders.get(j) ?? 0) + 1)
      if (area !== .25 || u[peak] !== .25 || Math.min(...u) < 0 || Math.max(...u) > .5) invalid++
      broad++
    } else {
      if (Math.min(...u) === 0) broad++
      else if (Math.min(...u) === .5) fir++
      if (area !== .5 || Math.max(...u) - Math.min(...u) !== .5 || Math.min(...v) !== 0 || Math.max(...v) !== 1) invalid++
    }
  }
  expect(leaders.size).toBeGreaterThan(450)
  expect(new Set(leaders.values())).toEqual(new Set([4]))
  expect(mixed).toBe(0)
  expect(invalid).toBe(0)
  expect([...counts.keys()].sort()).toEqual(['0.1', '0.5', '0.9', 'leaf'])
  expect(broad + fir).toBe(counts.get('leaf'))
  expect(broad).toBeGreaterThan(5500)
  expect(fir).toBeGreaterThan(800)
  const n = mapped.getAttribute('normal')
  const p = new THREE.Vector3()
  let error = 0
  for (let i = 0; i < n.count; i++) error = Math.max(error, Math.abs(1 - p.fromBufferAttribute(n, i).length()))
  expect(error).toBeLessThan(.01)
  expect(bytes.byteLength).toBeLessThan(600_000)
  mapped.dispose()
})

it('shares a mipmapped relief bake and releases it at shutdown', () => {
  const t = canopyTexture()
  expect(canopyTexture()).toBe(t)
  expect(t.generateMipmaps).toBe(true)
  const { data, width, height } = t.image
  expect(data!.length).toBe(width * height * 2)
  for (let i = 0; i < 2; i++) {
    let lit = 0
    for (let y = 0; y < height; y++) {
      for (let x = i * height; x < (i + 1) * height; x++) {
        if (data![(x+y*width)*2+1]) lit++
      }
    }
    expect(lit / (height * height)).toBeGreaterThan(.14)
    expect(lit / (height * height)).toBeLessThan(.9)
  }
  let disposed = false
  t.addEventListener('dispose', () => { disposed = true })
  disposeCanopyTexture()
  expect(disposed).toBe(true)
})


it('joins the level surface of Beaver Lake to the terrain along the entire shoreline', () => {
  // UV seams split vertices on export. Compare the actual end points of each
  // edge. Interior water edges occur twice, shoreline edges exactly once.
  const key = (v: number) => [position.getX(v), position.getY(v), position.getZ(v)].join(',')
  const lake = new Set<string>()
  const land = new Set<string>()
  const levels = new Set<number>()
  for (let i = 0; i < index.count; i += 3) {
    const u = uv.getX(index.getX(i))
    const wet = u > 1 / 3 && u < 2 / 3
    if (!wet && (u > 1 / 3 || uv.getY(index.getX(i)) > 0.60)) continue
    for (let j = 0; j < 3; j++) {
      const v = index.getX(i + j)
      const a = key(v)
      const b = key(index.getX(i + ((j + 1) % 3)))
      const edge = a < b ? a + '/' + b : b + '/' + a
      if (wet) {
        levels.add(position.getY(v))
        if (!lake.delete(edge)) lake.add(edge)
      } else {
        land.add(edge)
      }
    }
  }
  expect(levels.size).toBe(1)
  expect(lake.size).toBeGreaterThan(0)
  expect([...lake].filter(edge => !land.has(edge))).toEqual([])
})
