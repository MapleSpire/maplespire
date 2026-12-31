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
import { CableSignals, SIGNAL_BUDGET, type SignalRoute, type SignalStyle } from './cableSignals'

const STYLES: SignalStyle[] = ['traveling-dot', 'gradient-flow', 'lightning', 'pulse', 'sparkle', 'energy-beam', 'neon-dash', 'strands', 'electric']
const route = (over: Partial<SignalRoute> = {}): SignalRoute => ({
  line: [{ x: 0, y: 0, z: 0 }, { x: 100, y: 0, z: 0 }, { x: 100, y: 0, z: 300 }],
  phase: 0, radius: 2, strength: 1, color: '#f80', ...over,
})
const signals = (routes: SignalRoute[], style: SignalStyle, capacity = CableSignals.room(routes.length)) => {
  const made = new CableSignals({ value: 1 }, capacity, true)
  new THREE.Group().add(made.mesh)
  made.follow(routes, '#fff', style)
  return made
}
const pieces = ({ mesh }: CableSignals) => Array.from({ length: mesh.count }, (_, k) => {
  const m = new THREE.Matrix4()
  mesh.getMatrixAt(k, m)
  return m
})
const spot = (m: THREE.Matrix4) => new THREE.Vector3().setFromMatrixPosition(m)
/** Distance to the L of route(). */
const off = ({ x, y, z }: THREE.Vector3) => Math.min(
  Math.hypot(x - Math.min(100, Math.max(0, x)), y, z), Math.hypot(x - 100, y, z - Math.min(300, Math.max(0, z))),
)

describe('CableSignals', () => {
  it('switches from a trailing sphere to a stepped cube without changing the route', () => {
    const wire = route({ index: 1 })
    const made = signals([wire], 'traveling-dot')
    const profile = { signal: '#ffda42', glow: 6, rim: '#ffffff', trail: true }
    made.follow([wire], '#fff', 'traveling-dot', profile)
    made.update(1, 1)
    expect(made.lead(1)?.phase).toBeCloseTo(0.81)
    expect(made.mesh.geometry.type).toBe('SphereGeometry')
    expect(made.mesh.count).toBe(14)
    expect(spot(pieces(made)[1]).z).toBeLessThan(spot(pieces(made)[0]).z)
    made.follow([wire], '#fff', 'traveling-dot', { ...profile, steps: 38, trail: false })
    made.update(1, 1)
    expect(made.lead(1)?.phase).toBe(31 / 38)
    expect(made.mesh.geometry.type).toBe('BoxGeometry')
    expect(made.mesh.count).toBe(1)
    made.update(1.5, 1)
    expect(made.mesh.count).toBe(0)
    made.dispose()
  })

  it('sends a pearl from the source to the target, on the cable', () => {
    const made = signals([route()], 'traveling-dot')
    let last = -1
    for (let i = 0; i < 20; i++) {
      // the whole route lasts 400 / (74 + 48) seconds
      made.update((i / 20) * (400 / 122), 1)
      const at = spot(pieces(made)[0])
      expect(off(at)).toBeLessThan(5)
      expect(at.x + at.z).toBeGreaterThan(last)
      last = at.x + at.z
    }
    expect(last).toBeGreaterThan(300)
  })

  it.each(STYLES)('%s is solid, moves, and stays around its cable', (style) => {
    const made = signals([route()], style)
    let drawn = 0, deep = 0
    const seen = new Set<string>()
    for (let i = 0; i < 40; i++) {
      made.update(1 + i * 0.07, 1)
      const all = pieces(made)
      drawn = Math.max(drawn, all.length)
      if (all.length) seen.add(all.map((m) => m.elements.map((v) => v.toFixed(2)).join()).join('|'))
      for (const m of all) {
        expect(m.elements.every(Number.isFinite)).toBe(true)
        expect(off(spot(m))).toBeLessThan(2 * 9)
        // never a flat decal: every piece has a volume
        deep = Math.max(deep, Math.abs(m.determinant()))
      }
    }
    expect(drawn).toBeGreaterThan(0)
    expect(deep).toBeGreaterThan(0.5)
    expect(seen.size).toBeGreaterThan(10)
  })

  it('gives each style a look of its own', () => {
    const looks = STYLES.map((style) => {
      const made = signals([route()], style)
      made.update(1.6, 1)
      return `${made.mesh.geometry.type} ${made.mesh.count} ${pieces(made)[0]?.elements.map((v) => v.toFixed(1)).join()}`
    })
    expect(new Set(looks).size).toBe(STYLES.length)
  })

  it.each(STYLES)('%s keeps to the budget of a large diagram', (style) => {
    const routes = Array.from({ length: 400 }, (_, i) => route({ phase: i / 400 }))
    const made = signals(routes, style)
    expect(made.capacity).toBe(SIGNAL_BUDGET)
    for (const time of [0.5, 1.3, 2.9]) {
      made.update(time, 1)
      expect(made.mesh.count).toBeLessThanOrEqual(SIGNAL_BUDGET)
      expect(made.mesh.count).toBeGreaterThan(0)
    }
  })

  it('gives back the geometry of every style it showed', () => {
    const made = signals([route()], 'pulse')
    let freed = 0
    const seen = new Set<THREE.BufferGeometry>()
    for (const style of STYLES) {
      made.follow([route()], '#fff', style)
      if (seen.has(made.mesh.geometry)) continue
      seen.add(made.mesh.geometry)
      made.mesh.geometry.addEventListener('dispose', () => freed++)
    }
    made.dispose()
    expect(seen.size).toBe(5)
    expect(freed).toBe(5)
  })

  it('lays its pieces out once per moment, and only while it is on the board', () => {
    const made = signals([route()], 'strands')
    const { instanceMatrix } = made.mesh
    made.update(1, 1)
    const { version } = instanceMatrix
    made.update(1, 1)
    expect(instanceMatrix.version).toBe(version)
    made.follow([route()], '#fff', 'pulse')
    made.update(1, 1)
    expect(instanceMatrix.version).toBe(version + 1)
    made.mesh.removeFromParent()
    made.update(2, 1)
    expect(instanceMatrix.version).toBe(version + 1)
  })

  it('is left alone by the clean-up of a board that is built again', () => {
    // Scene3D disposes what a build made, except shared assets. The program
    // of the signals was linked again after each one: 270 ms in one frame.
    expect(signals([route()], 'pulse').mesh.userData.sharedAsset).toBe(true)
  })

  it('leaves dimmed and degenerate cables alone', () => {
    const made = signals([route({ strength: 0.2 }), route({ line: [{ x: 0, y: 0, z: 0 }] }), route()], 'traveling-dot')
    made.update(1, 1)
    expect(made.count).toBe(1)
    expect(made.mesh.count).toBe(1)
  })

  it('hides while the animations are off and until the cables are connected', () => {
    const made = signals([route()], 'strands')
    made.update(-1, 1)
    expect(made.mesh.visible).toBe(false)
    made.update(1, 0.5)
    expect(made.mesh.visible).toBe(false)
    made.update(1, 1)
    expect(made.mesh.visible).toBe(true)
  })
})
