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

import { change, clone, from, getHeads, merge, type Doc } from '@automerge/automerge'
import { describe, expect, it } from 'vitest'
import { copyReference, firstChangeOf, holdsGesture, membersOf, needsSourceDocument, placeStamp, placesGiven, readPlaceStamp } from './diagramMemberHistory'
import { DiagramMemberIntents, type DiagramMemberIntent, type MemberGesture } from './diagramMemberIntents'
import { placedSince, planMemberReplay, type MemberReplayInput } from './diagramMemberReplay'

interface Drawn extends Record<string, unknown> { objectIds: string[]; connectionIds: string[]; groupIds: string[] }

const drawn = (objectIds: string[] = ['a', 'b'], connectionIds: string[] = ['a-b'], groupIds: string[] = []): Drawn =>
  ({ objectIds, connectionIds, groupIds })

const take = (list: string[], id: string) => { list.splice(list.map(String).indexOf(id), 1) }

let journal: DiagramMemberIntents
/** One carried (default) or local record. */
function gesture(id: string, present: boolean, more: Partial<DiagramMemberIntent> = {}): DiagramMemberIntent {
  journal = new DiagramMemberIntents('tab')
  const base: MemberGesture = { diagramId: 'D', diagramName: 'Shared', list: 'objectIds', id, entityName: id, present, sourceFirstChange: 'of-another-document' }
  return { ...journal.record('ws', base), carried: true, ...more }
}

/** Plans against a copy by value of `at`, brought to `doc` by colleagues. */
function plan(records: DiagramMemberIntent[], doc: Doc<Drawn>, more: Partial<MemberReplayInput> = {}) {
  const result = planMemberReplay({
    records,
    now: membersOf(doc),
    today: Date.now(),
    placeGiven: () => undefined,
    holds: (record) => holdsGesture(doc, record),
    copy: (record) => copyReference(doc, record, null),
    entity: () => 'present',
    ends: () => undefined,
    incident: () => new Set(),
    ...more,
  })
  const names = (list: DiagramMemberIntent[]) => list.map((record) => record.id)
  return {
    write: Object.fromEntries(Object.entries(result.write).flatMap(([, map]) => [...map].map(([id, { present }]) => [id, present]))),
    expressed: names(result.expressed),
    settled: names(result.settled),
    waiting: names(result.waiting),
    rows: result.rows.map(({ record, reason, connectionIds, covered }) => ({ id: record.id, reason, connectionIds, covered: names(covered) })),
  }
}

const nothing = { write: {}, expressed: [], settled: [], waiting: [], rows: [] }
const rowOf = (id: string, reason: string, covered = [id], connectionIds: string[] = []) => ({ id, reason, connectionIds, covered })

