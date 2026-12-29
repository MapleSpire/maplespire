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
import { createDirector } from './director'
import { createSkyStage, underBoard, type SkyShot } from './stage'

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

it('redraws a paused landscape on the same frame as its new palette, without advancing the clouds', () => {
  const painted: { neon: number; drift: number }[] = []
  const renderer = {
    autoClear: true,
    getRenderTarget: () => null,
    getDrawingBufferSize: (size) => size.set(800, 500),
    getClearAlpha: () => 0,
    getClearColor: (color) => color,
    setRenderTarget() {},
    setClearColor() {},
    clear() {},
    render(scene) {
      const quad = scene.children[0]
      if (!(quad instanceof THREE.Mesh) || quad.material.name !== 'sky-world') return
      const uniforms = quad.material.uniforms
      painted.push({ neon: uniforms.uStyleTo.value.z, drift: uniforms.uDrift.value })
    },
  } satisfies Parameters<typeof createSkyStage>[0]
  // Only record the fullscreen passes. No GPU or pixel readback in this test.
  const stage = createSkyStage(renderer, new THREE.Scene(), eye(66, 0), 'low')
  const director = createDirector('daylight', false, false)
  const draw = (theme: 'daylight' | 'neon', still: boolean) => {
    const d = director.advance(theme, false, 0.1, still, false)
    const shot: SkyShot = {
      ...d, grow: d.rise, still, dt: 0.1, time: 0, pointer: null, landscape: true,
      center: { x: 0, z: 0 }, scale: 1, half: { x: 6, z: 6 }, open: 1, page: new THREE.Color(),
    }
    stage.shoot(shot)
    stage.paint()
  }
  try {
    draw('daylight', true)
    draw('neon', true)
    expect(painted).toEqual([{ neon: 0, drift: 0 }, { neon: 1, drift: 0 }])
    draw('neon', true)
    expect(painted).toHaveLength(2)
    draw('daylight', false)
    expect(painted.at(-1)?.drift).toBeCloseTo(0.1)
  } finally {
    stage.dispose()
  }
})
