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
import { buildCable, sameCable, type CableOptions } from './cable'
import { cableYAt } from './cableProfile'
import { cablePath, connectionPath, samplePath } from './connectionPath'
import type { Connection } from '../types'

const start = { x: 0, y: 0, w: 200, h: 100 }
const end = { ...start, x: 440 }
const link: Connection = { id: 'test', fromId: 'a', toId: 'b', type: 'solid' }
function options(gap = 240): CableOptions {
  return {
    pts: samplePath(cablePath(link, start, { ...end, x: start.w + gap })),
    fromY: 16, toY: 18, fromTop: 36, toTop: 50, supportY: 0,
    signal: '#ffaa33', jacket: '#454e56', clock: { value: 1 }, phase: .63,
    opacity: 1, highlighted: false, compact: false, dash: null, lit: true,
  }
}

describe('physical connections', () => {
  it.each([1, 10, 20])('never doubles back through facing sockets at gap %i', gap => {
    const { pts } = options(gap)
    for (let i = 1; i < pts.length; i++) expect(pts[i].x).toBeGreaterThan(pts[i - 1].x)
  })

  it('keeps the arrow continuous across the transition', () => {
    const gap = 210
    const cable = (n: number) => buildCable(options(n))!
    const a = cable(gap - .01), b = cable(gap + .01)
    expect(Math.hypot(a.head.x - b.head.x, a.head.y - b.head.y)).toBeLessThan(.1)
  })

  it('keeps the marker clear of a tall destination facing away from the camera', () => {
    const o = options(240)
    const { head, line } = buildCable(o)!
    const setback = line.at(-1)!.x - head.x
    expect(setback).toBeGreaterThan((o.toTop - head.y) * Math.tan(55 * Math.PI / 180))
    expect(setback).toBeLessThan(120)
  })

  it('keeps a rear marker visible when the camera zooms toward the front of the target', () => {
    const o = options(360)
    // A 3:4 diagonal approaches the destination from behind at the iso preset.
    o.pts = Array.from({ length: 25 }, (_, i) => ({ x: 9 * i, y: 12 * i }))
    const { triangle, line } = buildCable(o)!
    const end = line.at(-1)!
    const camera = { z: end.z + 760, y: o.toTop + 375 }
    // Intersect each sightline with the plane of the roof. All three
    // corners must emerge behind the wall, with room for the dark rim.
    for (const p of triangle) {
      const t = (o.toTop - p.y) / (camera.y - p.y)
      expect(p.z + (camera.z - p.z) * t).toBeLessThan(end.z - 3)
    }
  })

  it('plugs into both walls and a drum perimeter while flat lines retain their setbacks', () => {
    const cable = samplePath(cablePath(link, start, end, undefined, 46))
    const flat = samplePath(connectionPath(link, start, end))
    expect(cable[0]).toEqual({ x: 200, y: 50 })
    expect(cable.at(-1)).toEqual({ x: 494, y: 50 })
    expect(flat[0].x).toBe(204)
    expect(flat.at(-1)?.x).toBe(426)
  })

  it('retains the locks and bends of the authored route', () => {
    const waypoint = { x: 288, y: 178 }
    const c = { ...link, lockedToAnchors: true, fromAnchor: 2, toAnchor: 4, waypoints: [waypoint] }
    const a = connectionPath(c, start, end)
    const b = cablePath(c, start, end)
    expect(b.fromEdge).toEqual(a.fromEdge)
    expect(b.toEdge).toEqual(a.toEdge)
    expect(samplePath(b)[24]).toEqual(waypoint)
    const o = options()
    o.pts = samplePath(b)
    const { line, profile } = buildCable(o)!
    expect(line[24].y).toBeCloseTo(cableYAt(profile, .5))
    expect(profile.distances![24]).not.toBeCloseTo(profile.total * .5)
  })

  it('keeps a short bridge above the roofs and its head on the bridge in either direction', () => {
    const o = options(44)
    for (const sign of [1, -1]) {
      const { line, head, triangle, profile, radius } = buildCable(o)!
      expect(line[12].y).toBeGreaterThan(o.toTop)
      expect(head.y - line[12].y).toBeLessThan(radius)
      expect(head.x).toBe(triangle[0].x)
      expect(Math.sign(head.x - triangle[1].x)).toBe(sign)
      expect(Math.cos(head.angle)).toBeCloseTo(sign)
      expect(line[0].y).toBe(profile.yFrom)
      expect(line.at(-1)?.y).toBe(profile.yTo)
      o.pts.reverse()
    }
  })

  it('samples by length on uneven segments, including repeated points', () => {
    const o = options()
    o.pts = [0, 0, 1, 2, 120, 240, 240].map(x => ({ x, y: 0 }))
    const { line, profile } = buildCable(o)!
    expect(line).toHaveLength(5)
    expect(line[1].y).toBeCloseTo(o.fromY, 2)
    expect(cableYAt(profile, 4 / 6)).toBe(profile.yRest)
    expect(buildCable({ ...o, pts: o.pts.slice(0, 2) })).toBeNull()
    expect(buildCable({ ...o, pts: [{ x: NaN, y: 2 }, ...o.pts] })).toBeNull()
  })

  it.each([1, 30, 40, 88, 180, 500])('has finite indexed geometry and a shared clock at gap %i', gap => {
    const o = options(gap)
    const { mesh } = buildCable({ ...o, lit: false, highlighted: true })!
    const g = mesh.geometry
    expect(g.groups).toHaveLength(0)
    expect(g.index!.count % 3).toBe(0)
    expect(g.index!.array.every(i => i < g.attributes.position.count)).toBe(true)
    for (const attribute of Object.values(g.attributes)) expect(attribute.array.every(Number.isFinite)).toBe(true)
    expect(mesh.material.uniforms.uClock).toBe(o.clock)
    expect(Math.min(...g.attributes.uv.array.filter((_, i) => i % 2 === 0))).toBeLessThanOrEqual(0)
    expect(Math.max(...g.attributes.uv.array.filter((_, i) => i % 2 === 0))).toBeGreaterThanOrEqual(gap)
  })

  it('keeps an unselected cable still while a neighbour shares the moving clock', () => {
    const o = options()
    const idle = buildCable(o)!.mesh.material.uniforms.uClock
    const active = buildCable({ ...o, highlighted: true })!.mesh.material.uniforms.uClock
    o.clock.value = 23
    expect(idle.value).toBe(-1)
    expect(active.value).toBe(23)
  })

  it('rounds both Studio fittings and tilts their brass bevels away from each wall', () => {
    const { mesh, radius } = buildCable(options())!
    const { normal, uv, position } = mesh.geometry.attributes
    const edges = [0, 0]
    let maxHeight = 0
    for (let i = 0; i < uv.count; i++) {
      if (uv.getY(i) !== 7) continue
      const end = uv.getX(i) > 120
      edges[Number(end)]++
      const nx = normal.getX(i)
      expect(end ? -nx : nx).toBeGreaterThan(.2)
      expect(Math.hypot(nx, normal.getY(i), normal.getZ(i))).toBeCloseTo(1, 5)
      maxHeight = Math.max(maxHeight, Math.abs(position.getY(i) - (end ? 18 : 16)))
    }
    // Two bevels per socket, each with two rings of 24 samples.
    expect(edges).toEqual([96, 96])
    expect(maxHeight).toBeLessThan(2 * radius)
    mesh.geometry.dispose()
    mesh.material.dispose()
  })

  it('uses fewer triangles in dense diagrams without changing the route or arrow', () => {
    const o = options()
    const full = buildCable(o)!
    const simple = buildCable({ ...o, compact: true })!
    expect(simple.mesh.geometry.index!.count).toBeLessThan(full.mesh.geometry.index!.count / 2)
    expect(simple.mesh.castShadow).toBe(false)
    expect(simple.head).toEqual(full.head)
    expect(simple.line).toEqual(full.line)
  })

  it('drops shadow casters when a lit scene switches to an unlit theme', () => {
    const lit = options()
    const unlit = { ...lit, lit: false }
    expect(buildCable(lit)!.mesh.castShadow).toBe(true)
    expect(buildCable(unlit)!.mesh.castShadow).toBe(false)
    expect(sameCable(lit, unlit)).toBe(false)
  })

  it('dims the whole mesh with the same opacity as the focus signal', () => {
    const { mesh } = buildCable({ ...options(), opacity: .15 })!
    expect(mesh.material.opacity).toBe(.15)
    expect(mesh.material.uniforms.uAlpha.value).toBe(.15)
    expect(mesh.material.depthWrite).toBe(false)
    expect(mesh.castShadow).toBe(false)
  })

  it('reuses only unchanged cables across edits, including the live clock and appearance', () => {
    const a = options()
    const b = { ...options(), clock: a.clock }
    expect(sameCable(a, b)).toBe(true)
    for (const change of [{ clock: { value: 1 } }, { opacity: .4 }, { dash: [2, 3] as const },
      { fromTop: 45 }, { highlighted: true }, { signal: '#ff0000' }, { compact: true }, { lit: false }]) {
      expect(sameCable(a, { ...b, ...change })).toBe(false)
    }
    b.pts[4].x++
    expect(sameCable(a, b)).toBe(false)
  })
})