describe('replay: a gesture made in this version', () => {
  it('is applied as it is, with no rule of conflict', () => {
    const doc = change(from(drawn(['a', 'b', 'c'])), (d) => { take(d.objectIds, 'c') })
    expect(plan([gesture('c', true, { carried: undefined })], doc)).toEqual({ ...nothing, write: { c: true }, expressed: ['c'] })
    expect(plan([gesture('a', false, { carried: undefined })], doc)).toEqual({ ...nothing, write: { a: false }, expressed: ['a'] })
  })

  it.each([
    ['put on, and never seen on the diagram: hers, moved since she put it on, stays', undefined, true],
    ['taken off, put on again, from a place nobody drew: the hour, and mine is later', { ownPlace: true as const }, false],
  ])('%s', (_what, left, stays) => {
    const at = (x: number) => ({ position: { x, y: 0 }, size: { width: 10, height: 10 } })
    const now = Date.now()
    const { places, passed } = planMemberReplay({
      records: [gesture('a', true, { carried: undefined, layout: at(6), placedAt: { layout: now }, ...(left ? { leftAt: { layout: at(1), ...left } } : {}) })],
      now: membersOf(from(drawn())), today: now, placeGiven: () => ({ place: at(9), before: () => at(3), at: now - 60_000 }),
      holds: () => false, copy: () => ({ had: () => false, listedSince: () => false }), entity: () => 'present', ends: () => undefined, incident: () => new Set(),
    })
    expect([places, passed].map((list) => list.map(({ place }) => place))).toEqual(stays ? [[], [at(6)]] : [[at(6)], []])
  })

  it('gives a member put on the place its user chose, not over a colleague\'s when it only went back where it was', () => {
    const at = (x: number) => ({ position: { x, y: 0 }, size: { width: 10, height: 10 } })
    const places = (more: Partial<DiagramMemberIntent>, now = ['a']) => planMemberReplay({
      records: [gesture('a', true, { carried: undefined, ...more })], now: membersOf(from(drawn(now))),
      today: Date.now(), placeGiven: () => undefined, holds: () => false, copy: () => ({ had: () => false, listedSince: () => false }), entity: () => 'present', ends: () => undefined, incident: () => new Set(),
    }).places.map(({ id, layer, place }) => ({ id, layer, place }))
    const two = { id: 'a', layer: 'layouts', place: at(2) }
    const three = { id: 'a', layer: 'layouts3d', place: at(3) }
    const leftAt = { layout: at(2), layout3d: at(3) }
    expect(places({ layout: at(2), layout3d: at(3) }, [])).toEqual([two, three])
    expect(places({ layout: at(2), layout3d: at(3) })).toEqual([])
    expect(places({ layout: at(2), layout3d: at(3), leftAt })).toEqual([])
    expect(places({ layout: at(2), layout3d: at(3), leftAt: { ...leftAt, layout: at(1) } })).toEqual([two])
    expect(places({ layout: at(2), layout3d: at(3), leftAt: { ...leftAt, layout3d: at(1) } })).toEqual([three])
    expect(places({ layout: at(2), leftAt: { layout: at(1) }, present: false })).toEqual([])
    expect(places({ layout: at(2), layout3d: at(2), leftAt: { layout: at(2) } }), 'a copy of the 2D place').toEqual([])
    expect(places({ layout: at(2), layout3d: at(2), leftAt: { layout: at(1) } }), 'moved in 2D, then copied').toEqual([two])
    expect(places({ layout: at(2), layout3d: at(3), leftAt: { layout: at(2) } }), 'moved in 3D').toEqual([three])
    expect(places({ layout: at(2), leftAt: {} }), 'nobody knows where it was').toEqual([])
    expect(places({ layout: at(2), carried: true }, [])).toEqual([])
  })

  describe('the latest place wins', () => {
    const at = (x: number) => ({ position: { x, y: 0 }, size: { width: 10, height: 10 } })
    const T = 1_700_000_000_000
    type Place = ReturnType<typeof at>
    const plainOf = (value: unknown) => JSON.parse(JSON.stringify(value))
    type Placed = ReturnType<typeof drawn> & { name?: string; layouts: Record<string, Place>; layouts3d: Record<string, Place> }
    const start = (layouts: Record<string, Place>) => from<Placed & Record<string, unknown>>({ ...drawn(['a']), layouts, layouts3d: { a: at(3) } })
    const given = (x: number, before: Place | null | undefined, at_?: number, own?: boolean) => ({ place: at(x), at: at_, before: () => before, own })
    it.each([
      ['no place there', undefined, [at(1)], T, false],
      // 1. Theirs was known.
      ['still where I saw it, given in the future', given(1, at(0), T + 9e9), [at(1)], T, false],
      ['one of several places I knew', given(1, at(0), T + 9e9), [at(7), at(1)], T, false],
      // 2. I started from an older version: no clock.
      ['they started from a place I never saw, mine later', given(5, at(3), T - 1), [at(1)], T, true],
      ['nothing says where they started from, mine later', given(5, undefined, T - 1), [at(1)], T, true],
      // Nothing says where I started from: nobody else gave it here, or the hour.
      ['nothing says what I saw, the document starts with it, whatever the hour', given(5, undefined, T + 9e9), [], T, false],
      ['nothing says what I saw, theirs earlier', given(5, at(3), T - 1), [], T, false],
      ['nothing says what I saw, they saw none, theirs earlier', given(5, null, T - 1), [], T, false],
      ['nothing says what I saw, at the same instant', given(5, at(3), T), [], T, true],
      ['nothing says what I saw, theirs later', given(5, at(3), T + 1), [], T, true],
      ['nothing says what I saw, no date', given(5, at(3)), [], T, true],
      ['nothing says what I saw, mine in the future', given(5, at(3), T - 1), [], T + 1_001, true],
      ['I saw one, they saw none, mine later', given(5, null, T - 1), [at(1)], T, true],
      ['they saw one, I saw none, mine later', given(5, at(1), T - 1), null, T, true],
      // 3. The same start: the hour.
      ['the same start, theirs earlier', given(5, at(1), T - 1), [at(1)], T, false],
      ['the same start, at the same instant', given(5, at(1), T), [at(1)], T, true],
      ['the same start, theirs later', given(5, at(1), T + 1), [at(1)], T, true],
      ['the same start, no date', given(5, at(1)), [at(1)], T, true],
      ['the same start, theirs earlier, mine in the future', given(5, at(1), T - 1), [at(1)], T + 1_001, true],
      ['neither of us saw one, theirs earlier', given(5, null, T - 1), null, T, false],
      ['neither of us saw one, theirs later', given(5, null, T + 1), null, T, true],
      ['I put it on, the document starts with its place', given(5, undefined, T + 9e9), null, T, false],
      // Another tab of this browser: its clock is mine.
      ['my other tab, earlier, from a place I never saw', given(5, at(3), T - 1, true), [at(1)], T, false],
      ['my other tab, in the same second', given(5, at(3), T + 999, true), [at(1)], T, false],
      ['my other tab, later', given(5, at(1), T + 1_000, true), [at(1)], T, true],
      ['my other tab, no date', given(5, at(1), undefined, true), [at(1)], T, true],
    ] as const)('%s', (_what, theirs, knew, mine, stays) => {
      expect(placedSince(theirs, knew, mine, T + 1_000)).toBe(stays)
    })

    const placed = (time: number, fn: (d: Placed) => void, on = start({ a: at(1), b: at(2) })) =>
      change(clone(on), { time: time / 1000 }, fn)

    it('a place is dated by the last change that made or moved it, to the end of its second', () => {
      const doc = placed(T, (d) => { d.layouts.a = at(4) })
      expect(placesGiven(doc)('layouts', 'a')).toMatchObject({ place: at(4), at: T + 999 })
      expect(placesGiven(placed(T + 5_000, (d) => { d.layouts.a.position.x = 6 }, doc))('layouts', 'a')?.at).toBe(T + 5_999)
      expect(placesGiven(placed(T + 5_000, (d) => { d.layouts.b = at(6); d.name = 'x' }, doc))('layouts', 'a')?.at).toBe(T + 999)
      expect(placesGiven(placed(T + 5_000, (d) => { d.layouts3d.a = at(6) }, doc))('layouts', 'a')?.at, 'the other layer').toBe(T + 999)
      expect(placesGiven(doc)('layouts', 'nobody')).toBeUndefined()
    })

    it('says where whoever gave the place started from', () => {
      const before = (doc: Doc<Placed & Record<string, unknown>>, id = 'a', layer: 'layouts' | 'layouts3d' = 'layouts') => placesGiven(doc)(layer, id)?.before()
      const first = start({ a: at(1), b: at(2) })
      expect(before(first), 'the document starts with it').toBeUndefined()
      const once = placed(T, (d) => { d.layouts.a = at(4) }, first)
      expect(before(once), 'put in one piece').toEqual(at(1))
      expect(before(once, 'b'), 'another shape').toBeUndefined()
      expect(before(placed(T, (d) => { d.layouts.a.position.x = 4 }, first)), 'one coordinate').toEqual(at(1))
      expect(before(placed(T, (d) => { d.layouts.a.size.width = 4 }, first)), 'its size').toEqual(at(1))
      expect(before(placed(T, (d) => { d.layouts.c = at(4) }, first), 'c'), 'it had none').toBeNull()
      // A clock two hours behind gives no other order than the document's.
      const twice = placed(T - 7_200_000, (d) => { d.layouts.a.position.x = 9 }, once)
      expect(before(twice)).toEqual(at(4))
      expect(placesGiven(twice)('layouts', 'a')?.at, 'the hour of the last one').toBe(T - 7_200_000 + 999)
      expect(before(placed(T, (d) => { d.name = 'x' }, once)), 'a change of something else').toEqual(at(1))
      const again = placed(T + 60_000, (d) => { d.layouts.a = at(4) }, once)
      expect(before(again), 'the same place written again gives nothing').toEqual(at(1))
      expect(placesGiven(again)('layouts', 'a')?.at, 'nor a later hour').toBe(T + 999)
      const back = placed(T + 60_000, (d) => { d.layouts.a = at(1) }, once)
      expect(before(back), 'put back where it was').toEqual(at(4))
      const off = placed(T, (d) => { delete (d.layouts as Record<string, Place>).a }, once)
      expect(before(placed(T, (d) => { d.layouts.a = at(4) }, off)), 'taken off, then on again').toBeNull()
      // Two at once: the one the document kept, from what its writer had.
      const left = change(clone(once), { time: T / 1000 }, (d) => { d.layouts.a = at(5) })
      let right = change(clone(first), { time: T / 1000 }, (d) => { d.layouts.b = at(6) })
      for (let turn = 0; turn < 9; turn += 1) right = change(right, { time: T / 1000 }, (d) => { d.layouts.b = at(turn) })
      right = change(right, { time: T / 1000 }, (d) => { d.layouts.a = at(7) })
      const both = merge(clone(left), right)
      expect(plainOf(both.layouts.a), 'void-run guard: hers is kept').toEqual(at(7))
      expect(before(both)).toEqual(at(1))
    })

    it('two at the same step of the history: the one the document kept, whichever was read first', () => {
      const first = start({ a: at(1) })
      const move = (actor: string, x: number) => change(clone(first, { actor }), { time: T / 1000 }, (d) => { d.layouts.a.position.x = x })
      const [one, two] = [move('aa'.repeat(16), 5), move('bb'.repeat(16), 7)]
      for (const both of [merge(clone(one), two), merge(clone(two), one)]) {
        const kept = plainOf(both.layouts.a)
        expect(placesGiven(both)('layouts', 'a')).toMatchObject({ place: kept, by: (kept.position.x === 5 ? 'aa' : 'bb').repeat(16) })
      }
    })

    it('many places are stamped without copying the stamp for each', () => {
      const many = Array.from({ length: 5_000 }, (_, i) => ({ id: `s${i}`, layer: 'layouts' as const, at: T }))
      const start = performance.now()
      placeStamp(many)
      expect(performance.now() - start).toBeLessThan(200)
    })

    it('many places are dated in one reading of the history', () => {
      const ids = Array.from({ length: 1_000 }, (_, index) => `s-${index}`)
      const all = (x: number) => Object.fromEntries(ids.map((id) => [id, at(x)]))
      let doc = start(all(1))
      for (let turn = 0; turn < 3; turn += 1) doc = placed(T + turn * 1_000, (d) => { Object.assign(d.layouts, all(turn + 2)) }, doc)
      const given = placesGiven(doc)
      given('layouts', ids[0])
      const began = performance.now()
      expect(ids.every((id) => given('layouts', id)?.at === T + 2_999)).toBe(true)
      // Read again for each shape, the same history took over a second.
      expect(performance.now() - began).toBeLessThan(400)
    })

    it('a thousand shapes each moved by a change of its own are read at once', () => {
      const ids = Array.from({ length: 1_000 }, (_, index) => `s-${index}`)
      let doc = start(Object.fromEntries(ids.map((id) => [id, at(1)])))
      for (const id of ids) doc = change(doc, { time: T / 1000 }, (d) => { d.layouts[id] = at(2) })
      const began = performance.now()
      const given = placesGiven(doc)
      const before = ids.map((id) => given('layouts', id)?.before())
      // Reading the document again at each of them took 6 seconds.
      expect(performance.now() - began).toBeLessThan(1_000)
      expect(before).toEqual(ids.map(() => at(1)))
    })

    it('a place written late says when it was given, and only its own', () => {
      const message = placeStamp([{ id: 'a', layer: 'layouts', at: T - 60_000 }])
      const doc = change(start({}), { time: T / 1000, message }, (d) => { d.layouts.a = at(4); d.layouts.b = at(5) })
      expect(placesGiven(doc)('layouts', 'a')?.at).toBe(T - 60_000)
      expect(placesGiven(doc)('layouts', 'b')?.at).toBe(T + 999)
      const ahead = placeStamp([{ id: 'a', layer: 'layouts', at: T + 9e9 }])
      const early = change(start({}), { time: T / 1000, message: ahead }, (d) => { d.layouts.a = at(4) })
      expect(placesGiven(early)('layouts', 'a')?.at, 'never later than its write').toBe(T + 999)
      for (const other of [null, undefined, 'restored', message.slice(0, -3), '{"reapplyBatch":"x"}']) expect(readPlaceStamp(other)).toBeUndefined()
    })
  })

  it.each([['added', true], ['taken off', false]] as const)('%s and written: the opposite gesture of a colleague since stands', (_name, present) => {
    const mine = change(from(drawn()), (d) => { if (present) d.objectIds.push('c'); else take(d.objectIds, 'a') })
    const id = present ? 'c' : 'a'
    const theirs = change(clone(mine), (d) => { if (present) take(d.objectIds, 'c'); else d.objectIds.push('a') })
    for (const carried of [undefined, true as const]) {
      const record = gesture(id, present, { carried, expressedIn: { doc: getHeads(mine) } })
      expect(plan([record], theirs)).toEqual({ ...nothing, expressed: [id] })
    }
  })
})

