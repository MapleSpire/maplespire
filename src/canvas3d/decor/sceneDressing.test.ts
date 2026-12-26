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


import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { assembleCityBackground, buildCityGeometry, buildCityGeometrySliced, disposeCityGeometry } from './backgrounds'
import { buildDecorMeshes, disposeDecorBuild, disposeDecorGeometries } from './build'
import { bakeCityShade, CITY_SUN } from './cityShade'
import { assetsForProps, loadDecorAssets, registerDecorAsset } from './glbAssets'
import { LEAF_SPAN, LEAF_U, LEAF_V } from './foliage'
import { miniatureMesh } from './miniatureMesh'
import models from './miniatures.json'
import { placeDecor, type PlacementInput } from './placement'
import { DECOR_PACKS, getDecorPack, sceneArchetypes } from './registry'

function input(id: string, boardInset = 48): PlacementInput {
  const archetypes = sceneArchetypes(getDecorPack(id)!, 'city', false)
  return {
    archetypes, seed: 42, density: 'rich', fractureBand: 0, boardInset, world: 'city',
    bounds: { x: 0, y: 0, w: 1150, h: 850 }, pad: { x: 0, y: 0 },
    nodes: [{ id: 'origin', type: 'system', rect: { x: 65, y: 70, w: 180, h: 105 } }],
    connections: [{ points: [{ x: 245, y: 100 }, { x: 610, y: 100 }] }], groups: [],
  }
}

