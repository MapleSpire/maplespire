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
import type { Connection, Position } from '../types'
import type { GroupDragStart } from './groupPlatform'

type Shift = (dx: number, dz: number) => void
type Endpoints = { from: boolean; to: boolean }
type Label = { connId: string; plate: THREE.Mesh; text: THREE.Object3D; leader?: THREE.Mesh }

function translate(object: THREE.Object3D, weight = 1): Shift {
  const { x, z } = object.position
  return (dx, dz) => {
    object.position.x = x + weight * dx
    object.position.z = z + weight * dz
  }
}

/** Stretch the existing strip between its sockets for the duration of the
 * gesture. Always work from the saved vertices so reversing direction or
 * cancelling restores the exact geometry (including cached cables). */
function stretch(mesh: THREE.Mesh, ends: Endpoints): Shift {
  if (ends.from && ends.to) return translate(mesh)
  if (mesh.userData.arrow) return translate(mesh, Number(ends.to))
  const geometry = mesh.geometry
  const pos = geometry.getAttribute('position')
  const original = pos.array.slice()
  // Cables carry distance in uv.x. Ink strips use aArc and mark the head
  // in aParam.x. Plain ribbons have paired vertices in path order.
  const arc = geometry.getAttribute('aArc') ?? geometry.getAttribute('uv')
  const ink = geometry.getAttribute('aParam')
  // The metal collars extend beyond both sockets, so clamp them to the
  // true route length supplied to the cable shader.
  let length = mesh.material instanceof THREE.ShaderMaterial ? mesh.material.uniforms.uTotal?.value ?? 0 : 0
  if (arc && !length) {
    for (let i = 0; i < arc.count; i++) length = Math.max(length, arc.getX(i))
  }
  const weights = new Float32Array(pos.count)
  for (let i = 0; i < pos.count; i++) {
    const t = ink?.getX(i) === 1 ? 1
      : length ? THREE.MathUtils.clamp(arc.getX(i) / length, 0, 1)
      : Math.floor(i / 2) / Math.max(1, pos.count / 2 - 1)
    weights[i] = ends.from ? 1 - t : t
  }
  return (dx, dz) => {
    for (let i = 0; i < pos.count; i++) {
      pos.setX(i, original[3 * i] + weights[i] * dx)
      pos.setZ(i, original[3 * i + 2] + weights[i] * dz)
    }
    pos.needsUpdate = true
    geometry.boundingSphere = null
    geometry.boundingBox = null
  }
}

/** Capture the affected scene transforms once. The model, exact routes and
 * label layout stay at the last committed placement until pointerup. */
export function placementPreview(id: string, group: GroupDragStart | null, scene: {
  nodes: ReadonlyMap<string, THREE.Group>
  plates: ReadonlyMap<string, THREE.Group>
  connections: readonly Pick<Connection, 'id' | 'fromId' | 'toId'>[]
  layer: THREE.Group
  labels: readonly Label[]
  offsets: ReadonlyMap<string, { t: number }>
  moveSky: (id: string, x: number, baseY: number, z: number) => void
}) {
  const unit = group ? scene.plates.get(id) : scene.nodes.get(id)
  if (!unit) return null
  const x = group?.rect.x ?? unit.position.x
  const z = group?.rect.y ?? unit.position.z
  const shifts: Shift[] = []
  const moved = new Set<string>()
  for (const key of group ? group.members.keys() : [id]) {
    const node = scene.nodes.get(key)
    if (!node) continue
    moved.add(key)
    const shift = translate(node)
    shifts.push((dx, dz) => {
      shift(dx, dz)
      scene.moveSky(key, node.position.x, node.userData.baseY ?? 0, node.position.z)
    })
  }
  if (group) {
    for (const key of [id, ...group.carried.keys()]) {
      const plate = scene.plates.get(key)
      if (plate) shifts.push(translate(plate))
      moved.add(key)
    }
  }
  const affected = new Map<string, Endpoints>()
  for (const c of scene.connections) {
    const from = moved.has(c.fromId)
    const to = moved.has(c.toId)
    if (from || to) affected.set(c.id, { from, to })
  }
  for (const mesh of scene.layer.children) {
    const pick = mesh.userData.pick
    const ends = affected.get(pick?.kind === 'connection' ? pick.id : mesh.userData.connId)
    if (ends && mesh instanceof THREE.Mesh) shifts.push(stretch(mesh, ends))
  }
  for (const label of scene.labels) {
    const ends = affected.get(label.connId)
    if (!ends) continue
    const t = scene.offsets.get(label.connId)?.t ?? 0.5
    const weight = (ends.from ? 1 - t : 0) + (ends.to ? t : 0)
    shifts.push(translate(label.plate, weight), translate(label.text, weight))
    if (label.leader) shifts.push(translate(label.leader, weight))
  }
  return (position: Position | null) => {
    const dx = position ? position.x - x : 0
    const dz = position ? position.y - z : 0
    for (const shift of shifts) shift(dx, dz)
  }
}