describe('replay: a gesture carried to a copy by value', () => {
  it('adds what the copy did not have', () => {
    expect(plan([gesture('c', true)], from(drawn()))).toEqual({ ...nothing, write: { c: true }, expressed: ['c'] })
  })

  it('asks for nothing when the diagram already says so, whatever the copy', () => {
    const unread = { copy: () => { throw new Error('not asked') } }
    expect(plan([gesture('a', true), gesture('c', false)], from(drawn()), unread)).toEqual({ ...nothing, expressed: ['a', 'c'] })
  })

  it('leaves one of a member listed twice', () => {
    expect(plan([gesture('a', true)], from(drawn(['a', 'b', 'a'])))).toEqual({ ...nothing, write: { a: true }, expressed: ['a'] })
  })

  it('does not put back what a colleague took off: at the copy, or listed since', () => {
    const had = change(from(drawn(['a', 'b', 'c'])), (d) => { take(d.objectIds, 'c') })
    const since = change(change(from(drawn()), (d) => { d.objectIds.push('c') }), (d) => { take(d.objectIds, 'c') })
    for (const doc of [had, since]) expect(plan([gesture('c', true)], doc)).toEqual({ ...nothing, rows: [rowOf('c', 'taken-off')] })
  })

  it('names what was on the diagram before the gestures and is not any more', () => {
    expect(plan([gesture('c', true, { base: true })], from(drawn()))).toEqual({ ...nothing, rows: [rowOf('c', 'taken-off')] })
  })

  it('takes off what the copy had', () => {
    expect(plan([gesture('a', false)], from(drawn()))).toEqual({ ...nothing, write: { a: false }, expressed: ['a'] })
  })

  it('leaves what someone else put there, with a word only if it was seen', () => {
    const doc = change(from(drawn()), (d) => { d.objectIds.push('c') })
    expect(plan([gesture('c', false, { base: false })], doc)).toEqual({ ...nothing, settled: ['c'] })
    expect(plan([gesture('c', false, { base: true })], doc)).toEqual({ ...nothing, rows: [rowOf('c', 'put-back')] })
  })

  it('an unreadable copy is a row, never a guess', () => {
    const copy = () => null
    expect(plan([gesture('c', true), gesture('a', false)], from(drawn()), { copy }).rows)
      .toEqual([rowOf('c', 'unknown-copy'), rowOf('a', 'unknown-copy')])
  })

  it('an entity still on its way waits; one deleted is a row', () => {
    expect(plan([gesture('c', true)], from(drawn()), { entity: () => 'unknown' })).toEqual({ ...nothing, waiting: ['c'] })
    expect(plan([gesture('c', true)], from(drawn()), { entity: () => 'deleted' })).toEqual({ ...nothing, rows: [rowOf('c', 'entity-deleted')] })
  })

  it('two opposite tabs: kept, and the removal is offered', () => {
    expect(plan([gesture('a', true, { contested: true })], from(drawn()))).toEqual({ ...nothing, expressed: ['a'], rows: [rowOf('a', 'contested', [])] })
  })
})

