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
import { ZONE_REACH, type PlacedProp, type Rect } from './placement'
import type { DecorBuildResult } from './build'

type Point = { x: number; z: number }
type Board = Point & { w: number; h: number }
type Route = readonly Point[]
interface Piece {
  id: string
  home: Point
  position: Point
  bounds: THREE.Box3
  radius: number
  surface: 'desk' | 'board' | 'platform'
  move: (x: number, z: number) => void
}
export interface TableLayout {
  board: Board
  inset: number
  /** A city has a physical apron. On an open desk only the centre is bounded. */
  deskBand?: number
  lamp: (Point & { r: number }) | null
  obstacles: Rect[]
  groups: Rect[]
  lines: Iterable<Route>
}

const gap = (x: number, z: number, box: Rect) =>
  Math.hypot(Math.max(0, box.x - x, x - box.x - box.w), Math.max(0, box.y - z, z - box.y - box.h))

/** Pieces slide on their support. Never drop a miniature through a step or
 * on top of a cable, label, card, lamp or another miniature. */
export function canSlide(piece: Pick<Piece, 'surface' | 'radius' | 'id'>, x: number, z: number,
  layout: TableLayout, others: Iterable<Pick<Piece, 'position' | 'id' | 'radius'>>) {
  if (!Number.isFinite(x) || !Number.isFinite(z)) return false
  const { board, inset, lamp, deskBand } = layout
  const r = piece.radius + 3
  const edge = Math.min(x - board.x, z - board.z, board.x + board.w - x, board.z + board.h - z)
  if (piece.surface === 'desk') {
    if (edge > -r || -edge > (deskBand === undefined ? ZONE_REACH : deskBand - r)) return false
    if (lamp && Math.hypot(x - lamp.x, z - lamp.z) < r + lamp.r) return false
  } else {
    if (edge < inset + r) return false
    let raised = false
    for (const g of layout.groups) {
      if (gap(x, z, g) >= r) continue
      if (Math.min(x - g.x, z - g.y, g.x + g.w - x, g.y + g.h - z) < r) return false
      raised = true
    }
    if (raised !== (piece.surface === 'platform')) return false
    for (const box of layout.obstacles) if (gap(x, z, box) < r) return false
    for (const line of layout.lines) {
      for (let i = 1; i < line.length; i++) {
        const a = line[i - 1], b = line[i]
        const dx = b.x - a.x, dz = b.z - a.z
        const t = THREE.MathUtils.clamp(((x-a.x)*dx + (z-a.z)*dz) / (dx*dx + dz*dz || 1), 0, 1)
        if (Math.hypot(x - a.x - t*dx, z - a.z - t*dz) < r + 4) return false
      }
    }
  }
  for (const other of others) {
    if (other.id !== piece.id && Math.hypot(x - other.position.x, z - other.position.z) < r + other.radius) return false
  }
  return true
}

/** Translate one instance and its four contact-shadow vertices. Neither the
 * shared GLB nor the rest of the pack is rebuilt while the pointer moves. */
function movableInstance(mesh: THREE.InstancedMesh, index: number, p: PlacedProp,
  shadow: THREE.BufferGeometry | undefined, quad: number): Piece {
  const matrix = new THREE.Matrix4()
  mesh.getMatrixAt(index, matrix)
  const bounds = mesh.geometry.boundingBox!.clone().applyMatrix4(matrix)
  const radius = Math.max(bounds.max.x - bounds.min.x, bounds.max.z - bounds.min.z) / 2
  const attribute = shadow?.getAttribute('position')
  const start = quad * 4
  const corners = attribute && quad >= 0 ? Array.from({ length: 4 }, (_, i) => ({
    x: attribute.getX(start + i) - p.x, z: attribute.getZ(start + i) - p.z,
  })) : []
  return {
    id: p.propId, home: p, position: { x: p.x, z: p.z }, radius, bounds,
    surface: p.onDesk ? 'desk' : p.onPlatform ? 'platform' : 'board',
    move(x,z) {
      matrix.elements[12] = x
      matrix.elements[14] = z
      mesh.setMatrixAt(index, matrix)
      mesh.instanceMatrix.needsUpdate = true
      mesh.boundingSphere = null
      if (attribute && shadow && corners.length) {
        corners.forEach((corner,i) => {
          attribute.setX(start + i, x + corner.x)
          attribute.setZ(start + i, z + corner.z)
        })
        attribute.needsUpdate = true
        shadow.boundingSphere = null
      }
    },
  }
}

