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
import { afterAll, describe, expect, it } from 'vitest'
import { disposeCityFacadeTextures } from '../decor/cityFacade'
import { buildArchitecture } from './architecture'
import { finishLabelPlate, finishStudioLip } from './cardFinish'

const block = { w: 200, h: 140, depth: 38, radius: 14, id: 'travel', external: false, kind: 'system' }

afterAll(disposeCityFacadeTextures)

describe('Studio architecture', () => {
  it('keeps the satin plate opaque and preserves the label colour on light and dark cards', () => {
    for (const color of [0xfdf8e9, 0x201e1c]) {
      const cap = new THREE.MeshPhysicalMaterial({ color })
      const lip = new THREE.MeshPhysicalMaterial({ color, transmission: .75 })
      finishLabelPlate(cap, block.w, block.h, block.radius)
      finishStudioLip(lip)
      expect(cap.color.getHex()).toBe(color)
      expect(cap.clearcoat).toBeGreaterThan(0)
      expect(lip.transmission).toBe(0)
      expect(cap.transparent || lip.transparent).toBe(false)
      cap.dispose()
      lip.dispose()
    }
  })

  it('faces the street on all four sides and around the corner, without obstructing the central socket', () => {
    const building = buildArchitecture(block)
    const street = (x: number, z: number, dx: number, dz: number) =>
      new THREE.Raycaster(new THREE.Vector3(x, 14, z), new THREE.Vector3(dx, 0, dz).normalize())
        .intersectObject(building)[0]?.distance
    for (const distance of [street(100, -10, 0, 1), street(100, 150, 0, -1), street(-10, 70, 1, 0), street(210, 70, -1, 0)]) {
      expect(distance).toBeGreaterThanOrEqual(10)
      expect(distance).toBeLessThanOrEqual(12.001)
    }
    expect(street(200, 140, -1, -1)).toBeCloseTo(Math.sqrt(2) * 14 - 12, 4)
    building.geometry.dispose()
    building.material.dispose()
  })

  it.each([
    block,
    { ...block, w: 80, h: 55, depth: 12, radius: 0, external: true },
    { ...block, w: 1800, h: 1600, depth: 65, radius: 30, kind: 'app' },
  ])('fits the slab and plinth with a bounded, indexed PBR mesh at $w × $h', (opts) => {
    const building = buildArchitecture(opts)
    expect(building.castShadow && building.receiveShadow).toBe(true)
    const g = building.geometry
    expect(g.groups).toHaveLength(0)
    expect(g.index!.count / 3).toBeLessThan(1700)
    const m = building.material
    expect(m.transparent).toBe(false)
    expect(m.vertexColors).toBe(true)
    expect([m.map, m.normalMap, m.roughnessMap].every(t => t instanceof THREE.DataTexture)).toBe(true)
    const { normal, position, color, uv } = g.attributes
    for (const a of [normal, color, uv]) expect(a.count).toBe(position.count)
    expect(uv.array.every(n => n >= 0 && n <= 1)).toBe(true)
    const v = new THREE.Vector3()
    let minNormal = 1
    for (let i = 0; i < normal.count; i++) minNormal = Math.min(minNormal, v.fromBufferAttribute(normal, i).length())
    expect(minNormal).toBeCloseTo(1, 5)
    g.computeBoundingBox()
    const { min, max } = g.boundingBox!
    expect([min.y, max.y]).toEqual([0, opts.depth])
    expect(Math.min(min.x, min.z)).toBeGreaterThanOrEqual(-7)
    expect(max.x).toBeLessThanOrEqual(opts.w + 7)
    expect(max.z).toBeLessThanOrEqual(opts.h + 7)
    g.dispose()
    m.dispose()
  })

  it('isolates the C4 curtain walls from an equally sized Studio building', () => {
    const cache = new Map<string, THREE.BufferGeometry>()
    const studio = buildArchitecture(block, cache)
    const c4 = buildArchitecture(block, cache, undefined, undefined, false, true)
    expect(c4.geometry).not.toBe(studio.geometry)
    expect(c4.geometry.index!.count).toBeGreaterThan(studio.geometry.index!.count)
    expect(c4.material.map).toBe(studio.material.map)
    for (const mesh of [studio, c4]) {
      mesh.geometry.dispose()
      mesh.material.dispose()
    }
  })

  it('reuses only matching geometry and registers cache hits each build, keeping mutations per instance', () => {
    const cache = new Map<string, THREE.BufferGeometry>()
    const used = new Set<string>()
    const one = buildArchitecture(block, cache, used)
    expect(one.userData.sharedGeometry).toBe(true)
    expect(used.size).toBe(1)
    used.clear()
    const two = buildArchitecture({ ...block, id: 'other-system' }, cache, used)
    expect(two.geometry).toBe(one.geometry)
    expect(used).toEqual(new Set(cache.keys()))
    two.material.opacity = 0.1
    expect(one.material.opacity).toBe(1)
    expect(two.material.map).toBe(one.material.map)
    const variants = [{ depth: 39 }, { w: 210 }, { h: 145 }, { radius: 10 }, { external: true }]
    for (const change of variants) {
      const variant = buildArchitecture({ ...block, ...change }, cache, used)
      expect(variant.geometry).not.toBe(one.geometry)
      variant.material.dispose()
    }
    expect(used.size).toBe(variants.length + 1)
    expect(used).toEqual(new Set(cache.keys()))
    for (const geometry of cache.values()) geometry.dispose()
    one.material.dispose()
    two.material.dispose()
  })

  it('uses one window shader for different blocks with a shared clock and a static fallback', () => {
    const seconds = { value: 0 }
    const compile = (id: string, clock?: THREE.IUniform<number>) => {
      const mesh = buildArchitecture({ ...block, id }, undefined, undefined, clock)
      const shader = {
        uniforms: {},
        vertexShader: THREE.ShaderLib.standard.vertexShader,
        fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      } as THREE.WebGLProgramParametersWithUniforms
      mesh.material.onBeforeCompile(shader, {} as THREE.WebGLRenderer)
      const key = mesh.material.customProgramCacheKey()
      mesh.geometry.dispose()
      mesh.material.dispose()
      return { key, ...shader }
    }
    const a = compile('a', seconds)
    const b = compile('b', seconds)
    const c = compile('c')
    expect(a.key).toBe(b.key)
    expect(a.key).toBe(c.key)
    expect(a.fragmentShader).toBe(c.fragmentShader)
    expect(a.fragmentShader).toContain('glazing * light')
    expect(a.vertexShader).toContain('vBough')
    expect(a.uniforms.canopyAtlas.value).toBe(b.uniforms.canopyAtlas.value)
    expect(a.uniforms.uBlockSeed.value).not.toBe(b.uniforms.uBlockSeed.value)
    seconds.value = 9
    expect(a.uniforms.uStudioSeconds.value).toBe(9)
    expect(b.uniforms.uStudioSeconds.value).toBe(9)
    expect(c.uniforms.uStudioSeconds.value).toBe(0)
  })
})
