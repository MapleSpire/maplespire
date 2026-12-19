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
import { describe, expect, it } from 'vitest'
import { buildPatchPanel } from './patchPanel'

const panel = { w: 184, h: 122, depth: 22, radius: 14, id: 'bookings', kind: 'system', external: false, light: false }

describe('Neon City patch panel', () => {
  it.each([
    panel,
    { ...panel, w: 80, h: 60, depth: 14, external: true },
    { ...panel, w: 600, h: 300, depth: 36, light: true, kind: 'app', radius: 2 },
  ])('has a bounded single mesh with outward-facing normals at $w × $h', opts => {
    const mesh = buildPatchPanel(opts)
    const g = mesh.geometry
    expect(mesh.material.transparent).toBe(false)
    expect(mesh.castShadow && mesh.receiveShadow).toBe(true)
    expect(g.groups).toHaveLength(0)
    expect(g.index!.count / 3).toBeLessThan(1200)
    const { position, normal, uv, color } = g.attributes
    for (const a of [normal, color, uv]) expect(a.count).toBe(position.count)
    const triangle = new THREE.Triangle()
    const v = new THREE.Vector3()
    const n = new THREE.Vector3()
    let agreement = 1
    for (let i = 0; i < g.index!.count; i += 3) {
      const a = g.index!.getX(i)
      triangle.a.fromBufferAttribute(position, a)
      triangle.b.fromBufferAttribute(position, g.index!.getX(i + 1))
      triangle.c.fromBufferAttribute(position, g.index!.getX(i + 2))
      agreement = Math.min(agreement, triangle.getNormal(n).dot(v.fromBufferAttribute(normal, a)))
    }
    expect(agreement).toBeGreaterThan(0.92)
    g.computeBoundingBox()
    const { min, max } = g.boundingBox!
    expect(min.y).toBe(0)
    expect(max.y).toBeCloseTo(opts.depth + 9.36, 3)
    expect(Math.min(min.x, min.z)).toBeGreaterThanOrEqual(-1)
    expect(Math.max(max.x - opts.w, max.z - opts.h)).toBeLessThanOrEqual(1)
    mesh.geometry.dispose()
    mesh.material.dispose()
  })

  it('keeps the upper-right button, label and lower stripe free of lid hardware', () => {
    const mesh = buildPatchPanel(panel)
    const { w, h, depth } = panel
    const hardware = (x: number, z: number) =>
      new THREE.Raycaster(new THREE.Vector3(x, depth + 15, z), new THREE.Vector3(0, -1, 0), 0, 7).intersectObject(mesh).length
    expect(hardware(12, 11)).toBeGreaterThan(0)
    expect(hardware(23, 10)).toBeGreaterThan(0)
    for (const [x, z] of [[w - 25, 25], [w / 2, h / 2], [w / 2, 11], [w - 11, h - 4]]) {
      expect(hardware(x, z)).toBe(0)
    }
    const thresholds = new Set<number>()
    const uv = mesh.geometry.getAttribute('uv')
    for (let i = 0; i < uv.count; i++) if (uv.getY(i) > 0) thresholds.add(uv.getY(i))
    expect(thresholds.size).toBeGreaterThanOrEqual(8)
    mesh.geometry.dispose()
    mesh.material.dispose()
  })

  it('uses a shared clock and one meter shader with distinct phases on geometrically identical panels', () => {
    const seconds = { value: 2 }
    const cache = new Map<string, THREE.BufferGeometry>()
    const used = new Set<string>()
    const compile = (opts: typeof panel) => {
      const mesh = buildPatchPanel(opts, cache, used, seconds)
      const shader = {
        uniforms: {},
        vertexShader: THREE.ShaderLib.standard.vertexShader,
        fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      } as THREE.WebGLProgramParametersWithUniforms
      mesh.material.onBeforeCompile(shader, {} as THREE.WebGLRenderer)
      expect(mesh.userData.sharedGeometry).toBe(true)
      const key = mesh.material.customProgramCacheKey()
      mesh.material.dispose()
      return { key, ...shader, g: mesh.geometry }
    }
    const a = compile(panel)
    used.clear()
    const b = compile({ ...panel, id: 'flights' })
    expect(used).toEqual(new Set(cache.keys()))
    expect(a.g).toBe(b.g)
    expect(a.key).toBe(b.key)
    expect(a.vertexShader).toContain('vPanel = uv;')
    expect(a.fragmentShader).toContain('totalEmissiveRadiance +=')
    expect(a.uniforms.uPanelSeconds).toBe(seconds)
    expect(b.uniforms.uPanelSeconds).toBe(seconds)
    expect(a.uniforms.uPanelPhase.value).not.toBe(b.uniforms.uPanelPhase.value)
    for (const change of [{ depth: 29 }, { external: true }, { light: true }, { kind: 'app' }]) {
      const other = compile({ ...panel, ...change })
      expect(other.g).not.toBe(a.g)
      expect(other.key).toBe(a.key)
    }
    for (const geometry of cache.values()) geometry.dispose()
  })
})
