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

// Regression: the DSL export of an ordinary landscape was refused by Structurizr,
// or read back with other text. Each expectation below was checked by hand against
// the official parser (structurizr-dsl 5.0.3) on 2026-12-24. That parser does not
// run in this suite: these tests pin the text it accepted.

import { describe, expect, it } from 'vitest'
import type { C4Object, Connection, Diagram } from '../../types'
import type { ExportBundle } from './types'
import { useModelStore } from '../../stores/modelStore'
import { parseWorkspace } from '../structurizr/parser'
import { mapWorkspace } from '../structurizr/mapper'
import { parseWorkspaceJson } from '../structurizr/json/parse'
import { mapWorkspace as mapJson } from '../structurizr/json/mapWorkspace'
import { buildStructurizrDsl } from './structurizr'
import { buildStructurizrJson } from './structurizrJson'

function object(id: string, type: C4Object['type'], parentId?: string, extra: Partial<C4Object> = {}): C4Object {
  return {
    id, name: id, type, parentId,
    position: { x: 0, y: 0 }, size: { width: 160, height: 100 },
    tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
    ...extra,
  }
}

const connection = (id: string, fromId: string, toId: string, label = '', extra: Partial<Connection> = {}): Connection =>
  ({ id, fromId, toId, label, type: 'solid', ...extra })

function bundle(objects: C4Object[], connections: Connection[] = [], diagrams: Diagram[] = []): ExportBundle {
  return {
    landscapeName: 'W', generatedAt: '2026-12-24T00:00:00.000Z', diagrams, activeDiagramId: null, flowsByDiagram: {},
    objects, connections, groups: [], domains: [], tags: [], decisionRecords: [],
  }
}

const relationshipLines = (dsl: string) =>
  dsl.split('\n').filter((line) => line.includes('->')).map((line) => line.trim())

const LANDSCAPE = [
  object('shop', 'system'), object('web', 'app', 'shop'), object('cart', 'component', 'web'),
  object('bank', 'system'), object('ledger', 'app', 'bank'),
]

describe('relationship order', () => {
  // `web -> bank` makes Structurizr derive `shop -> bank` with the same text, so
  // the authored `shop -> bank` after it was "already exists".
  it('writes a relationship before a deeper one that implies it', () => {
    const dsl = buildStructurizrDsl(bundle(LANDSCAPE, [
      connection('c1', 'web', 'bank', 'uses'),
      connection('c2', 'shop', 'bank', 'uses'),
    ]))
    expect(relationshipLines(dsl)).toEqual(['shop -> bank "uses"', 'web -> bank "uses"'])
  })

  it('orders every level when both ends are nested', () => {
    const dsl = buildStructurizrDsl(bundle(LANDSCAPE, [
      connection('c1', 'cart', 'ledger'),
      connection('c2', 'web', 'ledger'),
      connection('c3', 'web', 'bank'),
      connection('c4', 'shop', 'ledger'),
      connection('c5', 'shop', 'bank'),
    ]))
    expect(relationshipLines(dsl)).toEqual([
      'shop -> bank', 'shop -> ledger', 'web -> bank', 'web -> ledger', 'cart -> ledger',
    ])
  })

  it('leaves the order alone when nothing collides', () => {
    const dsl = buildStructurizrDsl(bundle(LANDSCAPE, [
      connection('c1', 'web', 'bank', 'pays'),
      connection('c2', 'ledger', 'shop', 'notifies'),
      connection('c3', 'shop', 'bank', 'uses'),
    ]))
    expect(relationshipLines(dsl)).toEqual(['web -> bank "pays"', 'ledger -> shop "notifies"', 'shop -> bank "uses"'])
  })

  it('keeps the same text after a re-import', () => {
    const first = buildStructurizrDsl(bundle(LANDSCAPE, [
      connection('c1', 'web', 'bank', 'uses'),
      connection('c2', 'shop', 'bank', 'uses'),
    ]))
    const again = mapWorkspace(parseWorkspace(first))
    expect(again.connections).toHaveLength(2)
    expect(relationshipLines(buildStructurizrDsl(bundle(again.objects, again.connections)))).toEqual(relationshipLines(first))
  })
})