describe('replay: connections', () => {
  const link = (id: string, present: boolean, more: Partial<DiagramMemberIntent> = {}) => gesture(id, present, { list: 'connectionIds', ...more })

  it('is added with an end added in the same pass, a group included', () => {
    const records = [link('a-g', true, { fromId: 'a', toId: 'g' }), gesture('g', true, { list: 'groupIds' })]
    expect(plan(records, from(drawn()))).toEqual({ ...nothing, write: { g: true, 'a-g': true }, expressed: ['g', 'a-g'] })
  })

  it('is not added without its end; waits when the end waits, or is unknown', () => {
    const wanted = link('a-c', true, { fromId: 'a', toId: 'c' })
    expect(plan([wanted], from(drawn()))).toEqual({ ...nothing, rows: [rowOf('a-c', 'end-off')] })
    expect(plan([wanted, gesture('c', true)], from(drawn()), { entity: () => 'unknown' })).toEqual({ ...nothing, waiting: ['c', 'a-c'] })
    expect(plan([link('a-c', true)], from(drawn()))).toEqual({ ...nothing, waiting: ['a-c'] })
  })

  it('made in this version too, never without its ends', () => {
    const mine = { carried: undefined }
    const wanted = link('a-c', true, { fromId: 'a', toId: 'c', ...mine })
    expect(plan([wanted], from(drawn())), 'its end left since').toEqual({ ...nothing, rows: [rowOf('a-c', 'end-off')] })
    expect(plan([wanted, gesture('c', true, mine)], from(drawn()))).toEqual({ ...nothing, write: { c: true, 'a-c': true }, expressed: ['c', 'a-c'] })
    expect(plan([wanted, gesture('c', true)], from(drawn()), { entity: () => 'unknown' }), 'its end carried, and waiting')
      .toEqual({ ...nothing, waiting: ['c', 'a-c'] })
    expect(plan([wanted, gesture('c', true)], from(drawn()), { entity: () => 'deleted' }), 'its end refused')
      .toEqual({ ...nothing, rows: [rowOf('c', 'entity-deleted'), rowOf('a-c', 'end-off')] })
    expect(plan([wanted], from(drawn()), { holds: () => true }), 'written already').toEqual({ ...nothing, expressed: ['a-c'] })
  })

  it('the ends the model has now win over those of the gesture', () => {
    const wanted = link('a-c', true, { fromId: 'a', toId: 'c' })
    expect(plan([wanted], from(drawn()), { ends: () => ({ fromId: 'a', toId: 'b' }) }).expressed).toEqual(['a-c'])
  })

  describe('choice A: someone connected on this diagram what this user took off', () => {
    const off = (id: string, removedWith: string[] = []) => gesture(id, false, { base: true, removedWith })
    const offLink = (id: string) => link(id, false, { base: true })
    const doc = from(drawn(['a', 'b', 'c'], ['a-b', 'a-c', 'paul']))
    const incident = (ids: Record<string, string[]>) => (id: string) => new Set(ids[id] ?? [])

    it('it stays with the connections that left with it: one row, naming the connection', () => {
      expect(plan([off('a', ['a-b']), offLink('a-b')], doc, { incident: incident({ a: ['a-b', 'paul', 'elsewhere'] }) }))
        .toEqual({ ...nothing, rows: [rowOf('a', 'connected', ['a', 'a-b'], ['paul', ])] })
    })

    it('a connection elsewhere in the model holds nothing', () => {
      expect(plan([off('a', ['a-b']), offLink('a-b')], doc, { incident: incident({ a: ['a-b', 'elsewhere'] }) }))
        .toEqual({ ...nothing, write: { a: false, 'a-b': false }, expressed: ['a', 'a-b'] })
    })

    it('a connection taken off ALONE stays off, though its end stays', () => {
      expect(plan([off('a', ['a-b']), offLink('a-b'), offLink('a-c')], doc, { incident: incident({ a: ['a-b', 'a-c', 'paul'] }) }))
        .toEqual({ ...nothing, write: { 'a-c': false }, expressed: ['a-c'], rows: [rowOf('a', 'connected', ['a', 'a-b'], ['paul'])] })
    })

    it('a connection between one that stays and one that goes, goes', () => {
      expect(plan([off('a', ['a-b']), off('b', ['a-b']), offLink('a-b')], doc, { incident: incident({ a: ['a-b', 'paul'], b: ['a-b'] }) }))
        .toEqual({ ...nothing, write: { b: false, 'a-b': false }, expressed: ['b', 'a-b'], rows: [rowOf('a', 'connected', ['a'], ['paul'])] })
    })

    it('no answer from the server: it waits, with what left with it', () => {
      expect(plan([off('a', ['a-b']), offLink('a-b')], doc, { incident: () => null })).toEqual({ ...nothing, waiting: ['a', 'a-b'] })
    })

    it('this user’s own deletion of a connection is nobody’s choice; not written yet, it is waited for', () => {
      const incident = () => new Set(['c-b'])
      const doc = () => from(drawn(['a', 'b', 'c'], ['a-b', 'c-b']))
      expect(plan([gesture('b', false)], doc(), { incident, deletion: (id) => (id === 'c-b' ? 'done' : null) }))
        .toEqual({ ...nothing, write: { b: false }, expressed: ['b'] })
      expect(plan([gesture('b', false)], doc(), { incident, deletion: (id) => (id === 'c-b' ? 'due' : null) }))
        .toEqual({ ...nothing, waiting: ['b'] })
    })

    it('what left with the object is this user’s, even when its own record is gone', () => {
      expect(plan([gesture('b', false, { removedWith: ['a-b'] })], from(drawn()), { incident: () => new Set(['a-b']) }))
        .toEqual({ ...nothing, write: { b: false }, expressed: ['b'] })
    })

    it('holds for a group too', () => {
      const grouped = from(drawn(['a'], ['paul'], ['g']))
      expect(plan([gesture('g', false, { list: 'groupIds', base: true })], grouped, { incident: incident({ g: ['paul'] }) }).rows)
        .toEqual([rowOf('g', 'connected', ['g'], ['paul'])])
    })
  })
})

