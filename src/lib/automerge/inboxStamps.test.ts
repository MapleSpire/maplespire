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

/** T-SUM-1 milestone C: the inbox edit stamps. */

import { describe, expect, it } from 'vitest'
import * as A from '@automerge/automerge'
import { changedMetaFields, createInboxStampClock, inboxWriteStampFields, stampFingerprint, stampInboxFields } from './inboxStamps'

const meta = (over: Record<string, unknown> = {}) => ({
  id: 'd1', name: 'D1', type: 'container', docUrl: 'automerge:d1',
  objectIds: ['o1', 'o2'], connectionIds: [], groupIds: [], ...over,
})

describe('inbox edit stamps', () => {
  it('a brand-new id stamps every field it carries', () => {
    expect(changedMetaFields(undefined, meta())).toEqual(['connectionIds', 'docUrl', 'groupIds', 'id', 'name', 'objectIds', 'type'])
  })

  it('only the fields whose VALUE changed are stamped — a map in another key order is not a change', () => {
    expect(changedMetaFields(meta(), meta({ name: 'Renamed' }))).toEqual(['name'])
    expect(changedMetaFields(meta({ objectScopes: { a: 'external', b: 'internal' } }), meta({ objectScopes: { b: 'internal', a: 'external' } }))).toEqual([])
    expect(changedMetaFields(meta(), meta({ objectIds: ['o2', 'o1'] }))).toEqual(['objectIds'])
  })

  it('a field REMOVED (objectScopes cleared to absent) or ADDED is stamped', () => {
    expect(changedMetaFields(meta({ objectScopes: { a: 'external' } }), meta())).toEqual(['objectScopes'])
    expect(changedMetaFields(meta(), meta({ parentObjectId: 'o9' }))).toEqual(['parentObjectId'])
  })

  it('a COPY of a meta found in another registry document stamps only the fields this client changed; its own earlier value outranks the copy', () => {
    const head = meta({ name: 'Marie named it', objectIds: ['o1'] })
    // Paul's first write of Marie's diagram: only his rename is his.
    expect(inboxWriteStampFields(undefined, head, { ...head, name: 'Paul renamed it' })).toEqual(['name'])
    // Already in Paul's inbox: relative to what he wrote there, not the head.
    expect(inboxWriteStampFields(meta({ name: 'Paul renamed it' }), head, meta({ name: 'Paul renamed it' }))).toEqual([])
    // Brand new: everything.
    expect(inboxWriteStampFields(undefined, undefined, meta()).length).toBe(7)
  })

  it('a value ADOPTED from another writer is not stamped: only the field this write edits is', () => {
    // Paul's inbox still says 'A'; Marie's rename 'B' reached his store (and
    // the head witness); Paul now edits only the type.
    const inbox = meta({ name: 'A', type: 'container' })
    const head = meta({ name: 'B', type: 'container' })
    expect(inboxWriteStampFields(inbox, head, meta({ name: 'B', type: 'component' }))).toEqual(['type'])
    // His own pending edit, not folded yet, is not re-stamped by a later write.
    expect(inboxWriteStampFields(meta({ name: 'C' }), meta({ name: 'B' }), meta({ name: 'C', type: 'component' }))).toEqual(['type'])
  })

  it('the clock is strictly increasing within a session, even inside one millisecond', () => {
    const clock = createInboxStampClock(() => 1000)
    expect([clock(), clock(), clock()]).toEqual([1000, 1001, 1002])
    let now = 5000
    const real = createInboxStampClock(() => now)
    expect(real()).toBe(5000)
    now = 4000
    expect(real()).toBe(5001)
  })

  it('stamps are written into the inbox document, per id and field, and kept', () => {
    let doc = A.from<{ diagrams: Record<string, unknown>; editedAt?: Record<string, Record<string, number>> }>({ diagrams: {} })
    doc = A.change(doc, (d) => stampInboxFields(d, 'd1', ['name', 'type'], 10))
    doc = A.change(doc, (d) => stampInboxFields(d, 'd1', ['name'], 20))
    doc = A.change(doc, (d) => stampInboxFields(d, 'd1', [], 30))
    expect(doc.editedAt).toEqual({ d1: { name: 20, type: 10 } })
  })

  it('the fingerprint matches the server rule (key order ignored, arrays ordered)', () => {
    expect(stampFingerprint({ b: 1, a: [2, 1] })).toBe(stampFingerprint({ a: [2, 1], b: 1 }))
    expect(stampFingerprint([1, 2])).not.toBe(stampFingerprint([2, 1]))
  })
})
