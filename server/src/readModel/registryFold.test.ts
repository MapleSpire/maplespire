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

/** the server-owned registry (3): the pure fold planner. The effects are covered against a real
 * PostgreSQL and Automerge repo in `registryInboxFold.integration.test.ts`. */

import { describe, expect, it } from 'vitest'
import {
  DELETED_STAMP, compareFieldStamps, contributionFingerprint, mergeFieldsInto, metaFingerprint, planFoldApply,
  planFoldClaims, registryEntries, registryStamps, type FieldStamps, type FoldLedgerRow,
} from './registryFold.js'

const meta = (id: string, name = `d ${id}`) => ({ id, name, type: 'context', docUrl: `automerge:${id}` })
const entries = (...ids: string[]) => new Map(ids.map((id) => [id, meta(id)]))
const row = (diagramId: string, headDocumentId: string, deleted = false): FoldLedgerRow =>
  ({ diagramId, headDocumentId, deleted })
const none = new Map<string, string>()
const contributedAs = (...ids: string[]) => new Map(ids.map((id) => [id, contributionFingerprint(meta(id), undefined)]))

describe('planFoldClaims', () => {
  it('places new ids in the current head while it has room, and asks for a rotation for the rest', () => {
    const plan = planFoldClaims({
      entries: entries('a', 'b', 'c'), contributed: none, ledger: new Map(), listedIn: new Map(),
      currentHeadDocumentId: 'H1', currentHeadLoad: 1, ceiling: 2,
    })
    expect(plan.claims).toEqual([{ diagramId: 'a', headDocumentId: 'H1' }])
    expect(plan.unplaced).toEqual(['b', 'c'])
    expect(plan.rotationNeeded).toBe(true)
  })

  it('adopts the head that already lists an id instead of copying it into a second head', () => {
    const plan = planFoldClaims({
      entries: entries('legacy'), contributed: none, ledger: new Map(), listedIn: new Map([['legacy', 'H0']]),
      currentHeadDocumentId: 'H1', currentHeadLoad: 0, ceiling: 10,
    })
    expect(plan.claims).toEqual([{ diagramId: 'legacy', headDocumentId: 'H0' }])
  })

  it('claims nothing for an id this inbox already contributed unchanged (edge-triggered)', () => {
    const plan = planFoldClaims({
      entries: entries('a'), contributed: contributedAs('a'), ledger: new Map(), listedIn: new Map(),
      currentHeadDocumentId: 'H2', currentHeadLoad: 0, ceiling: 10,
    })
    expect(plan.claims).toEqual([])
    expect(plan.rotationNeeded).toBe(false)
  })

  it('with no current head at all, every new id is unplaced (the server makes the first head)', () => {
    const plan = planFoldClaims({
      entries: entries('a'), contributed: none, ledger: new Map(), listedIn: new Map(),
      currentHeadDocumentId: null, currentHeadLoad: 0, ceiling: 10,
    })
    expect(plan.rotationNeeded).toBe(true)
  })
})

describe('planFoldApply', () => {
  it('writes into the ledger head only what differs, records the contribution, and a second pass is a no-op', () => {
    const ledger = new Map([['a', row('a', 'H1')], ['b', row('b', 'H1')]])
    const heads = new Map([['H1', new Map([['a', meta('a')]])]])
    const first = planFoldApply({ entries: entries('a', 'b'), contributed: none, ledger, heads })
    expect(first.writes.map((w) => w.diagramId)).toEqual(['b'])
    expect(first.records.map((r) => r.diagramId)).toEqual(['a', 'b'])
    const second = planFoldApply({ entries: entries('a', 'b'), contributed: contributedAs('a', 'b'), ledger, heads: new Map() })
    expect(second).toEqual({ writes: [], deletes: [], records: [], stampUpdates: [], forgets: [], markDeleted: [], undeletes: [], unresolved: false })
  })

  it('an UNCHANGED inbox never reverts another writer of the head entry', () => {
    const ledger = new Map([['a', row('a', 'H1')]])
    const heads = new Map([['H1', new Map([['a', meta('a', 'repaired by an operator')]])]])
    const plan = planFoldApply({ entries: entries('a'), contributed: contributedAs('a'), ledger, heads })
    expect(plan.writes).toEqual([])
  })

  it('forwards an update (rename) to the head the id lives in, even a retired one', () => {
    const ledger = new Map([['a', row('a', 'H-retired')]])
    const heads = new Map([['H-retired', new Map([['a', meta('a', 'old')]])]])
    const plan = planFoldApply({
      entries: new Map([['a', meta('a', 'new')]]), contributed: contributedAs('a'), ledger, heads,
    })
    expect(plan.writes).toEqual([{
      headDocumentId: 'H-retired', diagramId: 'a', create: false, meta: meta('a', 'new'), set: { name: 'new' }, unset: [],
    }])
  })

  it('forwards the deletion of an id this inbox contributed, and keeps the ledger row as deleted', () => {
    const ledger = new Map([['gone', row('gone', 'H1')]])
    const heads = new Map([['H1', new Map([['gone', meta('gone')]])]])
    const plan = planFoldApply({ entries: new Map(), contributed: contributedAs('gone'), ledger, heads })
    expect(plan.deletes).toEqual([{ headDocumentId: 'H1', diagramId: 'gone' }])
    expect(plan.markDeleted).toEqual(['gone'])
    expect(plan.forgets).toEqual(['gone'])
  })

  it('an id that comes back (undo) after a forwarded deletion is re-written and undeleted', () => {
    const ledger = new Map([['a', row('a', 'H1', true)]])
    const heads = new Map([['H1', new Map()]])
    const plan = planFoldApply({ entries: entries('a'), contributed: none, ledger, heads })
    expect(plan.writes.map((w) => w.diagramId)).toEqual(['a'])
    expect(plan.undeletes).toEqual(['a'])
  })

  it('abstains, and says so, against a head that did not resolve', () => {
    const ledger = new Map([['a', row('a', 'H1')]])
    const plan = planFoldApply({ entries: entries('a'), contributed: none, ledger, heads: new Map() })
    expect(plan.writes).toEqual([])
    expect(plan.records).toEqual([])
    expect(plan.unresolved).toBe(true)
  })
})