describe('history: a copy with the whole history', () => {
  /** c was on the diagram long ago; the copy was cut after that. */
  const source = change(change(from(drawn()), (d) => { d.objectIds.push('c') }), (d) => { take(d.objectIds, 'c') })
  const record = { sourceFirstChange: firstChangeOf(source) }
  const mine = change(clone(source), (d) => { d.objectIds.push('m') })

  it('is told from a copy by value, and needs its source', () => {
    expect(needsSourceDocument(clone(source), record)).toBe(true)
    expect(needsSourceDocument(from(drawn()), record)).toBe(false)
    expect(copyReference(clone(source), record, null)).toBeNull()
  })

  it('is assumed when the first change of the source is unknown', () => {
    expect(needsSourceDocument(from(drawn()), { sourceFirstChange: undefined })).toBe(true)
  })

  it('a source of another history says nothing of the cut: the document is a copy by value', () => {
    const copy = change(from(drawn()), (d) => { d.objectIds.push('c') })
    const reference = copyReference(copy, { sourceFirstChange: undefined }, from(drawn(['z'])))!
    expect([reference.had('objectIds', 'a'), reference.had('objectIds', 'c'), reference.listedSince('objectIds', 'c')]).toEqual([true, false, true])
  })

  it('what was listed before the cut is not "since"', () => {
    const reference = copyReference(clone(source), record, mine)!
    expect([reference.had('objectIds', 'a'), reference.had('objectIds', 'c'), reference.listedSince('objectIds', 'c')]).toEqual([true, false, false])
  })

  it('what a colleague put on and took off after the cut is', () => {
    const theirs = change(change(clone(source), (d) => { d.objectIds.push('c') }), (d) => { take(d.objectIds, 'c') })
    expect(copyReference(theirs, record, mine)!.listedSince('objectIds', 'c')).toBe(true)
  })

  it('reads a cut made of two concurrent branches', () => {
    const cut = merge(change(clone(source), (d) => { d.objectIds.push('x') }), change(clone(source), (d) => { d.objectIds.push('y') }))
    const reference = copyReference(change(clone(cut), (d) => { take(d.objectIds, 'x') }), record, clone(cut))!
    expect([reference.had('objectIds', 'x'), reference.had('objectIds', 'y')]).toEqual([true, true])
  })
})
