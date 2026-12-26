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
import { avenue, deskHardware, drumHousing, instrumentRail, trayHardware } from './miniatures'

type Model = THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>

function checkModel(mesh: Model, triangleLimit: number) {
  const g = mesh.geometry
  expect(mesh.children).toHaveLength(0)
  expect(g.groups).toHaveLength(0)
  expect(g.index!.count).toBeGreaterThan(0)
  expect(g.index!.count / 3).toBeLessThan(triangleLimit)
  expect(g.index!.array.every(i => i < g.attributes.position.count)).toBe(true)
  for (const attribute of Object.values(g.attributes)) {
    expect(attribute.array.every(Number.isFinite)).toBe(true)
    expect(attribute.count).toBe(g.attributes.position.count)
  }
}

function release(mesh: Model) {
  if (mesh instanceof THREE.InstancedMesh) mesh.dispose()
  mesh.geometry.dispose()
  mesh.material.dispose()
}

describe('Tray fittings', () => {
  it.each(['wood', 'clay', 'paper-grid', 'museum', 'console'] as const)('bounds %s fittings and avoids the avenue', variant => {
    const edges = trayHardware(1300, 900, 25, variant, true)
    const board = trayHardware(100000, 6400, 25, variant, false)
    checkModel(edges, 500)
    checkModel(board, 9200)
    edges.geometry.computeBoundingBox()
    expect(edges.geometry.boundingBox!.max.y).toBeLessThan(0)
    release(edges)
    release(board)
  })
})

describe('Studio perimeter', () => {
  it.each([[240, 200], [1030, 834], [100000, 13000]])('bounds the apron and follows the corners at %i × %i', (w, h) => {
    const { streets, cars } = avenue(w, h)
    checkModel(streets, 16000)
    checkModel(cars, 800)
    expect(cars.count).toBeLessThanOrEqual(14)
    const p = streets.geometry.attributes.position
    let clearance = Infinity
    for (let i = 0; i < p.count; i++) {
      const edge = Math.min(p.getX(i), p.getZ(i), w - p.getX(i), h - p.getZ(i))
      clearance = Math.min(clearance, edge, 55 - edge)
    }
    expect(clearance).toBeGreaterThanOrEqual(0)
    // A vertical ray must meet asphalt halfway round each bend, even on
    // a board whose long sides would swallow a uniform sample budget.
    for (const x of [1, -1]) for (const z of [1, -1]) {
      const d = 45 - 25 / Math.SQRT2
      const origin = new THREE.Vector3(x > 0 ? d : w - d, 1, z > 0 ? d : h - d)
      const ray = new THREE.Raycaster(origin, new THREE.Vector3(0, -1, 0))
      expect(ray.intersectObject(streets)[0]?.point.y).toBeCloseTo(.24)
    }
    release(streets)
    release(cars)
  })

  it('leaves only its paving on an empty board', () => {
    const { streets, cars } = avenue(1030, 834, true)
    expect(cars.count).toBe(0)
    streets.geometry.computeBoundingBox()
    // planted, its lamps stand 24 high
    expect(streets.geometry.boundingBox!.max.y).toBeLessThan(1)
    const planted = avenue(1030, 834).streets.geometry
    planted.computeBoundingBox()
    expect(planted.boundingBox!.max.y).toBeGreaterThan(20)
  })

  it('moves and turns actual instance matrices smoothly across the loop seam, then returns to the initial pose', () => {
    const { streets, cars, advance } = avenue(360, 240)
    const buffer = cars.instanceMatrix
    const initial = buffer.array.slice()
    const before = buffer.version
    expect(buffer.usage).toBe(THREE.DynamicDrawUsage)
    expect(cars.castShadow).toBe(false)
    const matrix = new THREE.Matrix4()
    const prev = new THREE.Vector3()
    const next = new THREE.Vector3()
    const direction = new THREE.Vector3()
    let maxError = 0
    let minDot = 1
    let maxStepError = 0
    // A complete lap plus a little, sampling every 1/8 second.
    for (let step = 1; step <= 264; step++) {
      cars.getMatrixAt(0, matrix)
      prev.setFromMatrixPosition(matrix)
      direction.setFromMatrixColumn(matrix, 0).normalize()
      advance(step / 8)
      cars.getMatrixAt(0, matrix)
      next.setFromMatrixPosition(matrix)
      // The centreline is the boundary of a rectangle dilated by 25.
      const dx = Math.max(45 - next.x, next.x - 315, 0)
      const dz = Math.max(45 - next.z, next.z - 195, 0)
      maxError = Math.max(maxError, Math.abs(Math.hypot(dx, dz) - 25))
      maxStepError = Math.max(maxStepError, Math.abs(next.distanceTo(prev) - 4))
      minDot = Math.min(minDot, direction.dot(next.sub(prev).normalize()))
    }
    expect(buffer.version).toBeGreaterThan(before)
    expect(maxError).toBeLessThan(.01)
    expect(maxStepError).toBeLessThan(.02)
    expect(minDot).toBeGreaterThan(.99)
    advance(0)
    expect(buffer.array).toEqual(initial)
    release(streets)
    release(cars)
  })
})

describe('Neon City hardware', () => {
  it.each([[240, 200], [1030, 834], [100000, 13000]])('keeps the patch field open at %i × %i', (w, h) => {
    const clock = { value: 0 }
    const rail = instrumentRail(w, h, clock)
    const desk = deskHardware(w, h, clock)
    checkModel(rail, 14500)
    checkModel(desk, 7200)
    for (const mesh of [rail, desk]) {
      const p = mesh.geometry.attributes.position
      let min = Infinity
      let max = -Infinity
      for (let i = 0; i < p.count; i++) {
        const edge = Math.min(p.getX(i), p.getZ(i), w - p.getX(i), h - p.getZ(i))
        min = Math.min(min, edge)
        max = Math.max(max, edge)
      }
      if (mesh === rail) {
        expect(min).toBeGreaterThan(0)
        expect(max).toBeLessThan(60)
      } else {
        expect(max).toBeLessThan(-60)
      }
      release(mesh)
    }
  })

  it('wires the electronic displays and analog meters to a shared clock and shader', () => {
    const time = { value: 0 }
    const rail = instrumentRail(1030, 834, time)
    const desk = deskHardware(1030, 834, time)
    const drum = drumHousing(62, 95, true, time)
    const display = rail.geometry.getAttribute('display')
    const channels = new Set<number>()
    for (let i = 0; i < display.count; i++) channels.add(display.getZ(i))
    expect(channels).toEqual(new Set([0, 1, 2, 3, 4]))
    const hardware = desk.geometry.getAttribute('display')
    const needles = new Set<number>()
    for (let i = 0; i < hardware.count; i++) {
      if (hardware.getZ(i) === 5) needles.add(hardware.getW(i))
    }
    expect(needles.size).toBe(2)
    const key = rail.material.customProgramCacheKey()
    for (const mesh of [rail, desk, drum]) {
      const shader = {
        uniforms: {},
        vertexShader: THREE.ShaderLib.standard.vertexShader,
        fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      } as THREE.WebGLProgramParametersWithUniforms
      mesh.material.onBeforeCompile(shader, {} as THREE.WebGLRenderer)
      expect(mesh.material.customProgramCacheKey()).toBe(key)
      expect(shader.vertexShader).toContain('vDisplay = display')
      expect(shader.fragmentShader).toContain('uDisplayTime + vDisplay.w')
      expect(shader.uniforms.uDisplayTime).toBe(time)
      release(mesh)
    }
  })
})
