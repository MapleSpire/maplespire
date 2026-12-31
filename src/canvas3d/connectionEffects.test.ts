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
import { expect, it } from 'vitest'
import { resolveConnectionAnimation } from '../skins/connectionAnimation'
import { buildFlowEffect } from './connectionEffects'
import { samplePath, type PathGeometry } from './connectionPath'

const path: PathGeometry = {
  fromEdge: { x: 0, y: 0, face: 'right' },
  toEdge: { x: 240, y: 40, face: 'left' },
  arrowTip: { x: 240, y: 40, angle: 0 },
  segments: [{ x0: 0, y0: 0, cp1x: 80, cp1y: 0, cp2x: 160, cp2y: 40, x1: 240, y1: 40 }],
}

it('a themed packet follows the curve and uses the same steps as the cable', () => {
  const layer = new THREE.Group()
  const motion = { signal: '#ffda42', rim: '#261c40', glow: 0, trail: false, steps: 38 }
  const effect = buildFlowEffect(
    { layer, style: 'traveling-dot', dark: true, blobTexture: () => new THREE.Texture(), motion, index: 1 },
    path, samplePath(path, 24), 3, resolveConnectionAnimation({ connectionAnimation: { color: motion.signal } }),
  )
  effect.tick(1000)
  expect(effect.lastT).toBe(31 / 38)
  expect(effect.dot!.position.x).toBeCloseTo(240 * 31 / 38)
  expect(effect.dot!.children).toHaveLength(2)
  expect((effect.dot!.children[1] as THREE.Mesh).geometry.type).toBe('PlaneGeometry')
})

it.each([
  ['traveling-dot', 1500], ['sparkle', 1800], ['gradient-flow', 2000],
  ['pulse', 1400], ['neon-dash', 16 / 0.06], ['energy-beam', 1200],
  ['lightning', 1600], ['strands', 2 * Math.PI / 0.002], ['electric', 1000],
] as const)('%s follows the scene clock and updates the same meshes', (style, period) => {
  const layer = new THREE.Group()
  const texture = new THREE.Texture()
  const effect = buildFlowEffect(
    { layer, style, dark: true, blobTexture: () => texture },
    path, samplePath(path, 24), 3, resolveConnectionAnimation({}),
  )
  expect(layer.children.length).toBeGreaterThan(0)
  const meshes = layer.children.map((mesh) => mesh.uuid)
  for (const fraction of [0.25, 0.75, 1.25]) {
    effect.tick(period * fraction)
    expect(effect.lastT).toBeCloseTo(fraction % 1)
    expect(layer.children.map((mesh) => mesh.uuid)).toEqual(meshes)
    layer.traverse((obj) => {
      if (obj instanceof THREE.Mesh) expect(obj.geometry.attributes.position.array.every(Number.isFinite)).toBe(true)
    })
  }
  layer.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return
    obj.geometry.dispose()
    obj.material.dispose()
  })
  texture.dispose()
})
