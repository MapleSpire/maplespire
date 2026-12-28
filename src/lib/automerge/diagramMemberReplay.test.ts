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
import { copyReference, firstChangeOf, holdsGesture, membersOf, needsSourceDocument } from './diagramMemberHistory'
import { DiagramMemberIntents, type DiagramMemberIntent, type MemberGesture } from './diagramMemberIntents'
import { planMemberReplay, type MemberReplayInput } from './diagramMemberReplay'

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

  it('gives a member put on the place its user chose, not over a colleague\'s when it only went back where it was', () => {
    const at = (x: number) => ({ position: { x, y: 0 }, size: { width: 10, height: 10 } })
    const places = (more: Partial<DiagramMemberIntent>, now = ['a']) => planMemberReplay({
      records: [gesture('a', true, { carried: undefined, ...more })], now: membersOf(from(drawn(now))),
      holds: () => false, copy: () => ({ had: () => false, listedSince: () => false }), entity: () => 'present', ends: () => undefined, incident: () => new Set(),
    }).places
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
