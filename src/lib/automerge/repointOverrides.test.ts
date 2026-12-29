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

/**
 * the record of what a
 * carried replay kept out of the new version, and the hold's carry.
 */

import { describe, expect, it } from 'vitest'
import type { C4Object } from '../../types'
import { createMemoryKvStore } from '../modelQuery/kvStore'
import { PendingEntityIntents, planEntityIntentReplay, type CarriedOverrideFinding } from './entityIntents'
import { rowStatuses } from './epochOverrides'
import {
  REPOINT_DECIDED_MAX, decideRepointOverrides, loadRepointOverrides, recordRepointOverrides, revertRepointOverrides, rowsFromFindings, valueFingerprint, PAGE_SESSION,
} from './repointOverrides'

const WS = 'L/current'
const V1 = 'L/V1'
const V2 = 'L/V2'
const object = (name: string, description = 'd') => ({ id: 'o', type: 'system', name, description }) as unknown as C4Object

const finding = (revision: number, fields: CarriedOverrideFinding['fields'], extra: Partial<CarriedOverrideFinding> = {}): CarriedOverrideFinding =>
  ({ kind: 'object', id: 'o', revision, fields, ...extra })

describe('rows from a replay\'s findings', () => {
  it('one row per field, in the review\'s shape, at the version written into', () => {
    const rows = rowsFromFindings([finding(4, [
      { field: 'name', mine: 'typed', theirs: 'a colleague’s' },
      { field: 'description', mine: undefined, theirs: 'kept' },
    ])], V2, new Date('2026-12-18T10:00:00Z'))
    expect(rows).toEqual([
      expect.objectContaining({
        id: `repoint|L/V2|object:o|name|r4|${valueFingerprint('typed')}|${PAGE_SESSION}`, source: 'repoint', path: ['objects', 'o', 'name'], reason: 'leaf',
        lateValue: 'typed', currentValueAtForward: 'a colleague’s', entityKind: 'object', entityId: 'o', targetDoc: V2,
        state: 'pending', createdAt: '2026-12-18T10:00:00.000Z', intentKey: 'object:o', revision: 4,
      }),
      // A field the user removed: null, JSON has no undefined.
      expect.objectContaining({ path: ['objects', 'o', 'description'], lateValue: null, currentValueAtForward: 'kept' }),
    ])
  })

  it('an edit of an entity deleted there is one whole-entity row', () => {
    const [row] = rowsFromFindings([finding(2, [], { deleted: { id: 'o', name: 'typed' } })], V2)
    expect(row).toMatchObject({ path: ['objects', 'o'], reason: 'entity-deleted', lateValue: { id: 'o', name: 'typed' }, currentValueAtForward: null })
  })

  it.each([
    ['connection', 'connections'], ['group', 'groups'], ['comment', 'comments'], ['flow', 'flows'], ['diagram', 'diagrams'],
    ['domain', 'domains'], ['decisionRecord', 'decisionRecords'], ['tagSnapshot', 'tagSnapshots'],
  ] as const)('a %s is addressed in %s', (kind, collection) => {
    const [row] = rowsFromFindings([{ kind, id: 'x', revision: 1, fields: [{ field: 'name', mine: 'a', theirs: 'b' }] }], V2)
    expect(row.path).toEqual([collection, 'x', 'name'])
  })

  it('a connection drawn to an end deleted there is shown, never re-creatable as it stands', () => {
    const [row] = rowsFromFindings([{ kind: 'connection', id: 'c', revision: 1, fields: [], deleted: { id: 'c', fromId: 'o', toId: 'gone' } }], V2)
    const statuses = rowStatuses([row], { entity: (collection, id) => (collection === 'objects' && id === 'o' ? { id } : undefined) })
    expect(statuses.get(row.id)).toEqual({ kind: 'endpoint-deleted' })
  })
})

