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
import { mergeStoredOwedEdits, OwedDiagramDocEdits } from './owedDiagramDocEdits'
import type { Diagram } from '../../types'

const diagram = (fields: Partial<Diagram> & { id: string }): Diagram => ({
  name: 'New Context diagram', type: 'context', objectIds: [], connectionIds: [], groupIds: [], ...fields,
} as Diagram)

describe('OwedDiagramDocEdits', () => {
  it('owes the scalar fields a local edit changed, the last value winning', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a' })
    const renamed = { ...a, name: 'First' }
    owed.note([a], [renamed])
    owed.note([renamed], [{ ...renamed, name: 'Second', domainId: 'd1' }])
    expect(owed.fields('a')).toEqual({ name: 'Second', domainId: 'd1' })
  })

  it('owes nothing for a creation, an untouched diagram or a non-scalar edit', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a' })
    const b = diagram({ id: 'b' })
    owed.note([a], [a, b])
    owed.note([a, b], [{ ...a, objectIds: ['x'], layouts: { x: { position: { x: 1, y: 1 }, size: { width: 1, height: 1 } } } }, b])
    expect(owed.size).toBe(0)
  })

  it('finds the prior diagram by id when the slices are not aligned', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a' })
    const b = diagram({ id: 'b' })
    owed.note([a, b], [{ ...b, name: 'B' }])
    expect(owed.ids()).toEqual(['b'])
  })

  it('a cleared field is owed as a deletion, applied as one', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a', description: 'old' })
    const { description: _drop, ...cleared } = a
    owed.note([a], [cleared as Diagram])
    const draft: Record<string, unknown> = { name: 'New Context diagram', description: 'old' }
    expect(owed.differs('a', draft)).toBe(true)
    owed.applyTo('a', draft)
    expect('description' in draft).toBe(false)
    expect(owed.differs('a', draft)).toBe(false)
  })

  it('overlays a projection that predates the edit, and leaves the others alone', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a' })
    const b = diagram({ id: 'b' })
    owed.note([a, b], [{ ...a, name: 'Typed' }, b])
    const projected = [diagram({ id: 'a' }), b]
    const out = owed.overlay(projected)
    expect(out[0].name).toBe('Typed')
    expect(out[1]).toBe(b)
    // Nothing to change: the very same array.
    const already = [{ ...a, name: 'Typed' }, b]
    expect(owed.overlay(already)).toBe(already)
  })

  it('is retired field by field, as the document comes to hold each value', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a' })
    owed.note([a], [{ ...a, name: 'Typed', skinId: 'studio' }])
    owed.retire('a', { name: 'New Context diagram', skinId: 'studio' })
    expect(owed.fields('a')).toEqual({ name: 'Typed' })
    owed.retire('a', { name: 'Typed', skinId: 'studio' })
    expect(owed.has('a')).toBe(false)
  })

  it('a deletion is retired once the document lacks the field', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a', description: 'old' })
    const { description: _drop, ...cleared } = a
    owed.note([a], [cleared as Diagram])
    owed.retire('a', { name: 'New Context diagram', description: 'old' })
    expect(owed.has('a')).toBe(true)
    owed.retire('a', { name: 'New Context diagram' })
    expect(owed.has('a')).toBe(false)
  })

  it('overlays a deletion too', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a', description: 'old' })
    const { description: _drop, ...cleared } = a
    owed.note([a], [cleared as Diagram])
    const out = owed.overlay([diagram({ id: 'a', description: 'old' })])
    expect('description' in out[0]).toBe(false)
  })

  it('a reorder of equal length never attributes one diagram\'s fields to another', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a', name: 'A' })
    const b = diagram({ id: 'b', name: 'B' })
    owed.note([a, b], [b, a])
    expect(owed.size).toBe(0)
  })

  it('a late write: the replaced value is written over, a third value only when no newer change made it', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a', name: 'Seen' })
    owed.note([a], [{ ...a, name: 'Typed', description: 'D' }], 5_000)
    expect(owed.fields('a')).toEqual({ name: 'Typed', description: 'D' })
    const asked: Array<[string, number]> = []
    // name still holds what the edit replaced: written, no history read.
    // description holds a third value: asked, and newer → yielded.
    const plan = owed.planLateWrite('a', { name: 'Seen', description: 'Theirs' }, (key, at) => {
      asked.push([key, at])
      return true
    })
    expect(plan).toEqual({ write: ['name'], yield: ['description'] })
    expect(asked).toEqual([['description', 5_000]])
    // Not newer: written.
    expect(owed.planLateWrite('a', { name: 'Older', description: 'Theirs' }, () => false))
      .toEqual({ write: ['name', 'description'], yield: [] })
    // Already held: nothing.
    expect(owed.planLateWrite('a', { name: 'Typed', description: 'D' }, () => true)).toEqual({ write: [], yield: [] })
  })

  it('the first replaced value is kept across later edits; the edit time is the last one', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a', name: 'Original' })
    const once = { ...a, name: 'One' }
    owed.note([a], [once], 1_000)
    owed.note([once], [{ ...once, name: 'Two' }], 2_000)
    const plan = owed.planLateWrite('a', { name: 'Original' }, () => true)
    expect(plan.write).toEqual(['name'])
    const asked: number[] = []
    owed.planLateWrite('a', { name: 'Third' }, (_key, at) => { asked.push(at); return false })
    expect(asked).toEqual([2_000])
  })

  it('persistence: what changed is taken once; removals carry the edit time they retired', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a' })
    owed.note([a], [{ ...a, name: 'Typed' }], 7_000)
    const first = owed.takePersistence()
    expect(first.upserts).toEqual({ a: { name: { value: 'Typed', from: 'New Context diagram', at: 7_000 } } })
    expect(first.removals).toEqual([])
    expect(owed.takePersistence()).toEqual({ upserts: {}, removals: [] })
    owed.retire('a', { name: 'Typed' })
    expect(owed.takePersistence()).toEqual({ upserts: {}, removals: [{ id: 'a', key: 'name', at: 7_000 }] })
  })

  it('the persisted mirror merges tabs by edit time, and a removal never deletes a newer edit', () => {
    const stored = { a: { name: { value: 'Other tab, later', from: 'x', at: 9_000 } }, b: { skinId: { cleared: true, from: 's', at: 1_000 } } }
    const merged = mergeStoredOwedEdits(stored, { a: { name: { value: 'Mine, earlier', from: 'x', at: 8_000 } } }, [
      { id: 'a', key: 'name', at: 8_000 },
      { id: 'b', key: 'skinId', at: 1_000 },
    ])
    expect(merged).toEqual({ a: { name: { value: 'Other tab, later', from: 'x', at: 9_000 } } })
    // Junk in storage is dropped, never thrown on.
    expect(mergeStoredOwedEdits({ a: { name: { value: { nested: true }, at: 1 } }, b: 'x' }, {}, [])).toEqual({})
    expect(mergeStoredOwedEdits(null, {}, [])).toEqual({})
  })

  it('adopts a stored debt, a cleared value included, and keeps a newer one in memory', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a' })
    owed.note([a], [{ ...a, name: 'Memory, newer' }], 9_000)
    owed.adopt({
      a: { name: { value: 'Stored, older', from: 'x', at: 1_000 }, description: { cleared: true, from: 'old', at: 1_000 } },
    })
    expect(owed.fields('a')).toEqual({ name: 'Memory, newer', description: undefined })
    expect('description' in owed.fields('a')!).toBe(true)
  })

  it('nothing is retired from a document that has not materialized or lacks the value', () => {
    const owed = new OwedDiagramDocEdits()
    const a = diagram({ id: 'a' })
    owed.note([a], [{ ...a, name: 'Typed' }])
    owed.retire('a', undefined)
    owed.retire('a', { name: 'New Context diagram' })
    expect(owed.fields('a')).toEqual({ name: 'Typed' })
  })

  it('a debt taken over late ages from there, keeps the time of the edit, and survives storage', () => {
    const day = 24 * 3_600_000
    const owed = new OwedDiagramDocEdits()
    owed.owe('d1', 'name', 'mine', 'old', 1 * day, 20 * day)
    expect(owed.dropOlderThan('d1', 13 * day)).toBe(false)
    expect(owed.planLateWrite('d1', { name: 'theirs' }, (_key, at) => at === 1 * day)).toEqual({ write: [], yield: ['name'] })
    expect(mergeStoredOwedEdits({ d1: { name: { value: 'mine', from: 'old', at: 1, owedAt: 5 } } }, {}, [])).toEqual({ d1: { name: { value: 'mine', from: 'old', at: 1, owedAt: 5 } } })
    expect(owed.dropOlderThan('d1', 21 * day)).toBe(true)
  })
})
