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
import { createDirector } from './director'
import { boardFor } from './layout'
import { finish, type SkyTheme } from './paints'
import { createSkyStage, underBoard } from './stage'
import type { SkyShot } from './shot'
import { SkyWorld } from './world'

const SEA = -2

/** A camera that looks at the board from `polar` degrees off the zenith. */
function eye(polar: number, sink: number) {
  const camera = new THREE.PerspectiveCamera(52, 1.6, 0.3, 500)
  const angle = THREE.MathUtils.degToRad(polar)
  camera.position.set(0, 20 * Math.cos(angle), 20 * Math.sin(angle))
  camera.lookAt(0, 0, 0)
  camera.setViewOffset(1.6, 1, 0, -sink, 1.6, 1)
  camera.updateProjectionMatrix()
  camera.updateMatrixWorld(true)
  return camera
}

describe('underBoard', () => {
  it('is right under the board when the landscape shares its lens', () => {
    expect(underBoard(eye(66, 0), 0, SEA, new THREE.Vector2(9, 9)).toArray()).toEqual([0, 0])
  })

  it('finds the clouds drawn where the board would throw its shadow', () => {
    const home = underBoard(eye(66, 0.15), 0.15, SEA, new THREE.Vector2())
    // on the picture, exactly the place of the sea under a board seen
    // through the lens of the board
    const drawn = new THREE.Vector3(home.x, SEA, home.y).project(eye(66, 0.15))
    const wanted = new THREE.Vector3(0, SEA, 0).project(eye(66, 0))
    expect(drawn.x).toBeCloseTo(wanted.x, 5)
    expect(drawn.y).toBeCloseTo(wanted.y, 5)
    // further away than the board, since the landscape hangs lower
    expect(home.y).toBeLessThan(-1)
  })

  it('stays close to the board when the eye comes down to the horizon', () => {
    for (const polar of [80, 86, 89]) {
      expect(underBoard(eye(polar, 0.15), 0.15, SEA, new THREE.Vector2()).length()).toBeLessThanOrEqual(13.001)
    }
  })
})

function recordingRenderer(render: Parameters<typeof createSkyStage>[0]['render']) {
  return {
    autoClear: true,
    getRenderTarget: () => null,
    getDrawingBufferSize: (size) => size.set(800, 500),
    getClearAlpha: () => 0,
    getClearColor: (color) => color,
    setRenderTarget() {},
    setClearColor() {},
    clear() {},
    render,
  } satisfies Parameters<typeof createSkyStage>[0]
}

it('redraws a paused landscape on the same frame as its new palette, without advancing the clouds', () => {
  const painted: { neon: number; night: number; drift: number }[] = []
  const renderer = recordingRenderer(scene => {
    const quad = scene.children[0]
    if (!(quad instanceof THREE.Mesh) || quad.material.name !== 'sky-world') return
    const uniforms = quad.material.uniforms
    painted.push({ neon: uniforms.uStyleTo.value.z, night: uniforms.uStyleTo.value.x, drift: uniforms.uDrift.value })
  })
  // Only record the fullscreen passes. No GPU or pixel readback in this test.
  const stage = createSkyStage(renderer, new THREE.Scene(), eye(66, 0), 'low')
  const director = createDirector('daylight', false, false)
  const draw = (theme: 'daylight' | 'neon', still: boolean, dark = false) => {
    const d = director.advance(theme, dark, 0.1, still, false)
    const shot: SkyShot = {
      ...d, grow: d.rise, still, dt: 0.1, time: 0, pointer: null, landscape: true,
      center: { x: 0, z: 0 }, scale: 1, street: 1, half: { x: 6, z: 6 }, open: 1, page: new THREE.Color(),
    }
    stage.shoot(shot)
    stage.paint()
  }
  try {
    draw('daylight', true)
    draw('neon', true)
    expect(painted).toEqual([{ neon: 0, night: 0.05, drift: 0 }, { neon: 1, night: 0, drift: 0 }])
    draw('neon', true)
    expect(painted).toHaveLength(2)
    draw('neon', true, true)
    expect(painted[2]).toEqual({ neon: 1, night: 1, drift: 0 })
    draw('neon', true)
    expect(painted[3]).toEqual(painted[1])
    draw('daylight', false)
    expect(painted.at(-1)?.drift).toBeCloseTo(0.1)
  } finally {
    stage.dispose()
  }
})

