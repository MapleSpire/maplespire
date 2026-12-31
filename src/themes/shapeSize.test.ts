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
import type { C4Object, Diagram } from '../types'
import { filterAndMergeDiagramData } from '../lib/viewLayouts'
import { getTheme } from './registry'
import { diagramShapeSize, objectsForDiagramLayout } from './shapeSize'

const base = { width: 160, height: 100 }
const api = { type: 'app', name: 'API SAOE' } as const

describe('Illustrated diagram sizes', () => {
  it.each(['studio', 'cyberpunk', 'eightbit', 'graffiti', 'c4'])('uses the 2D prototype dimensions in %s', (id) => {
    const art = getTheme(id)!.canvas2d!.art
    expect(diagramShapeSize(art, api)).toEqual({ width: 200, height: 150 })
    expect(diagramShapeSize(art, { type: 'store' }, base)).toEqual({ width: 200, height: 158 })
    expect(diagramShapeSize(art, { type: 'actor' })).toEqual({ width: 200, height: 170 })
    for (const type of ['app', 'system', 'component'] as const) {
      expect(diagramShapeSize(art, { type }, base)).toEqual({ width: 200, height: 150 })
    }
    const saved = { width: 208, height: 162 }
    expect(diagramShapeSize(art, api, saved)).toBe(saved)
  })

  it('shares illustrated proportions with the board without resizing an authored shape', () => {
    const art = getTheme('studio')!.canvas2d!.art
    for (const type of ['actor', 'app', 'store', 'system', 'component'] as const) {
      expect(diagramShapeSize('3d', { type }, base)).toEqual(diagramShapeSize(art, { type }))
    }
    const custom = { width: 190, height: 100 }
    expect(diagramShapeSize('3d', api, custom)).toBe(custom)
  })

  it.each([160, 200])('shows the old %i × 100 systems at board size even after a 3D fork', width => {
    const size = { width, height: 100 }
    const position = { x: 123, y: 345 }
    const system = { id: 's', type: 'system', size, position } as C4Object
    const diagram: Diagram = {
      id: 'context', name: 'Context', type: 'context', objectIds: ['s'], connectionIds: [], groupIds: [],
      layouts: { s: { size, position } },
    }
    const project = (space: '2d' | '3d') => filterAndMergeDiagramData(diagram, [system], [], [], space).filteredObjects[0]
    const board = { width, height: width * .75 }
    expect(project('3d')).toMatchObject({ position, size: board })
    const moved = { x: 20, y: 40 }
    diagram.layouts3d = { s: { position: moved, size } }
    expect(project('3d')).toMatchObject({ position: moved, size: board })
    expect(objectsForDiagramLayout('3d', diagram, [system])[0].size).toEqual({ width: 200, height: 150 })
    expect(project('2d')).toMatchObject({ position, size })
    expect(diagram.layouts3d.s.size).toEqual({ width, height: 100 })
    const custom = { width: 220, height: 100 }
    diagram.layouts3d.s.size = custom
    expect(project('3d').size).toBe(custom)
    if (width === 200) {
      expect(diagramShapeSize('3d', api, size)).toBe(size)
      expect(diagramShapeSize(getTheme('cyberpunk')!.canvas2d!.art, system, size)).toBe(size)
    }
  })

  it('preserves defaults on other surfaces and honours a size changed in one dimension', () => {
    expect(diagramShapeSize(undefined, api)).toEqual(base)
    expect(diagramShapeSize(getTheme('maplespire')!.canvas2d!.art, api)).toEqual(base)
    const custom = { width: 220, height: 100 }
    expect(diagramShapeSize(getTheme('c4')!.canvas2d!.art, api, custom)).toBe(custom)
  })

  it('plans the visible objects with local overrides, without changing the model or another view', () => {
    const art = getTheme('c4')!.canvas2d!.art
    const custom = { width: 180, height: 160 }
    const objects = ['api', 'user', 'other'].map(id => ({ id, ...api, size: base } as C4Object))
    const diagram = { objectIds: ['api', 'user'], layouts: { user: { size: custom } } } as unknown as Diagram
    const planned = objectsForDiagramLayout(art, diagram, objects)
    expect(planned[0].size).toEqual({ width: 200, height: 150 })
    expect(planned[1].size).toBe(custom)
    expect(planned[2]).toBe(objects[2])
    expect(objects.map(o => o.size)).toEqual([base, base, base])
    expect(objectsForDiagramLayout(art, diagram, planned)).toEqual(planned)
    expect(objectsForDiagramLayout(undefined, diagram, objects)).toBe(objects)
  })
})
