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
import { advanceEditBase, mergeCollection, planFieldScopedWrite, rebaseDirtyOverRemote, SupersededValues } from './dirtyFieldRebase'

type E = { id: string; name: string; description: string; position?: { x: number; y: number }; icon?: string }

const base: E = { id: 'a', name: 'Seen', description: '', position: { x: 0, y: 0 } }

describe('rebaseDirtyOverRemote (arrival)', () => {
  it('a colleague field the tab did not change is taken; the typed field is kept', () => {
    const local: E = { ...base, description: 'typed here' }
    const remote: E = { ...base, name: 'renamed by a colleague' }
    expect(rebaseDirtyOverRemote(local, base, remote)).toEqual({ ...base, name: 'renamed by a colleague', description: 'typed here' })
  })

  it('the same field changed on both sides keeps the tab value (unchanged)', () => {
    const local: E = { ...base, name: 'mine' }
    const remote: E = { ...base, name: 'theirs' }
    expect(rebaseDirtyOverRemote(local, base, remote).name).toBe('mine')
  })

  it('nothing to take: the SAME reference comes back (the caller does not touch the store)', () => {
    const local: E = { ...base, description: 'typed here' }
    const echo: E = { ...local }
    expect(rebaseDirtyOverRemote(local, base, echo)).toBe(local)
  })

  it('no base (a creation not yet written): the pending edit stays whole', () => {
    const local: E = { id: 'a', name: 'New', description: 'x' }
    expect(rebaseDirtyOverRemote(local, undefined, { ...local, name: 'other' })).toBe(local)
  })

  it('a field a colleague added is taken, one the colleague removed is removed', () => {
    const local: E = { ...base, description: 'typed here' }
    const remote = { id: 'a', name: 'Seen', description: '', icon: 'db' } as E
    const out = rebaseDirtyOverRemote(local, base, remote)
    expect(out.icon).toBe('db')
    expect('position' in out).toBe(false)
    expect(out.description).toBe('typed here')
  })
})