describe('scene dressing', () => {
  it('keeps the Canadian exhibits on a compact board occupied by one group', () => {
    const bounds = { x: 0, y: 0, w: 275, h: 425 }
    for (const seed of [1065751496, 1365459715, 42]) {
      const scene: PlacementInput = {
        ...input('canadiana'), seed, density: 'normal', bounds,
        connections: [], groups: [bounds], pad: { x: 150, y: 150 },
      }
      const exhibits = placeDecor(scene).filter((p) => !p.onDesk).map((p) => p.archetypeId)
      expect(exhibits).toEqual(expect.arrayContaining(['canada-flag', 'beaver', 'moose']))
    }
  })

  it('keeps all three exhibits in view without covering the database caption in the editor', () => {
    // Fitted Iso camera, three-node grouped diagram, both sidebars open.
    // This seed previously placed the moose over the first word of the tag.
    const view = {
      viewProj: [
        1.89915, -1.39282, -.52673, -.52654, 0, 3.09457, -.57378, -.57358,
        -1.59358, -1.65990, -.62773, -.62751, 313.20151, 787.74129, 1119.50668, 1190.51139,
      ],
      viewport: { width: 1600, height: 1050 }, safe: { x: 388, y: 62, w: 886, h: 878 }, deskY: -13.7,
    }
    const bounds = { x: 24, y: 71, w: 220, h: 456 }
    const scene: PlacementInput = {
      ...input('canadiana'), view, seed: 345369755, density: 'normal', bounds, groups: [bounds],
      pad: { x: 150, y: 150 }, deskBand: 150,
      nodes: [
        { id: 'web', type: 'app', rect: { x: 54, y: 117, w: 160, h: 100 } },
        { id: 'api', type: 'app', rect: { x: 54, y: 257, w: 160, h: 100 } },
        { id: 'orders', type: 'store', rect: { x: 54, y: 388, w: 196.23, h: 140.43 } },
      ],
      connections: [[217, 257], [357, 401]].map((ends) => ({ points: ends.map((y) => ({ x: 134, y })) })),
      avoid: [{ x: 108, y: 216, w: 52, h: 21 }, { x: 70, y: 385, w: 106, h: 21 }],
    }
    const matrix = new THREE.Matrix4().fromArray(view.viewProj)
    const placed = placeDecor(scene)
    const caption = new THREE.Box2(new THREE.Vector2(537, 710), new THREE.Vector2(765, 850))
    for (const id of ['moose', 'beaver', 'canada-flag']) {
      const p = placed.find((piece) => piece.archetypeId === id)!
      const a = scene.archetypes.find((arch) => arch.id === id)!
      const box = new THREE.Box2()
      for (let i = 0; i < 16; i++) {
        const angle = Math.PI * i / 8
        const r = a.footprint * p.scale
        for (const y of [0, a.height! * p.scale]) {
          const q = new THREE.Vector3(p.x + r * Math.cos(angle), y, p.z + r * Math.sin(angle)).applyMatrix4(matrix)
          box.expandByPoint(new THREE.Vector2((1 + q.x) * 800, (1 - q.y) * 525))
        }
      }
      expect(box.intersectsBox(caption), id).toBe(false)
      expect(box.min.x, id).toBeGreaterThanOrEqual(view.safe.x)
      expect(box.max.x, id).toBeLessThanOrEqual(view.safe.x + view.safe.w)
    }
  })

  it('keeps the street and the instrument rail clear, including promoted people', () => {
    for (const pack of DECOR_PACKS) {
      for (const rim of [48, 58]) {
        const scene = input(pack.id, rim)
        const props = placeDecor(scene)
        expect(props.length).toBeGreaterThan(0)
        for (const p of props) {
          if (p.onDesk) continue
          const a = scene.archetypes.find((a) => a.id === p.archetypeId)!
          const gap = Math.min(p.x, p.z, 1150 - p.x, 850 - p.z)
          expect(gap - p.scale * a.footprint, p.propId).toBeGreaterThanOrEqual(rim)
        }
      }
    }
  })

  it('does not populate a city, electronics bench or void with drafting-table assets', () => {
    const people = getDecorPack('maquette-people')!
    for (const world of ['studio', 'city', 'void', 'workbench'] as const) {
      expect(assetsForProps(sceneArchetypes(people, world, false))).toEqual([])
    }
    const desk = assetsForProps(sceneArchetypes(people, 'workbench', true))
    expect(desk).toContain('desk-pencil')
    expect(desk).not.toContain('beaver')
    const props = input('canadiana')
    const ids = assetsForProps(props.archetypes)
    expect(ids).toEqual(expect.arrayContaining(['beaver', 'moose', 'canada-flag', 'maple-leaf']))
    expect(ids).toHaveLength(4)
    const flag = placeDecor(props).find((p) => p.archetypeId === 'canada-flag')
    expect(flag?.onDesk).toBe(false)
    expect(flag?.scale).toBeGreaterThan(.85)
  })

  it('coalesces overlapping landmark requests without preloading any unrelated asset', async () => {
    const fake = vi.spyOn(GLTFLoader.prototype, 'loadAsync').mockResolvedValue({ scene: new THREE.Group() } as GLTF)
    try {
      await Promise.all([loadDecorAssets(['mont-royal']), loadDecorAssets(['mont-royal'])])
      expect(fake).toHaveBeenCalledTimes(1)
      expect(fake.mock.calls[0][0]).toContain('mont-royal')
    } finally {
      fake.mockRestore()
    }
  })

  it('releases per-placement instance buffers, keeping shared silhouettes live across refreshes', () => {
    const scene = input('datacenter')
    const pack = getDecorPack('datacenter')!
    const disposed = vi.fn()
    const meshes = new Set<THREE.BufferGeometry>()
    let count = 0
    for (let i = 0; i < 5; i++) {
      const build = buildDecorMeshes(pack, placeDecor(scene), { lit: true })
      build.group.traverse((m) => {
        if (m instanceof THREE.InstancedMesh) {
          m.addEventListener('dispose', disposed)
          meshes.add(m.geometry)
          count++
        }
      })
      disposeDecorBuild(build)
      expect(disposed).toHaveBeenCalledTimes(count)
    }
    expect(meshes.size).toBeGreaterThan(0)
    expect(count).toBe(5 * meshes.size)
    disposeDecorGeometries()
  })

  it('does not evict warmed rack buffers when another pack finishes downloading', () => {
    const scene = input('datacenter')
    const draw = () => buildDecorMeshes(getDecorPack('datacenter')!, placeDecor(scene), { lit: true })
    const first = draw()
    const rack = first.group.children.find((m) => m.userData.decorArchetype === 'server-rack') as THREE.Mesh
    const disposed = vi.fn()
    rack.geometry.addEventListener('dispose', disposed)
    disposeDecorBuild(first)
    registerDecorAsset('desk-note', { geometry: new THREE.PlaneGeometry(), map: null, normalMap: null, roughness: 1 })
    const second = draw()
    expect(disposed).not.toHaveBeenCalled()
    expect((second.group.children.find((m) => m.userData.decorArchetype === 'server-rack') as THREE.Mesh).geometry)
      .toBe(rack.geometry)
    disposeDecorBuild(second)
    disposeDecorGeometries()
    expect(disposed).toHaveBeenCalledOnce()
  })

  it('reads finite indexed Blender geometry with independent transforms', () => {
    for (const name of Object.keys(models) as (keyof typeof models)[]) {
      const a = miniatureMesh(name)
      const b = miniatureMesh(name)
      const n = a.attributes.position.count
      expect(a.index!.array.every((i) => i < n)).toBe(true)
      expect(a.index!.count % 3).toBe(0)
      for (const attr of Object.values(a.attributes)) {
        expect(attr.array.every(Number.isFinite)).toBe(true)
        expect(attr.count).toBe(n)
      }
      a.translate(100, 2, 0)
      expect(a.attributes.position.getX(0) - b.attributes.position.getX(0)).toBeCloseTo(100)
      a.dispose()
      b.dispose()
    }
  })
})

