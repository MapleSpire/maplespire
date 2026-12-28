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
import { themeSkin } from '../../themes/registry'
import { resolve3dPalette } from '../palette'
import { dressPlanting, foliageOf, wearFoliage } from './foliage'

const of = (id: string) => {
  const skin = themeSkin(id, 'light')
  return foliageOf(skin, resolve3dPalette(skin))
}

describe('the plants of a theme', () => {
  it('are drawn, cut out of the matter of its shapes, or natural', () => {
    expect(of('slate').kind).toBe('natural')
    expect(of('graffiti').kind).toBe('drawn')
    const c4 = of('c4'), plain = of('default')
    if (c4.kind !== 'cut' || plain.kind !== 'cut') throw new Error('expected plants cut out of the matter of the shapes')
    const hue = new THREE.Color(c4.shade).getHSL({ h: 0, s: 0, l: 0 })
    expect(hue.h, 'C4 is blue').toBeCloseTo(0.58, 1)
    expect(hue.s).toBeGreaterThan(0.3)
    expect(new THREE.Color(plain.light).getHSL({ h: 0, s: 0, l: 0 }).l, 'the plain theme is white card').toBeGreaterThan(0.9)
    expect(foliageOf(null, null).kind).toBe('natural')
  })

  it.each(['standard', 'basic'] as const)('repaint a %s material after its own shader', (name) => {
    const mat = name === 'standard' ? new THREE.MeshStandardMaterial() : new THREE.MeshBasicMaterial()
    dressPlanting(mat)
    const plainKey = mat.customProgramCacheKey()
    wearFoliage(mat, of('c4'))
    // two themes in one session must not share a program
    expect(mat.customProgramCacheKey()).not.toBe(plainKey)
    const { vertexShader, fragmentShader } = THREE.ShaderLib[name === 'standard' ? 'physical' : 'basic']
    const shader = { vertexShader, fragmentShader, uniforms: {} } as unknown as THREE.WebGLProgramParametersWithUniforms
    mat.onBeforeCompile(shader, null as unknown as THREE.WebGLRenderer)
    expect(shader.uniforms.canopyAtlas).toBeDefined()
    expect(shader.uniforms.plantShade.value).toBeInstanceOf(THREE.Color)
    expect(shader.vertexShader).toContain('vPlant = (modelMatrix * plantAt).xyz')
    // the last word before the pixel is written
    const paint = shader.fragmentShader.indexOf('outgoingLight = mix(plantShade')
    expect(paint).toBeGreaterThan(shader.fragmentShader.indexOf('vBough.x > -.5'))
    expect(shader.fragmentShader.indexOf('#include <opaque_fragment>')).toBeGreaterThan(paint)
  })

  it('leave a natural plant alone', () => {
    const mat = new THREE.MeshStandardMaterial()
    dressPlanting(mat)
    const compile = mat.onBeforeCompile
    wearFoliage(mat, { kind: 'natural' })
    expect(mat.onBeforeCompile).toBe(compile)
  })
})
