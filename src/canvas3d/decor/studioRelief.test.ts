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
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildCityBackground, disposeBackground, frontageOffsets, setbackLot } from './backgrounds'
import { cityFacadeTextures, disposeCityFacadeTextures, facadeAtlasData } from './cityFacade'
import { CITY_SUN } from './cityShade'
import bake from './studioRelief.json'
import { finishUV, studioRelief, type StudioFinish } from './studioRelief'

afterEach(disposeCityFacadeTextures)

describe('Studio architecture bake', () => {
  it('keeps directional relief and glass masks independent across all mipmapped layers', () => {
    const atlas = studioRelief()
    expect(atlas.generateMipmaps).toBe(true)
    expect(atlas.minFilter).toBe(THREE.LinearMipmapLinearFilter)
    expect(atlas.wrapS).toBe(THREE.RepeatWrapping)
    expect(atlas.wrapT).toBe(THREE.RepeatWrapping)
    const { width, height, depth, data } = atlas.image
    expect([width, height, depth]).toEqual([128, 128, 14])
    expect(data!.byteLength).toBe(width * height * depth * 4)
    expect(bake.data.length).toBeLessThan(200_000)
    expect(Object.values(bake.layers)).toEqual(Array.from({ length: depth }, (_, i) => i))
    const windows = ['plex', 'grey', 'office', 'tower', 'skylight', 'door', 'shop']
    expect(Object.keys(bake.layers).slice(0, 4)).toEqual(windows.slice(0, 4))
    for (const [name, index] of Object.entries(bake.layers)) {
      let glass = 0, relief = 0
      const start = index * width * height * 4
      for (let i = start; i < start + width * height * 4; i += 4) {
        if (data![i + 3] >= 128) glass++
        if (Math.abs(data![i + 1] - 130) > 14) relief++
      }
      expect(relief, name).toBeGreaterThan(500)
      if (windows.includes(name)) expect(glass, name).toBeGreaterThan(width * height * .2)
      else expect(glass, name).toBe(0)
      expect(glass, name).toBeLessThan(width * height * .8)
      if (index < 4) continue
      // Mirror the shader's layer lookup at both extremes, including the plaza.
      for (const p of [0, 1]) {
        const [u, v] = finishUV(name as StudioFinish, p * 6, p * 12)
        expect(u).toBeGreaterThan(.9375)
        expect(v).toBeLessThan(1)
        expect(Math.floor((v * 512 - 352) / 16) + 4, name).toBe(index)
      }
    }
  })

  it('shares the card and city texture and releases it exactly once with the atlas', () => {
    const a = studioRelief()
    const dispose = vi.fn()
    a.addEventListener('dispose', dispose)
    expect(studioRelief()).toBe(a)
    disposeCityFacadeTextures()
    disposeCityFacadeTextures()
    expect(dispose).toHaveBeenCalledOnce()
    expect(studioRelief()).not.toBe(a)
  })

  it('preserves every paving, water, flag and neutral texel in the reduced maps', () => {
    const full = facadeAtlasData('full')
    const strip = facadeAtlasData('strip')
    for (const key of ['color', 'rough', 'normal'] as const) {
      const expected = new Uint8Array(64 * 512 * 4)
      for (let y = 0; y < 512; y++) {
        const end = (y + 1) * 512 * 4
        expected.set(full[key].subarray(end - 64 * 4, end), y * 64 * 4)
      }
      expect(strip[key].length).toBe(expected.length)
      expect(strip[key].every((v, i) => v === expected[i]), key).toBe(true)
    }
  })

  it('uses the strip in the sunlit city and offsets all five upper shafts from their lower windows', () => {
    const city = buildCityBackground({
      hole: { x: 60, z: -40, w: 900, h: 560 }, radius: 2300, baseY: -30, seed: 7, sun: CITY_SUN,
      makeMat: () => new THREE.MeshStandardMaterial({ vertexColors: true }),
    })
    try {
      const towers = city.group.children.find(m => m.userData.bgPart === 'city-west')
      if (!(towers instanceof THREE.Mesh)) throw new Error('Missing west district')
      const mat = towers.material as THREE.MeshStandardMaterial
      const strip = cityFacadeTextures('strip').map
      expect(mat.map).toBe(strip)
      expect(strip.image.width).toBe(64)
      expect(mat.customProgramCacheKey()).toBe('city-skyline')
      const shader = {
        uniforms: {}, vertexShader: THREE.ShaderLib.standard.vertexShader,
        fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      } as THREE.WebGLProgramParametersWithUniforms
      mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer)
      expect(shader.uniforms.uStudioRelief.value).toBe(studioRelief())
      expect(shader.uniforms.cityHeight.value).toBeInstanceOf(THREE.DataTexture)
      const uv: THREE.BufferAttribute = towers.geometry.attributes.uv
      let faces = 0
      for (let i = 0; i < uv.count; i++) {
        // Each top-left corner is seven bays across and 15 floors above
        // the start of the tower strip. Four sides on five upper shafts.
        if (uv.getX(i) === 21 / 32 && uv.getY(i) === 31 / 32) faces++
      }
      expect(faces).toBe(20)
    } finally {
      disposeBackground(city)
    }
  })
})

describe('street-front clearances', () => {
  const lot = { x: 0, z: 0, w: 40, d: 40 }

  it('keeps the waterfront corner open when two streets claim the same frontage', () => {
    const corner = { x: 0, z: 0, w: 33, d: 23 }
    const second = { x: -8, z: -1, w: 28, d: 21 }
    const offsets = frontageOffsets(second, false, [corner], 66)
    expect(offsets).toEqual([-25, 27])
    // The river can rule out the nearer candidate. Either choice must
    // keep both roofs apart and leave space for their exterior stairs.
    for (const dz of offsets) expect(Math.abs(second.z + dz)).toBeGreaterThanOrEqual(26)
    expect(frontageOffsets(second, false, [corner, { ...corner, z: -35 }], 45)).toEqual([27])
    expect(frontageOffsets(second, true, [corner], 20)).toEqual([])
    expect(frontageOffsets(lot, true, [{ ...lot, z: 60 }], 66)).toEqual([0])
  })

  it.each([[0, 20], [0, -20], [20, 0], [-20, 0], [0, 0]])('leaves room for both cornices at %i, %i', (x, z) => {
    const front = { x, z, w: 18, d: 18 }
    const back = setbackLot(lot, [front])
    const dx = Math.abs(back.x - x) - (back.w + front.w) / 2
    const dz = Math.abs(back.z - z) - (back.d + front.d) / 2
    expect(Math.max(dx, dz)).toBeGreaterThanOrEqual(3)
    expect(Math.abs(back.x) + back.w / 2).toBeLessThanOrEqual(lot.w / 2)
    expect(Math.abs(back.z) + back.d / 2).toBeLessThanOrEqual(lot.d / 2)
    expect(setbackLot(back, [front])).toBe(back)
  })
})
