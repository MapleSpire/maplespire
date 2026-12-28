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
import { DIAGRAM_META_STORE_FIELDS, LocalDiagramEdits } from './localDiagramEdits'
import type { Diagram } from '../../types'

const diagram = (id: string, extra: Partial<Diagram> = {}): Diagram => ({
  id, name: id, type: 'container', objectIds: [], connectionIds: [], groupIds: [], layouts: {}, ...extra,
}) as Diagram

describe('LocalDiagramEdits', () => {
  it('owes nothing for an untouched diagram, and no removal for an id it never held', () => {
    const edits = new LocalDiagramEdits()
    const a = diagram('a')
    edits.note([a], [a])
    for (const field of DIAGRAM_META_STORE_FIELDS) expect(edits.fieldOwed('a', field)).toBe(false)
    expect(edits.removalOwed('a')).toBe(false)
    expect(edits.removalOwed('colleague')).toBe(false)
    expect(edits.size).toBe(0)
  })

  it('owes exactly the fields a local edit changed', () => {
    const edits = new LocalDiagramEdits()
    const a = diagram('a', { objectIds: ['o1'] })
    // A new ref with an equal array is not an edit of that array.
    edits.note([a], [{ ...a, name: 'renamed', objectIds: ['o1'] }])
    expect(edits.fieldOwed('a', 'name')).toBe(true)
    expect(edits.fieldOwed('a', 'objectIds')).toBe(false)
    expect(edits.fieldOwed('a', 'type')).toBe(false)
    edits.note([a], [{ ...a, objectIds: ['o1', 'o2'], objectScopes: { o1: 'local' } as never }])
    expect(edits.fieldOwed('a', 'objectIds')).toBe(true)
    expect(edits.fieldOwed('a', 'objectScopes')).toBe(true)
    expect(edits.fieldOwed('a', 'connectionIds')).toBe(false)
  })

  it('a non-meta field (a layout) owes nothing', () => {
    const edits = new LocalDiagramEdits()
    const a = diagram('a')
    edits.note([a], [{ ...a, layouts: { o1: { position: { x: 1, y: 2 }, size: { width: 3, height: 4 } } } }])
    expect(edits.size).toBe(0)
  })

  it('a creation owes every field; a removal owes the removal and drops the fields', () => {
    const edits = new LocalDiagramEdits()
    const a = diagram('a')
    const b = diagram('b')
    edits.note([a], [a, b])
    for (const field of DIAGRAM_META_STORE_FIELDS) expect(edits.fieldOwed('b', field)).toBe(true)
    edits.note([a, b], [a])
    expect(edits.removalOwed('b')).toBe(true)
    expect(edits.fieldOwed('b', 'name')).toBe(false)
    expect(edits.pendingRemovals()).toEqual(['b'])
  })

  it('a re-creation (undo) cancels the removal', () => {
    const edits = new LocalDiagramEdits()
    const a = diagram('a')
    edits.note([a], [])
    expect(edits.removalOwed('a')).toBe(true)
    edits.note([], [a])
    expect(edits.removalOwed('a')).toBe(false)
    expect(edits.fieldOwed('a', 'name')).toBe(true)
  })

  it('an explicit delete of an id the slice does not hold is a removal', () => {
    const edits = new LocalDiagramEdits()
    const a = diagram('a')
    edits.note([a], [a], [], ['off-store'])
    expect(edits.removalOwed('off-store')).toBe(true)
    // The same list again is not a new delete; a cleared list is not an undo.
    edits.removalExpressed('off-store')
    edits.note([a], [a], ['off-store'], ['off-store'])
    expect(edits.removalOwed('off-store')).toBe(false)
  })

  it('one id removed and another created in ONE tick, same length: both noted', () => {
    const edits = new LocalDiagramEdits()
    const a = diagram('a')
    edits.note([a, diagram('b')], [a, diagram('c')])
    expect(edits.removalOwed('b')).toBe(true)
    expect(edits.fieldOwed('c', 'name')).toBe(true)
  })

  it('an edit in a tick that also creates (the slow path) owes the edited field', () => {
    const edits = new LocalDiagramEdits()
    const a = diagram('a')
    edits.note([a], [{ ...a, type: 'component' }, diagram('n')])
    expect(edits.fieldOwed('a', 'type')).toBe(true)
    expect(edits.fieldOwed('a', 'name')).toBe(false)
  })

  it('a removal ends where a shard it was removed from lists the id again', () => {
    const edits = new LocalDiagramEdits()
    const a = diagram('a')
    edits.note([a], [])
    expect(edits.recreatedIn('a', 'shard-1')).toBe(false)
    edits.removedFrom('a', 'shard-1')
    expect(edits.recreatedIn('a', 'shard-1')).toBe(true)
    expect(edits.recreatedIn('a', 'shard-2')).toBe(false)
    // A fresh local delete starts over.
    edits.note([], [a])
    edits.note([a], [])
    expect(edits.recreatedIn('a', 'shard-1')).toBe(false)
  })

  // the DiagramDoc field-level writes (case 2): an owed composition list carries the members
  // this session changed, an owed scope map the keys — never for a creation.
  it('an owed list records the members added and removed, across ticks; a scope map its keys', () => {
    const edits = new LocalDiagramEdits()
    const a = { ...diagram('a'), objectIds: ['x', 'y'], objectScopes: { x: 'internal' } } as Diagram
    const b = { ...a, objectIds: ['y', 'p'] }
    const c = { ...b, objectIds: ['y', 'p', 'q'], objectScopes: { x: 'internal', p: 'external' } } as Diagram
    edits.note([a], [b])
    edits.note([b], [c])
    expect([...edits.elementsOwed('a', 'objectIds')!].map(([id, mark]) => [id, mark.present]))
      .toEqual([['p', true], ['x', false], ['q', true]])
    expect([...edits.elementsOwed('a', 'objectScopes')!.keys()]).toEqual(['p'])
    expect(edits.elementsOwed('a', 'groupIds')).toBeUndefined()
    // The diagram's composition held, the rest expressed: only it stays.
    edits.expressedExcept('a', ['objectIds'])
    expect(edits.elementsOwed('a', 'objectIds')).toBeDefined()
    expect(edits.elementsOwed('a', 'objectScopes')).toBeUndefined()
    edits.expressed('a')
    expect(edits.elementsOwed('a', 'objectIds')).toBeUndefined()
    // A creation is owed whole: no element record, even after a later edit.
    const n = diagram('n')
    edits.note([], [n])
    edits.note([n], [{ ...n, objectIds: ['z'] }])
    expect(edits.fieldOwed('n', 'objectIds')).toBe(true)
    expect(edits.elementsOwed('n', 'objectIds')).toBeUndefined()
    // A removal forgets them.
    edits.note([a], [b])
    edits.note([b], [])
    expect(edits.elementsOwed('a', 'objectIds')).toBeUndefined()
  })

  it('leaveMembers: only these gestures, in the direction named, and a list with none left is owed no more', () => {
    const edits = new LocalDiagramEdits()
    const a = diagram('a')
    const b = { ...a, name: 'renamed', objectIds: [...a.objectIds, 'x', 'y'], groupIds: [...a.groupIds, 'x'] }
    edits.note([a], [b])
    edits.leaveMembers('a', [{ list: 'objectIds', id: 'y', present: false }, { list: 'connectionIds', id: 'x', present: true }])
    expect([...edits.elementsOwed('a', 'objectIds')!.keys()]).toEqual(['x', 'y'])
    edits.leaveMembers('a', [{ list: 'objectIds', id: 'x', present: true }])
    expect([...edits.elementsOwed('a', 'objectIds')!.keys()]).toEqual(['y'])
    expect([...edits.elementsOwed('a', 'groupIds')!.keys()]).toEqual(['x'])
    edits.leaveMembers('a', [{ list: 'objectIds', id: 'y', present: true }, { list: 'groupIds', id: 'x', present: true }])
    expect(['objectIds', 'groupIds', 'name'].map((field) => edits.fieldOwed('a', field as 'name'))).toEqual([false, false, true])
    edits.expressed('a')
    edits.note([a], [{ ...a, objectIds: [...a.objectIds, 'x'] }])
    edits.leaveMembers('a', [{ list: 'objectIds', id: 'x', present: true }])
    expect(edits.size, 'nothing owed: no record of the diagram').toBe(0)
    // A creation is owed whole.
    edits.note([], [diagram('n')])
    edits.leaveMembers('n', [{ list: 'objectIds', id: 'x', present: true }])
    expect(edits.fieldOwed('n', 'objectIds')).toBe(true)
  })

  it('expressed and removalExpressed settle; reset forgets', () => {
    const edits = new LocalDiagramEdits()
    const a = diagram('a')
    edits.note([a], [{ ...a, name: 'x' }])
    edits.expressed('a')
    expect(edits.fieldOwed('a', 'name')).toBe(false)
    edits.note([a], [])
    edits.removalExpressed('a')
    expect(edits.removalOwed('a')).toBe(false)
    edits.note([a], [{ ...a, name: 'y' }], [], ['z'])
    edits.reset()
    expect(edits.size).toBe(0)
  })
})