describe('planFoldApply — edit recency, field by field (milestone C, I1)', () => {
  const stamped = (row: FoldLedgerRow, stamps: FieldStamps): FoldLedgerRow => ({ ...row, stamps })
  const heads = (name: string) => new Map([['H1', new Map([['x', meta('x', name)]])]])

  it('a field is written only when its (stamp, source) is newer; a copied unchanged field (0) never is', () => {
    const ledger = new Map([['x', stamped(row('x', 'H1'), { name: [3_000, 'marie'], type: [1_000, 'marie'] })]])
    const older = planFoldApply({
      entries: new Map([['x', { ...meta('x', 'Paul, earlier'), type: 'container' }]]),
      contributed: none, ledger, heads: heads('Marie, latest'),
      stamps: new Map([['x', { name: 2_000 }]]), sourceDocumentId: 'paul',
    })
    expect(older.writes, 'older name and an unstamped (copied) type both lose').toEqual([])
    const newer = planFoldApply({
      entries: new Map([['x', meta('x', 'Paul, later')]]),
      contributed: none, ledger, heads: heads('Marie, latest'),
      stamps: new Map([['x', { name: 4_000 }]]), sourceDocumentId: 'paul',
    })
    expect(newer.writes).toEqual([{
      headDocumentId: 'H1', diagramId: 'x', create: false, meta: meta('x', 'Paul, later'), set: { name: 'Paul, later' }, unset: [],
    }])
    // `docUrl` had no stamp at all (an adopted legacy entry): any stamp beats none.
    expect(newer.stampUpdates).toEqual([{
      diagramId: 'x', stamps: { name: [4_000, 'paul'], type: [1_000, 'marie'], docUrl: [0, 'paul'] },
    }])
  })

  it('an EQUAL stamp is a value already forwarded: an out-of-ledger repair of that field is not reverted', () => {
    const ledger = new Map([['x', stamped(row('x', 'H1'), { name: [1_000, 'paul'], docUrl: [1_000, 'paul'] })]])
    const repaired = new Map([['H1', new Map([['x', { id: 'x', name: 'n1', docUrl: 'automerge:repaired' }]])]])
    const plan = planFoldApply({
      entries: new Map([['x', { id: 'x', name: 'n2', docUrl: 'automerge:stale' }]]), contributed: none, ledger, heads: repaired,
      sourceDocumentId: 'paul', stamps: new Map([['x', { name: 2_000, docUrl: 1_000 }]]),
    })
    expect(plan.writes.map((write) => write.set)).toEqual([{ name: 'n2' }])
  })

  it('a client stamp is clamped to the fold\'s clock: a clock running ahead does not freeze the field', () => {
    const now = 10_000_000
    const ahead = planFoldApply({
      entries: new Map([['x', meta('x', 'Marie, clock ahead')]]), contributed: none,
      ledger: new Map([['x', stamped(row('x', 'H1'), { name: [1_000, 'paul'] })]]), heads: heads('n'),
      stamps: new Map([['x', { name: now + 86_400_000 }]]), sourceDocumentId: 'marie', now,
    })
    expect(ahead.stampUpdates[0]?.stamps.name).toEqual([now, 'marie'])
    const later = planFoldApply({
      entries: new Map([['x', meta('x', 'Paul, an hour later')]]), contributed: none,
      ledger: new Map([['x', stamped(row('x', 'H1'), ahead.stampUpdates[0]!.stamps)]]), heads: heads('Marie, clock ahead'),
      stamps: new Map([['x', { name: now + 3_600_000 }]]), sourceDocumentId: 'paul', now: now + 3_600_000,
    })
    expect(later.writes.map((write) => write.set)).toEqual([{ name: 'Paul, an hour later' }])
  })

  it('equal stamps are ordered by source, so two arrival orders give one result', () => {
    expect(compareFieldStamps([5, 'a'], [5, 'b'])).toBeLessThan(0)
    expect(compareFieldStamps([5, 'b'], [5, 'a'])).toBeGreaterThan(0)
    expect(compareFieldStamps(undefined, [0, 'a'])).toBeLessThan(0)
  })

  it('a deletion older than the newest field value is NOT forwarded; one at least as new is', () => {
    const ledger = new Map([['x', stamped(row('x', 'H1'), { name: [3_000, 'marie'] })]])
    const contributed = new Map([['x', 'whatever']])
    const early = planFoldApply({
      entries: new Map(), contributed, ledger, heads: heads('n'),
      stamps: new Map([['x', { [DELETED_STAMP]: 2_000 }]]), sourceDocumentId: 'paul',
    })
    expect(early.deletes).toEqual([])
    expect(early.markDeleted).toEqual([])
    expect(early.forgets).toEqual(['x'])
    const late = planFoldApply({
      entries: new Map(), contributed, ledger, heads: heads('n'),
      stamps: new Map([['x', { [DELETED_STAMP]: 3_500 }]]), sourceDocumentId: 'paul',
    })
    expect(late.deletes).toEqual([{ headDocumentId: 'H1', diagramId: 'x' }])
    expect(late.stampUpdates).toEqual([{ diagramId: 'x', stamps: { name: [3_000, 'marie'], [DELETED_STAMP]: [3_500, 'paul'] } }])
  })

  it('after a forwarded deletion, only an edit NEWER than it re-creates the entry (an undo)', () => {
    const ledger = new Map([['x', stamped(row('x', 'H1', true), { name: [1_000, 'a'], [DELETED_STAMP]: [5_000, 'b'] })]])
    const stale = planFoldApply({
      entries: new Map([['x', meta('x')]]), contributed: none, ledger, heads: new Map([['H1', new Map()]]),
      stamps: new Map([['x', { name: 4_000 }]]), sourceDocumentId: 'c',
    })
    expect(stale.writes).toEqual([])
    expect(stale.undeletes).toEqual([])
    const undo = planFoldApply({
      entries: new Map([['x', meta('x')]]), contributed: none, ledger, heads: new Map([['H1', new Map()]]),
      stamps: new Map([['x', { name: 6_000 }]]), sourceDocumentId: 'c',
    })
    expect(undo.writes.map((write) => [write.diagramId, write.create])).toEqual([['x', true]])
    expect(undo.undeletes).toEqual(['x'])
  })

  it('an UNSTAMPED entry (an older build\'s document) is stamped with the fold\'s clock: ordered by arrival', () => {
    const ledger = new Map([['x', stamped(row('x', 'H1'), { name: [1_000, 'stamped'] })]])
    const plan = planFoldApply({
      entries: new Map([['x', meta('x', 'legacy rename')]]), contributed: none, ledger, heads: heads('n'),
      sourceDocumentId: 'legacy', now: 9_000,
    })
    expect(plan.writes.map((write) => write.set)).toEqual([{ name: 'legacy rename' }])
  })

  it('the stamps are part of the contribution: a stamp-only change is a change', () => {
    expect(contributionFingerprint(meta('x'), { name: 1 })).not.toBe(contributionFingerprint(meta('x'), { name: 2 }))
    expect(registryStamps({ editedAt: { x: { name: 5, bad: 'no', neg: -1 } } }).get('x')).toEqual({ name: 5 })
  })

  it('mergeFieldsInto never replaces the map: absent keys of a nested map are deleted, others kept', () => {
    const target: Record<string, unknown> = { name: 'a', objectScopes: { o1: 'external', o2: 'internal' }, keep: 1 }
    const scopes = target.objectScopes
    mergeFieldsInto(target, { name: 'b', objectScopes: { o2: 'external' } }, ['keep'])
    expect(target).toEqual({ name: 'b', objectScopes: { o2: 'external' } })
    expect(target.objectScopes, 'the same nested map object').toBe(scopes)
  })
})

describe('helpers', () => {
  it('the fingerprint ignores key order', () => {
    expect(metaFingerprint({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(metaFingerprint({ b: [1, { d: 3, c: 2 }], a: 1 }))
  })
  it('registry entries are keyed by the map key and skip malformed values', () => {
    const map = registryEntries({ diagrams: { x: { id: 'other', name: 'n' }, y: null as unknown as object } })
    expect([...map.keys()]).toEqual(['x'])
    expect(map.get('x')?.id).toBe('x')
  })
})