describe('the record', () => {
  it('is durable, read back, and the same row is never offered twice', async () => {
    const store = createMemoryKvStore()
    const rows = rowsFromFindings([finding(3, [{ field: 'name', mine: 'typed', theirs: 'older' }])], V2)
    expect(await recordRepointOverrides(store, rows)).toHaveLength(1)
    expect(await recordRepointOverrides(store, rows), 'a replay planned twice').toHaveLength(1)
    expect((await loadRepointOverrides(store)).map((row) => row.id)).toEqual([rows[0].id])
  })

  it('a decided row leaves for good; its undo brings it back', async () => {
    const store = createMemoryKvStore()
    const rows = rowsFromFindings([finding(3, [{ field: 'name', mine: 'typed', theirs: 'older' }])], V2)
    await recordRepointOverrides(store, rows)
    await decideRepointOverrides(store, [rows[0].id])
    expect(await loadRepointOverrides(store)).toEqual([])
    expect(await recordRepointOverrides(store, rows), 'replayed again from the same revision').toEqual([])
    await revertRepointOverrides(store, rows)
    expect((await loadRepointOverrides(store)).map((row) => row.id)).toEqual([rows[0].id])
  })

  it('the places of one diagram are one row, the later place of a shape wins, and deciding an older one drops none', async () => {
    const store = createMemoryKvStore()
    const at = (id: string, x: number) => ({ kind: 'object' as const, at: x, id, space: '2d' as const, position: { x, y: 0 }, size: { width: 1, height: 1 } })
    const row = (revision: number, places: ReturnType<typeof at>[], diagramId = 'd1') => rowsFromFindings(
      [{ kind: 'diagram', id: diagramId, revision, fields: [], places: { diagramId, diagramName: 'D', places } }], V2)
    const placesOfRows = async () => (await loadRepointOverrides(store)).map((r) => (r.lateValue as { places: unknown }).places)
    const [first] = await recordRepointOverrides(store, row(1, [at('a', 1), at('b', 1)]))
    await recordRepointOverrides(store, row(2, [at('b', 2), at('c', 2)]))
    expect(await placesOfRows()).toEqual([[at('a', 1), at('b', 2), at('c', 2)]])
    await recordRepointOverrides(store, row(2, [at('b', 2), at('c', 2)]))
    expect(await placesOfRows(), 'recorded twice').toEqual([[at('a', 1), at('b', 2), at('c', 2)]])
    await recordRepointOverrides(store, row(1, [at('c', 1)]))
    expect(await placesOfRows(), 'an earlier gesture recorded later: the later place stays').toEqual([[at('a', 1), at('b', 2), at('c', 2)]])
    await decideRepointOverrides(store, [first!.id])
    expect(await placesOfRows(), 'the row decided on another screen was the older one').toHaveLength(1)
    await recordRepointOverrides(store, row(3, [at('a', 3)], 'd2'))
    expect(await placesOfRows(), 'another diagram: a row of its own').toHaveLength(2)
  })

  it('two values of the same field are both kept, whatever their revisions (no row replaces another)', async () => {
    const store = createMemoryKvStore()
    const older = rowsFromFindings([finding(3, [{ field: 'name', mine: 'first', theirs: 'x' }])], V2)
    const newer = rowsFromFindings([finding(7, [{ field: 'name', mine: 'second', theirs: 'x' }])], V2)
    await recordRepointOverrides(store, newer)
    await recordRepointOverrides(store, older)
    expect((await loadRepointOverrides(store)).map((row) => row.lateValue), 'listed in recording order').toEqual(['second', 'first'])
    await recordRepointOverrides(store, older)
    expect((await loadRepointOverrides(store)).map((row) => row.lateValue), 'a replay of the same carry').toEqual(['second', 'first'])
  })

  it('two tabs: the same revision of the same field with two different values makes two rows (architect review)', async () => {
    const store = createMemoryKvStore()
    const tabA = rowsFromFindings([finding(5, [{ field: 'name', mine: 'from A', theirs: 'colleague' }])], V2)
    const tabB = rowsFromFindings([finding(5, [{ field: 'name', mine: 'from B', theirs: 'colleague' }])], V2)
    expect(tabA[0]!.id).not.toBe(tabB[0]!.id)
    await recordRepointOverrides(store, tabA)
    const after = await recordRepointOverrides(store, tabB)
    expect(after.map((row) => row.lateValue)).toEqual(['from A', 'from B'])
    // Decided in one tab: the other value is still offered.
    await decideRepointOverrides(store, [tabA[0]!.id])
    await recordRepointOverrides(store, tabB)
    expect((await loadRepointOverrides(store)).map((row) => row.lateValue)).toEqual(['from B'])
  })

  it('a later session: the same revision and the same value, decided before, is offered again (correctness review B3)', async () => {
    const store = createMemoryKvStore()
    const earlier = rowsFromFindings([finding(3, [{ field: 'name', mine: 'typed', theirs: 'x' }])], V2, new Date(), 'page-a')
    await recordRepointOverrides(store, earlier)
    await decideRepointOverrides(store, earlier.map((row) => row.id))
    const later = rowsFromFindings([finding(3, [{ field: 'name', mine: 'typed', theirs: 'y' }])], V2, new Date(), 'page-b')
    expect((await recordRepointOverrides(store, later)).map((row) => row.id)).toEqual([later[0]!.id])
  })

  it('the value fingerprint ignores key order, and a removed field fingerprints like null', () => {
    expect(valueFingerprint({ a: 1, b: [2, { d: 3, c: 4 }] })).toBe(valueFingerprint({ b: [2, { c: 4, d: 3 }], a: 1 }))
    expect(valueFingerprint('x')).not.toBe(valueFingerprint('y'))
    expect(valueFingerprint(undefined)).toBe(valueFingerprint(null))
  })

  it('a write that does not commit rejects: the caller then acknowledges nothing', async () => {
    const store = createMemoryKvStore()
    store.update = async () => { throw new Error('quota') }
    await expect(recordRepointOverrides(store, rowsFromFindings([finding(1, [{ field: 'name', mine: 'a', theirs: 'b' }])], V2))).rejects.toThrow('quota')
  })

  it('keeps a bounded number of decided ids, the latest', async () => {
    const store = createMemoryKvStore()
    const ids = Array.from({ length: REPOINT_DECIDED_MAX + 5 }, (_, i) => `repoint|x|${i}`)
    for (const [i, id] of ids.entries()) await decideRepointOverrides(store, [id], i)
    const stored = await store.get<{ decided: Record<string, number> }>('repoint-overrides:v1')
    expect(Object.keys(stored!.decided)).toHaveLength(REPOINT_DECIDED_MAX)
    expect(stored!.decided[ids.at(-1)!]).toBeDefined()
    expect(stored!.decided[ids[0]]).toBeUndefined()
  })

  it('ignores what is malformed in the stored record', async () => {
    const store = createMemoryKvStore()
    await store.set('repoint-overrides:v1', { rows: { a: { id: 'b', source: 'repoint', path: [] }, c: null }, decided: { x: 'no' } })
    expect(await loadRepointOverrides(store)).toEqual([])
  })
})