it('replants around a drop without replacing buildings, including after a bare board', () => {
  const renderer = { ...recordingRenderer(() => {}), getSize: (v: THREE.Vector2) => v.set(800, 500) }
  const sky = new SkyWorld(renderer, new THREE.Scene(), eye(66, 0), 'low', 'neon', true, false)
  const board = boardFor({ cx: 0, cz: 0, width: 600, height: 400 })
  const rect = { x: -200, y: 0, w: 160, h: 120 }
  const node = { id: 'api', kind: 'block' as const, rect, baseY: 0, height: 50, floors: 2, radius: 0, external: false, hub: false, strength: 1 }
  const parks = { seed: 1, parks: 1, bare: false }
  const empty = { ...parks, bare: true, parks: 0 }
  const drop = {
    taken: [{ ...rect, x: 80 }],
    lines: [[{ x: -200, z: 0 }, { x: 80, z: 0 }]],
  }
  const geometry = (name: string) => (sky.group.getObjectByName(name) as THREE.Mesh).geometry
  const positions = () => geometry('sky-grounds').getAttribute('position').array
  try {
    sky.compose({ theme: 'neon', board, nodes: [node], taken: [rect], names: [], lines: [], ...parks })
    const buildings = geometry('sky-buildings'), contact = geometry('sky-contact')
    const initial = positions()
    sky.move(node.id, 80, 0, 0)
    expect(sky.replant([], parks, drop)).toBe(true)
    const moved = positions()
    expect(moved).not.toEqual(initial)
    expect(sky.replant([], parks)).toBe(false)
    expect(sky.replant([], empty)).toBe(true)
    const bare = positions()
    expect(sky.replant([], empty, { taken: [rect], lines: [] })).toBe(false)
    expect(positions()).toBe(bare)
    expect(sky.replant([], parks)).toBe(true)
    expect(positions()).toEqual(initial)
    expect(geometry('sky-buildings')).toBe(buildings)
    expect(geometry('sky-contact')).toBe(contact)
    sky.compose({ theme: 'neon', board, nodes: [{ ...node, rect: drop.taken[0] }], names: [], ...drop, ...parks })
    expect(positions()).toEqual(moved)
  } finally {
    sky.dispose()
  }
})

it('keeps the rails in step with the sky when the next theme is requested during a wave', () => {
  const renderer = { ...recordingRenderer(() => {}), getSize: (v: THREE.Vector2) => v.set(800, 500) }
  const sky = new SkyWorld(renderer, new THREE.Scene(), eye(66, 0), 'low', 'daylight', false, false)
  const board = boardFor({ cx: 0, cz: 0, width: 300, height: 200 })
  const choose = (theme: SkyTheme) => sky.compose({
    board, theme, nodes: [], taken: [], names: [], lines: [], seed: 1, parks: 0, bare: false,
  })
  const step = (dt: number, still = false) => sky.advance({
    dt, still, time: 1, dark: false, hurry: false, open: 1, page: new THREE.Color(),
    landscape: true, pointer: null, ground: null,
  })
  function rails() {
    const mesh = sky.group.getObjectByName('sky-grounds') as THREE.Mesh
    const meta = mesh.geometry.getAttribute('aMeta')
    for (let i = 0; i < meta.count; i++) if (meta.getX(i) === finish.beacon) return meta.getZ(i)
    return null
  }
  try {
    choose('daylight')
    step(0)
    expect(rails()).toBeNull()
    choose('neon')
    step(.1)
    choose('retro')
    step(.1)
    expect(sky.info()).toMatchObject({ theme: 1, waving: true })
    expect(rails()).toBe(1) // arriving
    step(.9)
    expect(sky.info()).toMatchObject({ theme: 2, waving: true })
    expect(rails()).toBe(2) // leaving
    choose('atlas')
    step(0, true)
    expect(sky.info()).toMatchObject({ theme: 4, waving: false })
    expect(rails()).toBeNull()
  } finally {
    sky.dispose()
  }
})