describe('derived roll-ups', () => {
  // The real store derives the roll-up as soon as a context diagram shows both systems.
  function storeBundle(label: string): ExportBundle {
    const diagram: Diagram = {
      id: 'd', name: 'Context', type: 'context', objectIds: ['shop', 'bank'], connectionIds: [], groupIds: [],
    } as unknown as Diagram
    useModelStore.setState({
      objects: LANDSCAPE, connections: [connection('c1', 'web', 'bank', label)], groups: [], diagrams: [diagram], currentDiagramId: 'd',
    })
    useModelStore.getState().syncLowerConnections('d')
    const { objects, connections, diagrams } = useModelStore.getState()
    expect(connections.filter((c) => c.kind === 'lower'), 'the store derived no roll-up').toHaveLength(1)
    return bundle(objects, connections, diagrams)
  }

  it.each(['', 'uses'])('does not write one as an authored relationship (label %j)', (label) => {
    const lines = relationshipLines(buildStructurizrDsl(storeBundle(label)))
    expect(lines).toEqual([label ? `web -> bank "${label}"` : 'web -> bank'])
  })
})

describe('backslashes', () => {
  const roundTrip = (description: string) => {
    const dsl = buildStructurizrDsl(bundle([object('shop', 'system', undefined, { description })]))
    return { dsl, read: mapWorkspace(parseWorkspace(dsl)).objects[0].description }
  }

  it.each([
    ['a path', String.raw`C:\data`],
    ['a path to a t', String.raw`C:\temp`],
    ['a network share', String.raw`\\server\share`],
    ['pairs only', String.raw`\\server`],
    ['a backslash before a quote', String.raw`say \"hi\"`],
    ['a regular expression', String.raw`^\d+\.\d+$`],
  ])('writes %s as is and reads it back', (_, value) => {
    const { dsl, read } = roundTrip(value)
    expect(dsl).toContain(`"${value.replaceAll('"', '\\"')}"`)
    expect(read).toBe(value)
  })

  // The DSL has no spelling for these two: `\n` is a line end and `\"` a quote.
  it.each([
    [String.raw`C:\new`, 'C:/new'],
    ['C:\\data\\', String.raw`C:\data/`],
    ['\\\\', String.raw`\/`],
  ])('writes %s as %s, the nearest value the DSL can hold', (value, written) => {
    const { dsl, read } = roundTrip(value)
    expect(dsl).toContain(`"${written}"`)
    expect(read).toBe(written)
  })

  it('keeps an owner whose name holds quotes', () => {
    const owner = { id: 'o', kind: 'person', source: 'external', name: 'Al "Ace" Roy' } as const
    const dsl = buildStructurizrDsl(bundle([
      object('shop', 'system', undefined, { ownerAssignments: { o: owner }, ownerAssignmentOrder: ['o'] }),
    ]))
    const [read] = mapWorkspace(parseWorkspace(dsl)).objects
    expect(Object.values(read.ownerAssignments ?? {}).map((o) => o.name)).toEqual(['Al "Ace" Roy'])
  })

  it('adds no marker to a file that holds no backslash', () => {
    expect(roundTrip('say "hi"').dsl.startsWith('workspace ')).toBe(true)
  })

  it('agrees with the workspace JSON export', () => {
    const objects = [object('shop', 'system', undefined, { description: String.raw`\\server\share` })]
    const fromDsl = mapWorkspace(parseWorkspace(buildStructurizrDsl(bundle(objects)))).objects[0].description
    const fromJson = mapJson(parseWorkspaceJson(buildStructurizrJson(bundle(objects)))).objects[0].description
    expect(fromDsl).toBe(fromJson)
  })
})
