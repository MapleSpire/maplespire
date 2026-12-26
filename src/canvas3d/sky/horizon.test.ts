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
import { describe, expect, it, vi } from 'vitest'
import { createHorizon, fadeToHorizon } from './horizon'

type Program = Parameters<THREE.Material['onBeforeCompile']>[0]
const compile = (material: THREE.Material) => {
  const { vertexShader, fragmentShader } = THREE.ShaderLib.standard
  const program = { uniforms: {}, vertexShader, fragmentShader } as Program
  material.onBeforeCompile(program, null as unknown as THREE.WebGLRenderer)
  return program
}
const times = (text: string, part: string) => text.split(part).length - 1

describe('fadeToHorizon', () => {
  it('finds its places in the shaders of three', () => {
    const material = new THREE.MeshStandardMaterial()
    const horizon = createHorizon()
    fadeToHorizon(new THREE.Mesh(new THREE.BufferGeometry(), material), horizon)
    const program = compile(material)
    expect(program.vertexShader).toContain('vAfar = (modelMatrix * afar).xz;')
    expect(program.fragmentShader).toContain('distance(vAfar, uMiddle)')
    // the scene moves its horizon without a new program
    expect(program.uniforms.uReach).toBe(horizon.reach)
    expect(program.uniforms.uHorizon).toBe(horizon.color)
  })

  it('keeps the patch of a material and is applied once, however often it is called', () => {
    const own = vi.fn()
    const material = new THREE.MeshStandardMaterial()
    material.onBeforeCompile = own
    material.customProgramCacheKey = () => 'own'
    const root = new THREE.Group().add(
      new THREE.Mesh(new THREE.BufferGeometry(), material),
      new THREE.Mesh(new THREE.BufferGeometry(), [material]),
    )
    const horizon = createHorizon()
    fadeToHorizon(root, horizon)
    fadeToHorizon(root, horizon)
    const program = compile(material)
    expect(own).toHaveBeenCalledTimes(1)
    expect(times(program.fragmentShader, 'varying vec2 vAfar')).toBe(1)
    expect(material.customProgramCacheKey()).toBe('own|horizon')
  })

  it('leaves the materials without light alone', () => {
    const material = new THREE.MeshBasicMaterial()
    const before = material.onBeforeCompile
    fadeToHorizon(new THREE.Mesh(new THREE.BufferGeometry(), material), createHorizon())
    expect(material.onBeforeCompile).toBe(before)
  })
})