describe('SupersededValues: a server copy behind the documents', () => {
  const written: E = { ...base, name: 'Written' }
  const after = (...steps: E[]) => {
    const values = new SupersededValues()
    for (let i = 1; i < steps.length; i++) values.note('a', steps[i - 1], steps[i])
    return values
  }

  it('a replaced value is put back to the known one; every other field is the copy\'s', () => {
    const copy: E = { ...base, description: 'by a colleague' }
    expect(after(base, written).correct('a', copy, written)).toEqual({ ...written, description: 'by a colleague' })
  })

  it('any other value is newer: the SAME copy comes back', () => {
    const copy: E = { ...base, name: 'Theirs' }
    expect(after(base, written).correct('a', copy, written)).toBe(copy)
  })

  it('every value of a series is remembered, not the last one only', () => {
    const half: E = { ...base, name: 'Wri' }
    const values = after(base, half, written)
    expect(values.correct('a', base, written).name).toBe('Written')
    expect(values.correct('a', half, written).name).toBe('Written')
  })

  it('a value that is current again is no longer replaced', () => {
    const values = after(base, written, base)
    expect(values.correct('a', written, base).name).toBe('Seen')
    expect(values.correct('a', base, written)).toBe(base)
  })

  it('a value the documents show is current, whatever came before it: unknown, or thought unchanged', () => {
    for (const before of [undefined, base]) {
      const values = after(base, written)
      values.note('a', before, base)
      expect(values.correct('a', base, written)).toBe(base)
    }
  })

  it('a copy that caught up forgets that field, and only that one', () => {
    const both: E = { ...written, description: 'typed' }
    const values = after(base, both)
    expect(values.correct('a', { ...base, name: 'Written' }, both)).toEqual(both)
    expect(values.correct('a', base, both), 'the name was seen, the description was not').toEqual({ ...base, description: 'typed' })
  })

  it('an absent field is a value: added here then absent in the copy, removed here then present in the copy', () => {
    const withIcon: E = { ...base, icon: 'db' }
    expect(after(base, withIcon).correct('a', base, withIcon).icon).toBe('db')
    expect('icon' in after(withIcon, base).correct('a', withIcon, base)).toBe(false)
  })

  it('object values are compared by content', () => {
    const moved: E = { ...base, position: { x: 5, y: 5 } }
    expect(after(base, moved).correct('a', { ...base, position: { x: 0, y: 0 } }, moved).position).toEqual({ x: 5, y: 5 })
  })

  it('16 replaced values are kept per field; an older one is taken from the copy again', () => {
    const values = after(...Array.from({ length: 18 }, (_, i): E => ({ ...base, name: `n${i}` })))
    const last: E = { ...base, name: 'n17' }
    expect(values.correct('a', { ...base, name: 'n1' }, last).name).toBe('n17')
    expect(values.correct('a', { ...base, name: 'n0' }, last).name).toBe('n0')
  })

  it('past 16, the value of the copy still held is not the one forgotten', () => {
    const held: E = { ...base, name: 'n0' }
    const values = new SupersededValues(() => held)
    for (let i = 0; i < 40; i++) values.note('a', { ...base, name: `n${i}` }, { ...base, name: `n${i + 1}` })
    const last: E = { ...base, name: 'n40' }
    expect(values.advance('a', held, last).name).toBe('n40')
    expect(values.correct('a', { ...base, name: 'n39' }, last).name).toBe('n40')
    expect(values.correct('a', { ...base, name: 'n1' }, last).name, 'the cap still holds for the others').toBe('n1')
  })

  it('advance moves the replaced fields only, to the first known value that is not replaced, and forgets nothing', () => {
    const values = new SupersededValues()
    const later = { ...written, name: 'Later' }
    values.note('a', base, written)
    values.note('a', written, later)
    const newer = { ...base, name: 'Never seen' }
    expect(values.advance('a', newer, later), 'a value not known as replaced stays').toBe(newer)
    expect(values.advance('a', base, written, later).name).toBe('Later')
    expect(values.advance('a', base, undefined, written), 'nothing newer is known').toBe(base)
    expect(values.advance('a', base, later).name, 'asked again').toBe('Later')
    expect(values.advance('b', base, later), 'another id').toBe(base)
    values.note('c', { ...base }, { id: base.id } as E)
    expect(values.advance('c', base, { id: base.id } as E), 'a field removed').toEqual({ id: base.id })
    values.forget()
    expect(values.advance('a', base, later), 'after a lost connection').toBe(base)
  })

  it('a reference that shows a replaced value gives way to the fallback, field by field', () => {
    const values = new SupersededValues()
    const later = { ...written, name: 'Later' }
    values.note('a', base, written)
    values.note('a', written, later)
    expect(values.correct('a', base, written, later).name).toBe('Later')
    expect(values.correct('a', base, later, written).name).toBe('Later')
    expect(values.correct('a', base, written, base), 'both replaced').toBe(base)
    expect(values.correct('a', base, written), 'no fallback').toBe(base)
  })

  it('forget drops what a lost connection puts in doubt, not what keep noted until its release', () => {
    const values = new SupersededValues()
    values.note('a', base, written)
    values.keep('b', base, written)
    values.forget()
    expect(values.correct('a', base, written)).toBe(base)
    expect(values.correct('b', base, written).name).toBe('Written')
    values.release('b')
    expect(values.correct('b', base, written), 'written: no longer a replaced value').toBe(base)
    values.keep('c', base, written)
    values.clear()
    values.note('c', base, written)
    values.forget()
    expect(values.correct('c', base, written), 'clear forgets that it was kept').toBe(base)
  })

  it('no reference, another id, no earlier value, or cleared: the copy itself', () => {
    const values = after(base, written)
    expect(values.correct('a', base, undefined)).toBe(base)
    expect(values.correct('b', base, written)).toBe(base)
    values.note('c', undefined, written)
    expect(values.correct('c', base, written)).toBe(base)
    values.clear()
    expect(values.correct('a', base, written)).toBe(base)
  })
})

