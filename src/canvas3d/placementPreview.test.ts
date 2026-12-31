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

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { placementPreview } from './placementPreview'
import { buildCable } from './cable'

function fixture() {
  const node = new THREE.Group()
  node.position.set(10, 3, 20)
  node.userData.baseY = 3
  const sky = new THREE.Vector3()
  const layer = new THREE.Group()
  const { mesh } = buildCable({
    pts: [{ x: 0, y: 0 }, { x: 90, y: 0 }, { x: 180, y: 0 }],
    fromY: 16, toY: 18, fromTop: 36, toTop: 50, supportY: 0,
    signal: '#ffaa33', jacket: '#454e56', clock: { value: 1 }, phase: .63,
    opacity: 1, highlighted: false, compact: false, dash: null, lit: true,
  })!
  mesh.userData.pick = { kind: 'connection', id: 'ab' }
  const other = new THREE.Mesh(mesh.geometry.clone())
  other.userData.pick = { kind: 'connection', id: 'cd' }
  layer.add(mesh, other)
  const label = { connId: 'ab', plate: new THREE.Mesh(), text: new THREE.Object3D(), leader: new THREE.Mesh() }
  const plate = new THREE.Group()
  const scene = {
    nodes: new Map([['a', node], ['b', new THREE.Group()]]),
    plates: new Map([['g', plate]]),
    connections: [{ id: 'ab', fromId: 'a', toId: 'b' }, { id: 'cd', fromId: 'c', toId: 'd' }],
    layer, labels: [label], offsets: new Map([['ab', { t: 0.25 }]]),
    moveSky: (id: string, x: number, y: number, z: number) => { if (id === 'a') sky.set(x, y, z) },
  }
  return { scene, sky, node, mesh, other, label, plate }
}

describe('3D placement preview', () => {
  it('moves one socket, its building and caption, then restores cached geometry exactly', () => {
    const { scene, sky, node, mesh, other, label } = fixture()
    const vertices = mesh.geometry.getAttribute('position')
    const before = vertices.array.slice()
    const arc = mesh.geometry.getAttribute('uv')
    const start = Array.from({ length: arc.count }, (_, i) => i).find(i => arc.getX(i) === 0)!
    const end = Array.from({ length: arc.count }, (_, i) => i).find(i => arc.getX(i) === 180)!
    const move = placementPreview('a', null, scene)!
    move({ x: 137.1, y: -208.5 })
    move({ x: 50, y: 40 })
    expect(node.position.toArray()).toEqual([50, 3, 40])
    expect(sky).toEqual(node.position)
    expect(vertices.getX(start)).toBeCloseTo(before[3 * start] + 40)
    expect(vertices.getX(end)).toBe(before[3 * end])
    expect(other.geometry.getAttribute('position').array).toEqual(before)
    for (const part of [label.plate, label.text, label.leader]) expect(part.position.toArray()).toEqual([30, 0, 15])
    move(null)
    expect(vertices.array).toEqual(before)
    expect(sky.toArray()).toEqual([10, 3, 20])
    expect(label.text.position.toArray()).toEqual([0, 0, 0])
  })

  it('translates an internal cable as a whole when its platform moves', () => {
    const { scene, mesh, node, label, plate } = fixture()
    const move = placementPreview('g', {
      rect: { x: 0, y: 0, w: 320, h: 160 }, groupPos: null, carried: new Map(),
      members: new Map([['a', { x: 10, y: 20 }], ['b', { x: 0, y: 0 }]]),
    }, scene)!
    move({ x: 60, y: -10 })
    expect(node.position.toArray()).toEqual([70, 3, 10])
    for (const part of [mesh, label.plate, plate]) expect(part.position.toArray()).toEqual([60, 0, -10])
    move(null)
    expect(mesh.position.toArray()).toEqual([0, 0, 0])
  })
})