describe('typed under the « held » banner (the default-version carry work (3))', () => {
  /** A tab held on V1: `edits` typed one after the other, each confirmed by V1. */
  function heldJournal(seen: C4Object, ...edits: C4Object[]) {
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    journal.holdReleasesIn(WS, V1)
    let before = seen
    let n = 0
    for (const edit of edits) {
      const revision = journal.recordUpsert(WS, 'object', 'o', edit, before)
      journal.noteTyped(WS, 'object', 'o', before)
      journal.markSent(WS, 'object', ['o'], revision, { workspace: V1, carriers: [{ documentId: 'shard', heads: [`h${++n}`] }] })
      expect(journal.releaseSent(WS, V1, () => true), 'confirmed by V1').toBe(1)
      before = edit
    }
    return journal
  }
  const replay = (journal: PendingEntityIntents, current: C4Object | undefined) => planEntityIntentReplay({
    intents: journal.pending(WS), currentObjects: new Map(current ? [['o', current]] : []), currentConnections: new Map(),
    deletedObjectIds: new Set(), deletedConnectionIds: new Set(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
  })

  it('what V1 confirms is kept, not forgotten, and only while held', () => {
    const journal = heldJournal(object('seen'), object('typed while held'))
    expect(journal.heldCount(WS)).toBe(1)
    expect(journal.sentCount(WS)).toBe(0)
    const free = new PendingEntityIntents()
    const r = free.recordUpsert(WS, 'object', 'o', object('typed'), object('seen'))
    free.markSent(WS, 'object', ['o'], r, { workspace: V1, carriers: [] })
    free.releaseSent(WS, V1, () => true)
    expect(free.heldCount(WS), 'no hold: an ordinary release').toBe(0)
  })

  it('following the default carries it: written where V2 still holds what the user saw', () => {
    const journal = heldJournal(object('seen', 'seen'), object('typed while held', 'seen'))
    expect(journal.requeueSent(WS, V2)).toEqual(['object:o'])
    const p = replay(journal, object('seen', 'a colleague’s'))
    expect(p.replayObjects).toEqual([object('typed while held', 'a colleague’s')])
    expect(p.overridden).toEqual([])
  })

  it('…offered back where V2 holds the field otherwise', () => {
    const journal = heldJournal(object('seen'), object('typed while held'))
    journal.requeueSent(WS, V2)
    const p = replay(journal, object('a colleague’s'))
    expect(p.replayObjects).toEqual([])
    expect(p.overridden[0]?.fields).toEqual([{ field: 'name', mine: 'typed while held', theirs: 'a colleague’s' }])
  })

  it('several edits under the hold: one record, every typed field at its latest value, over the value seen before the hold', () => {
    const journal = heldJournal(object('seen', 'seen'), object('first', 'seen'), object('second', 'seen'), object('second', 'typed'))
    expect(journal.heldCount(WS)).toBe(1)
    journal.requeueSent(WS, V2)
    const p = replay(journal, object('seen', 'seen'))
    expect(p.replayObjects, 'V2 holds the pre-hold value: written, not offered').toEqual([object('second', 'typed')])
  })

  it('a colleague\'s change V1 synced during the hold is not carried as the user\'s', () => {
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    journal.holdReleasesIn(WS, V1)
    // The store saw a colleague's description in V1, then the user renamed.
    const r = journal.recordTyped(WS, 'object', 'o', object('typed', 'colleague in V1'), object('seen', 'colleague in V1'), object('seen', 'seen'))
    journal.markSent(WS, 'object', ['o'], r, { workspace: V1, carriers: [] })
    journal.releaseSent(WS, V1, () => true)
    journal.requeueSent(WS, V2)
    expect(replay(journal, object('seen', 'seen')).replayObjects).toEqual([object('typed', 'seen')])
  })

  it('an edit still unconfirmed when the tab follows joins the kept one', () => {
    const journal = heldJournal(object('seen', 'seen'), object('typed', 'seen'))
    const r = journal.recordUpsert(WS, 'object', 'o', object('typed', 'later'), object('typed', 'seen'))
    journal.noteTyped(WS, 'object', 'o', object('typed', 'seen'))
    journal.markSent(WS, 'object', ['o'], r, { workspace: V1, carriers: [] })
    journal.requeueSent(WS, V2)
    expect(journal.heldCount(WS)).toBe(0)
    expect(replay(journal, object('seen', 'seen')).replayObjects).toEqual([object('typed', 'later')])
  })

  it('survives a reload (persisted with the journal)', () => {
    const journal = heldJournal(object('seen'), object('typed while held'))
    const reloaded = new PendingEntityIntents()
    reloaded.hydrate(WS, JSON.parse(JSON.stringify(journal.serialize(WS))))
    expect(reloaded.heldCount(WS)).toBe(1)
    expect(reloaded.pendingCount(WS) + reloaded.sentCount(WS), 'not owed to V1').toBe(0)
    reloaded.requeueSent(WS, V2)
    expect(replay(reloaded, object('seen')).replayObjects).toEqual([object('typed while held')])
  })

  it('a session that lands on the held version again does not carry it there twice', () => {
    const journal = heldJournal(object('seen'), object('typed while held'))
    expect(journal.requeueSent(WS, V1)).toEqual([])
    // the default-version carry work freeze 6 (lens 5 B1): landing there is no proof the default is
    // there (an offline reload lands on the cached root): still kept, until a
    // positive signal forgets it — the server naming V1, or the tab opened by name.
    expect(journal.heldCount(WS)).toBe(1)
    expect(journal.forgetHeldIn(WS, V1), 'the positive signal').toBe(1)
    expect(journal.heldCount(WS)).toBe(0)
    expect(journal.requeueSent(WS, V1), 'and still nothing carried').toEqual([])
  })

  it('a hold ended by the session keeps what it already kept', () => {
    const journal = heldJournal(object('seen'), object('typed while held'))
    journal.holdReleasesIn(WS, null)
    expect(journal.heldCount(WS)).toBe(1)
  })
})
