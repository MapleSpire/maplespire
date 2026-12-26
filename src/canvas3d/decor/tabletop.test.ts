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
import { canSlide, Tabletop, type TableLayout } from './tabletop'

const layout: TableLayout = {
  board: { x: 0, z: 0, w: 600, h: 400 },
  inset: 12, deskBand: 120, lamp: { x: -50, z: 60, r: 30 },
  groups: [{ x: 120, y: 80, w: 120, h: 120 }],
  obstacles: [{ x: 360, y: 130, w: 50, h: 30 }],
  lines: [[{ x: 320, z: 40 }, { x: 510, z: 230 }]],
}

describe('local tabletop interactions', () => {
  it('keeps miniatures on their support and out of diagram content', () => {
    const piece = { id: 'crate', radius: 10, surface: 'board' } as const
    const free = (x: number, z: number) => canSlide(piece, x, z, layout, [
      { id: 'other', position: { x: 270, z: 130 }, radius: 20 },
    ])
    expect(free(80, 80)).toBe(true)
    expect(free(17, 80)).toBe(false)
    expect(free(125, 84)).toBe(false)
    expect(free(165, 130)).toBe(false)
    expect(free(287, 130)).toBe(false)
    expect(free(354, 147)).toBe(false)
    expect(free(460, 184)).toBe(false)
    expect(free(Number.NaN, 0)).toBe(false)
    const raised = { ...piece, surface: 'platform' } as const
    expect(canSlide(raised, 160, 130, layout, [])).toBe(true)
    expect(canSlide(raised, 238, 80, layout, [])).toBe(false)
    const desk = { ...piece, surface: 'desk' } as const
    expect(canSlide(desk, -15, 60, layout, [])).toBe(false)
    expect(canSlide(desk, -48, 200, layout, [])).toBe(true)
    expect(canSlide(desk, -110, 200, layout, [])).toBe(false)
    expect(canSlide(desk, 40, 180, layout, [])).toBe(false)
  })

  it('lets large desk props move in the work zone while respecting the city edge', () => {
    const moose = { id: 'moose', radius: 85, surface: 'desk' } as const
    const workbench = { ...layout, deskBand: undefined }
    expect(canSlide(moose, -200, 260, workbench, [])).toBe(true)
    expect(canSlide(moose, -325, 260, workbench, [])).toBe(false)
    expect(canSlide(moose, -60, 260, workbench, [])).toBe(false)
    expect(canSlide(moose, -200, 260, { ...layout, deskBand: 48 }, [])).toBe(false)
  })

  it('restores the original placement near the rim and retains swaps on a rebuild', () => {
    const table = new Tabletop()
    const group = new THREE.Group()
    const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(20, 10, 20), new THREE.MeshBasicMaterial(), 3)
    mesh.geometry.computeBoundingBox()
    mesh.userData.decorArchetype = 'prop'
    group.add(mesh)
    const placed = [23, 100, 200].map(x => ({
      propId: String(x), archetypeId: 'prop', x, z: 260, scale: 1, rotY: 0, onDesk: false, onPlatform: false,
    }))
    const rebuild = (next: TableLayout) => {
      table.clear()
      placed.forEach(({ x, z }, i) => mesh.setMatrixAt(i, new THREE.Matrix4().makeTranslation(x, 5, z)))
      table.addPack({ group, counts: {}, materials: [], geometries: [] }, placed)
      table.restorePack(next)
    }
    rebuild(layout)
    expect(table.slide('23', 320, 260, layout)).toBe(true)
    expect(table.reset('23')).toBe(true)
    expect(table.position('23')).toEqual({ x: 23, z: 260 })
    expect(table.slide('100', 320, 260, layout)).toBe(true)
    expect(table.slide('200', 100, 260, layout)).toBe(true)
    expect(table.reset('100')).toBe(false)
    expect(table.slide('100', 200, 260, layout)).toBe(true)
    rebuild(layout)
    expect(table.position('100')?.x).toBe(200)
    expect(table.position('200')?.x).toBe(100)
    // A new obstacle displaces one prop. Its home must be freed by the other.
    expect(table.slide('100', 320, 260, layout)).toBe(true)
    rebuild({ ...layout, obstacles: [{ x: 310, y: 250, w: 20, h: 20 }] })
    expect(table.position('100')?.x).toBe(100)
    expect(table.position('200')?.x).toBe(200)
    mesh.dispose()
    mesh.geometry.dispose()
    mesh.material.dispose()
  })

  it('moves the picked instance and its own contact patch, then restores both', () => {
    const table = new Tabletop()
    const group = new THREE.Group()
    const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(12,10,12), new THREE.MeshBasicMaterial(), 2)
    mesh.geometry.computeBoundingBox()
    mesh.userData.decorArchetype = 'crate'
    const placed = [80, 160].map(x => ({
      propId: String(x), archetypeId: 'crate', x, z: 260, scale: 1, rotY: 0, onDesk: false, onPlatform: false,
    }))
    placed.forEach(({ x,z }, i) => mesh.setMatrixAt(i, new THREE.Matrix4().makeTranslation(x,5,z)))
    const shadow = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial())
    const attr = new THREE.Float32BufferAttribute(placed.flatMap(({ x,z }) => [
      x-6,0,z-6, x+6,0,z-6, x+6,0,z+6, x-6,0,z+6,
    ]), 3)
    shadow.geometry.setAttribute('position', attr)
    shadow.userData.decorContactProps = ['80','160']
    group.add(mesh,shadow)
    table.addPack({ group, counts: {}, materials: [], geometries: [] }, placed)
    const at = (x: number) => table.pick(new THREE.Ray(new THREE.Vector3(x, 300, 260), new THREE.Vector3(0,-1,0)))
    const original = Array.from(attr.array)
    expect(at(160)?.id).toBe('160')
    expect(table.slide('160', 310, 260, layout)).toBe(true)
    expect(table.position('160')).toEqual({ x: 310, z: 260 })
    expect(at(160)).toBeNull()
    expect(at(310)?.id).toBe('160')
    expect(attr.getX(4)).toBe(304)
    expect(attr.getX(0)).toBe(74)
    expect(mesh.instanceMatrix.array[28]).toBe(310)
    expect(mesh.instanceMatrix.array[12]).toBe(80)
    expect(table.reset('160')).toBe(true)
    expect(Array.from(attr.array)).toEqual(original)
    expect(placed[1].x).toBe(160)
    table.clear()
    expect(at(160)).toBeNull()
    expect(table.position('160')).toBeUndefined()
  })
})