describe('planFieldScopedWrite (write)', () => {
  it('condition 2: the base is STALE (a colleague wrote after the last value the tab knew) — an unchanged field is not written', () => {
    const snapshot: E = { ...base, description: 'typed here' }
    const inDocument: E = { ...base, name: 'renamed after the last arrival' }
    const out = planFieldScopedWrite(snapshot, base, inDocument)
    expect(out.name).toBe('renamed after the last arrival')
    expect(out.description).toBe('typed here')
  })

  it('a field the tab changed goes over the document', () => {
    const snapshot: E = { ...base, name: 'mine' }
    expect(planFieldScopedWrite(snapshot, base, { ...base, name: 'theirs' }).name).toBe('mine')
  })

  it('a field the tab removed is removed, one only the document holds is kept', () => {
    const snapshot = { id: 'a', name: 'Seen', description: '' } as E
    const inDocument = { ...base, icon: 'db' } as E
    const out = planFieldScopedWrite(snapshot, base, inDocument)
    expect('position' in out).toBe(false)
    expect(out.icon).toBe('db')
  })

  it('condition 1: the entry is ABSENT from the document (a creation, or deleted by a colleague) — written whole, never partial', () => {
    const snapshot: E = { ...base, description: 'typed here' }
    expect(planFieldScopedWrite(snapshot, base, undefined)).toBe(snapshot)
  })

  it('no base: written whole', () => {
    const snapshot: E = { ...base, description: 'typed here' }
    expect(planFieldScopedWrite(snapshot, undefined, { ...base, name: 'x' })).toBe(snapshot)
  })
})

describe('advanceEditBase', () => {
  it('takes the remote for untouched fields, keeps the old base for changed ones', () => {
    const local: E = { ...base, description: 'typed here' }
    const remote: E = { ...base, name: 'renamed', description: 'theirs' }
    expect(advanceEditBase(local, base, remote)).toEqual({ ...base, name: 'renamed', description: '' })
  })

  it('an edit holding what the remote holds still reads as changed against the advanced base', () => {
    const written: E = { ...base, name: 'Bill' }
    const undone: E = { ...written, name: 'Seen' }
    const lagging: E = { ...base }
    const next = advanceEditBase(undone, written, lagging)
    expect(next.name).toBe('Bill')
    expect(planFieldScopedWrite(undone, next, written).name, 'the undo is written').toBe('Seen')
  })

  it('a field the edit removed stays absent from the advanced base\'s side, one the base lacked stays absent', () => {
    const b: E = { ...base, icon: 'db' }
    const local: E = { id: 'a', name: 'Seen', description: '', position: { x: 0, y: 0 }, icon: undefined } as E
    delete (local as Partial<E>).icon
    const added: E = { ...base, description: 'x' }
    expect(advanceEditBase(local, b, { ...base, icon: 'cloud' }).icon).toBe('db')
    expect('icon' in advanceEditBase({ ...base, icon: 'new' }, base, { ...added, icon: 'r' })).toBe(false)
  })
})

describe('mergeCollection', () => {
  it.each([
    ['both add', ['a', 'mine'], ['a'], ['a', 'hers'], ['a', 'hers', 'mine']],
    ['both add the same', ['a', 'x'], ['a'], ['a', 'x'], ['a', 'x']],
    ['each removes one', ['b', 'c'], ['a', 'b', 'c'], ['a', 'b'], ['b']],
    ['reordered here, added there', ['b', 'a'], ['a', 'b'], ['a', 'b', 'c'], ['b', 'a', 'c']],
    ['objects', [{ id: 1 }, { id: 2 }], [{ id: 1 }], [{ id: 1 }, { id: 3 }], [{ id: 1 }, { id: 3 }, { id: 2 }]],
    ['records', { a: 1, mine: 1 }, { a: 1, gone: 1 }, { a: 2, gone: 1, hers: 1 }, { a: 2, hers: 1, mine: 1 }],
    ['not collections', 'mine', 'was', 'hers', 'mine'],
    ['the first of each', ['mine'], undefined, ['hers'], ['hers', 'mine']],
    ['the first of each, records', { mine: 1 }, undefined, { hers: 1 }, { hers: 1, mine: 1 }],
    ['cleared here, added there', undefined, ['a'], ['a', 'hers'], ['hers']],
    ['cleared here', undefined, { a: 1 }, { a: 1 }, undefined],
    ['a text without base', 'mine', undefined, 'hers', 'mine'],
  ])('%s', (_, local, base, remote, expected) => {
    expect(mergeCollection(local, base, remote)).toEqual(expected)
  })
})