/** Session-local positions, independent of the shared diagram and placement seed. */
export class Tabletop {
  private readonly pieces = new Map<string, Piece>()
  private readonly moved = new Map<string, Point>()
  private readonly point = new THREE.Vector3()

  addPack(build: DecorBuildResult, placed: PlacedProp[]) {
    const shadow = build.group.children.find(o => o.userData.decorContactProps) as THREE.Mesh | undefined
    const quads: string[] = shadow?.userData.decorContactProps ?? []
    for (const mesh of build.group.children) {
      if (!(mesh instanceof THREE.InstancedMesh)) continue
      const items = placed.filter(p => p.archetypeId === mesh.userData.decorArchetype)
      items.forEach((p, i) => this.pieces.set(p.propId, movableInstance(mesh, i, p, shadow?.geometry, quads.indexOf(p.propId))))
    }
  }

  clear() { this.pieces.clear() }

  forget() { this.moved.clear() }

  restorePack(layout: TableLayout) {
    if (this.moved.size === 0) return
    // Stage the whole arrangement before checking it so two pieces can swap
    // places. Returning a rejected piece home can displace a neighbour.
    for (const [id, pos] of this.moved) {
      if (!this.pieces.has(id)) this.moved.delete(id)
      else this.returnTo(id, pos.x, pos.z)
    }
    let count
    do {
      count = this.moved.size
      for (const [id, { x, z }] of this.moved) {
        const piece = this.pieces.get(id)!
        if (!canSlide(piece, x, z, layout, this.pieces.values())) {
          this.returnTo(id, piece.home.x, piece.home.z)
        }
      }
    } while (this.moved.size < count)
  }

  pick(ray: THREE.Ray) {
    let nearest = Infinity
    let result: { id: string; point: THREE.Vector3 } | null = null
    for (const { id, bounds } of this.pieces.values()) {
      const hit = ray.intersectBox(bounds, this.point)
      if (!hit) continue
      const distance = hit.distanceToSquared(ray.origin)
      if (distance < nearest) {
        nearest = distance
        result = { id, point: hit.clone() }
      }
    }
    return result
  }

  position(id: string): Readonly<Point> | undefined {
    return this.pieces.get(id)?.position
  }

  slide(id: string, x: number, z: number, layout: TableLayout) {
    const piece = this.pieces.get(id)
    if (!piece || !canSlide(piece, x, z, layout, this.pieces.values())) return false
    if (piece.position.x !== x || piece.position.z !== z) this.returnTo(id, x, z)
    return true
  }

  reset(id: string) {
    const piece = this.pieces.get(id)
    if (!piece || !this.moved.has(id)) return false
    // The pack already validated this spot using the model's footprint.
    // Only another locally moved prop can have taken it since placement.
    const { x, z } = piece.home
    for (const [otherId, pos] of this.moved) {
      if (otherId === id) continue
      const other = this.pieces.get(otherId)
      if (other && Math.hypot(x - pos.x, z - pos.z) < piece.radius + other.radius + 3) return false
    }
    this.returnTo(id, x, z)
    return true
  }

  returnTo(id: string, x: number, z: number) {
    const piece = this.pieces.get(id)
    if (!piece) return
    piece.bounds.translate(this.point.set(x - piece.position.x, 0, z - piece.position.z))
    piece.move(x, z)
    piece.position.x = x
    piece.position.z = z
    if (x === piece.home.x && z === piece.home.z) this.moved.delete(id)
    else this.moved.set(id, { x, z })
  }
}