it('keeps wet streets and arcade props exclusive to their outdoor theme and releases both', () => {
  const scene = new THREE.Scene(), camera = eye(66, 0)
  const arcadeStars: boolean[] = []
  const releases = new Map<object, ReturnType<typeof vi.fn>>()
  function track(resource: THREE.BufferGeometry | THREE.Material | THREE.RenderTarget | THREE.Texture) {
    if (releases.has(resource)) return
    const disposed = vi.fn()
    releases.set(resource, disposed)
    resource.addEventListener('dispose', disposed)
  }
  function trackMeshes(root: THREE.Object3D) {
    root.traverse(child => {
      if (child instanceof THREE.Mesh) {
        track(child.geometry)
        track(child.material)
      }
    })
  }
  const skyline: THREE.Object3D[] = []
  const renderer = recordingRenderer(layer => {
    const towers = layer.getObjectByName('Neon City skyline')
    if (towers) skyline.push(towers)
    if (layer.children[0] instanceof THREE.Mesh && layer.children[0].material.name === 'sky-final') {
      arcadeStars.push(layer.children[0].material.uniforms.uPanorama.value.w > 0)
    }
  })
  const stage = createSkyStage(renderer, scene, camera, 'low')
  stage.setSize(800, 500)
  const director = createDirector('daylight', false, false)
  function draw(theme: 'neon' | 'retro' | 'atlas' | 'daylight', landscape = true) {
    const d = director.advance(theme, false, 0, true, false)
    stage.shoot({
      ...d, grow: d.rise, still: true, dt: 0, time: 3, pointer: null, landscape,
      center: { x: 0, z: 0 }, scale: 1, street: 1, half: { x: 6, z: 6 }, open: 1, page: new THREE.Color(),
      insets: { left: 190, right: 80 },
    })
    stage.render(null)
  }
  try {
    draw('daylight')
    expect(scene.children).toHaveLength(0)
    expect(stage.street.tReflection.value).toBeNull()
    draw('neon')
    const city = skyline.at(-1)!
    expect(city.visible).toBe(true)
    expect(stage.street.uWet.value.z).toBe(1)
    const rain = scene.getObjectByName('Neon City rain') as THREE.Mesh
    expect(rain.visible).toBe(true)
    const reflection = stage.street.tReflection.value!
    track(reflection.renderTarget!)
    trackMeshes(rain)
    trackMeshes(city)
    const signs = city.getObjectByName('Neon City holograms') as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>
    // Simulate the atlas normally allocated by WebGLRenderer's onBeforeRender.
    const atlas = new THREE.Texture()
    signs.material.uniforms.uArt.value = atlas
    track(atlas)
    draw('neon', false)
    expect(rain.visible).toBe(false)
    expect(stage.street.uWet.value.z).toBe(0)
    draw('retro')
    expect(city.visible).toBe(false)
    const scouts = scene.getObjectByName('8-Bit Retro scouts')!
    trackMeshes(scouts)
    expect(scouts.visible).toBe(true)
    expect(scouts.children).toHaveLength(2)
    for (const ship of scouts.children) {
      const at = ship.getWorldPosition(new THREE.Vector3()).project(camera)
      expect((at.x + 1) * 400).toBeGreaterThan(190)
      expect((at.x + 1) * 400).toBeLessThan(720)
      expect(at.y).toBeGreaterThan(.26)
    }
    draw('atlas')
    expect(scouts.visible).toBe(false)
    expect(rain.visible).toBe(false)
    draw('neon')
    expect(scene.getObjectByName('Neon City rain')).toBe(rain)
    expect(skyline.at(-1)).toBe(city)
    expect(stage.street.tReflection.value).toBe(reflection)
    draw('retro')
    expect(scene.getObjectByName('8-Bit Retro scouts')).toBe(scouts)
    expect(arcadeStars).toEqual([false, false, false, true, false, false, true])
    for (const disposed of releases.values()) expect(disposed).not.toHaveBeenCalled()
  } finally {
    stage.dispose()
  }
  expect(scene.children).toHaveLength(0)
  for (const disposed of releases.values()) expect(disposed).toHaveBeenCalledOnce()
})