describe('city light', () => {
  it('projects the uppermost roof away from the sun, leaving the opposite side clear', () => {
    const roof = new THREE.BoxGeometry(8, 20, 8).translate(0, 10, 0)
    const steps = bakeCityShade([{ geometry: roof }], new THREE.Vector3(), 64, { azimuthDeg: 90, elevationDeg: 45 }, 105)
    let last = steps.next()
    while (!last.done) last = steps.next()
    const { map } = last.value
    const data = map.image.data!
    expect(data[52 * 105 + 32]).toBe(10)
    expect(data[52 * 105 + 72]).toBe(0)
    roof.dispose()
    map.dispose()
  })

  it('lets light pass through the gaps around a branch when baking its shadow', () => {
    const branch = new THREE.PlaneGeometry(64, 64).rotateX(-Math.PI / 2).translate(0, 20, 0)
    const uv = branch.attributes.uv
    for (let i = 0; i < uv.count; i++) {
      uv.setXY(i, LEAF_U + uv.getX(i) * LEAF_SPAN * .5, LEAF_V + uv.getY(i) * LEAF_SPAN)
    }
    const steps = bakeCityShade([{ geometry: branch }], new THREE.Vector3(), 64, { elevationDeg: 90 }, 105)
    let last = steps.next()
    while (!last.done) last = steps.next()
    const { map } = last.value
    const shadow = map.image.data!
    expect(shadow[52 * 105 + 52]).toBe(10)
    expect(shadow[23 * 105 + 23]).toBe(0)
    expect(shadow[81 * 105 + 81]).toBe(0)
    branch.dispose()
    map.dispose()
  })

  it('preserves the city budget, shares one projection across camera changes and disposes it with the layout', async () => {
    const opts = { hole: { x: 0, z: 0, w: 900, h: 560 }, radius: 2300, baseY: -30, seed: 42, sun: CITY_SUN }
    const city = buildCityGeometry(opts)
    const tex = city.shade!.map
    expect(tex.image.data!.byteLength).toBeLessThanOrEqual(1536 ** 2)
    expect(tex.image.data!.some((h) => h > 30)).toBe(true)
    const release = vi.fn()
    tex.addEventListener('dispose', release)
    const power = { value: 1 }
    const view = assembleCityBackground(city, () => new THREE.MeshStandardMaterial(), { sharedGeometry: true, evening: true, power })
    expect(city.parts.length).toBeLessThanOrEqual(6)
    expect(city.parts.reduce((n, p) => n + (p.geometry.index ?? p.geometry.attributes.position).count / 3, 0)).toBeLessThanOrEqual(60000)
    const mat = (view.group.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.Material>).material
    const shader = {
      uniforms: {}, vertexShader: THREE.ShaderLib.standard.vertexShader, fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    } as THREE.WebGLProgramParametersWithUniforms
    mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer)
    power.value = 0
    expect(shader.uniforms.uWindowPower.value).toBe(0)
    expect(shader.uniforms.uStudioNight.value).toBe(1)
    mat.dispose()
    expect(release).not.toHaveBeenCalled()
    disposeCityGeometry(city)
    expect(release).toHaveBeenCalledOnce()
    expect(await buildCityGeometrySliced(opts, () => true)).toBeNull()
  })
})
