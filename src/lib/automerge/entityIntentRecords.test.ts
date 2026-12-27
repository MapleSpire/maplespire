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
 * The v5 form of the entity journal, on its own. One record per
 * entity, version shown, tab and episode; deletes and undos apart; a v4 record
 * becomes a record of its own whose computed tab makes a second read the same
 * record.
 */

import { describe, expect, it } from 'vitest'
import { printOf, recordIdentity, recordsFromV4, UNNAMED_VERSION, uniteRecords, type JournalRecord, type TextRecord } from './entityIntentRecords'

const WS = 'L/current'
const V1 = 'L/v1'
const V2 = 'L/v2'
const KEY = 'pending-entity-intents:v4:tab:old'

const object = (name: string) => ({ id: 'a', name, description: 'Base', kind: 'system' })
const heads = (head: string) => [{ documentId: 'doc-1', heads: [head] }]
const v4 = (more: Record<string, unknown>) => ({
  workspaceKey: WS, kind: 'object', op: 'upsert', id: 'a', revision: 3, recordedAt: 1_000,
  snapshot: object('Marie'), baseline: object('Base'), typed: ['name'],
  fieldMarks: { name: { revision: 3 } }, ...more,
})
const migrate = (...entries: unknown[]): JournalRecord[] => recordsFromV4(entries, KEY)
const byIdentity = (records: JournalRecord[]) => records.map(recordIdentity).sort()

describe('the v4 records, read as v5', () => {
  it('reads the same v4 record twice as the same record', () => {
    const once = migrate(v4({}))
    const twice = uniteRecords(once, migrate(v4({})))
    expect(once).toHaveLength(1)
    expect(twice).toEqual(once)
  })

  it('keeps apart two stages of the same entity, which v4 merged', () => {
    const records = migrate(
      v4({ revision: 2, sent: { workspace: V1, carriers: heads('h1') } }),
      v4({ revision: 3 }),
    )
    expect(new Set(byIdentity(records)).size).toBe(2)
    expect(uniteRecords([], records)).toHaveLength(2)
  })

  it('keeps apart the same record of two source keys', () => {
    const other = recordsFromV4([v4({})], 'pending-entity-intents:v4:tab:other')
    expect(uniteRecords(migrate(v4({})), other)).toHaveLength(2)
  })

  it('reads a written, a sent and a held record as outputs of their version', () => {
    const [written] = migrate(v4({ writtenInWorkspace: V1, writtenInBatchId: 'b1' }))
    const [sent] = migrate(v4({ sent: { workspace: V1, carriers: heads('h1') } }))
    const [held] = migrate(v4({ sent: { workspace: V1, carriers: heads('h1') }, heldIn: V1, keptBy: 'tab-z' }))
    expect(written).toMatchObject({ outs: [{ workspace: V1, batch: 'b1', state: 'written' }] })
    expect(sent).toMatchObject({ outs: [{ workspace: V1, carriers: heads('h1'), state: 'sent' }] })
    expect(held).toMatchObject({ outs: [{ workspace: V1, state: 'confirmed', heldBy: 'tab-z' }] })
  })

  it('takes the version a carried record came from; one it does not name is not the version shown', () => {
    expect(migrate(v4({ carried: true, carriedFrom: V1 }))[0]).toMatchObject({ origin: V1 })
    expect(migrate(v4({ carried: true }))[0]).toMatchObject({ origin: UNNAMED_VERSION })
    expect(migrate(v4({}))[0]).toMatchObject({ origin: null })
    expect(migrate(v4({ sent: { workspace: V1, carriers: heads('h1') } }))[0]).toMatchObject({ origin: V1 })
  })

  it('unites the typed fields and dates a field without an hour by its record', () => {
    const [record] = migrate(v4({ typed: ['name'], carriedTyped: ['description'], undelivered: ['description'] }))
    expect(record).toMatchObject({ texts: { name: { value: 'Marie', base: '"Base"', revision: 3, at: 1_000 }, description: { at: 1_000 } } })
  })

  // The shape: written once, typed again in another field, never confirmed.
  it('a text the carry baseline already holds keeps the text it replaced as its base', () => {
    const [record] = migrate(v4({ carryBaseline: object('Marie') })) as TextRecord[]
    expect(record.texts.name.base).toBe(printOf('Base'))
    expect(record.texts.name.over).toEqual([printOf('Marie'), printOf('Base')])
  })

  it('a text written beside one typed since is noted written, with its carriers when v4 had them', () => {
    const written = { baseline: { ...object('Base'), description: 'Old' }, carryBaseline: { ...object('Marie'), description: 'Old' }, typed: ['name', 'description'] }
    const outs = (more: Record<string, unknown>) => (migrate(v4({ ...written, ...more }))[0] as TextRecord).outs.map(({ state, carriers, fields }) => [state, carriers, Object.keys(fields)])
    expect(outs({ fieldMarks: { description: { revision: 3 } } })).toEqual([['written', [], ['name']]])
    expect(outs({ fieldMarks: { name: { revision: 2, written: true, carriers: heads('h1') } } })).toEqual([['sent', heads('h1'), ['name']]])
    expect(outs({ carried: true }), 'the write of another version says nothing of this one').toEqual([])
  })

  it('a mark whose heads are not strings proves nothing', () => {
    expect(migrate(v4({ sent: { workspace: V1, carriers: [{ documentId: 'doc-1', heads: [42] }] } }))[0].outs).toEqual([])
  })

  it('a field not typed here that moved since the first copy remembers the text it left', () => {
    const [record] = migrate(v4({ snapshot: { ...object('Marie'), description: 'New' }, baseline: object('Base') })) as TextRecord[]
    expect(record.passed).toEqual({ description: [printOf('Base')] })
  })

  it('reads the fields of a record older than the typed names from its baseline', () => {
    const [record] = migrate(v4({ typed: undefined, fieldMarks: undefined }))
    expect(Object.keys((record as TextRecord).texts)).toEqual(['name'])
  })

  it('reads a creation, and an object put back, as a text and an « exists »', () => {
    const created = migrate(v4({ baseline: undefined }))
    expect(created.map((record) => record.op)).toEqual(['upsert', 'exists'])
    expect(created[1]).toMatchObject({ created: true, seen: { name: 'Marie' } })
    const putBack = migrate(v4({ reAdded: true, sent: { workspace: V1, carriers: heads('h1') } }))
    expect(putBack[1]).toMatchObject({ op: 'exists', undid: [V1] })
    expect(putBack[1]).not.toHaveProperty('created')
  })

  it('reads a delete as a delete, apart from the text typed before it', () => {
    const records = migrate(v4({ revision: 2 }), { workspaceKey: WS, kind: 'object', op: 'delete', id: 'a', revision: 4, recordedAt: 2_000 })
    expect(records.map((record) => record.op).sort()).toEqual(['delete', 'upsert'])
    expect(records.find((record) => record.op === 'delete')).toMatchObject({ at: 2_000 })
  })

  it('keeps a record of an unknown form as it is', () => {
    const later = { workspaceKey: WS, kind: 'object', op: 'merge', id: 'a', revision: 9, recordedAt: 5, extra: { x: 1 } }
    const records = migrate(later)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject(later)
  })
})

describe('two copies of the same record', () => {
  const copy = (more: Record<string, unknown>): JournalRecord => ({
    ...migrate(v4({}))[0], ...more,
  } as JournalRecord)
  const out = (state: string, more: Record<string, unknown> = {}) => ({
    workspace: V1, carriers: heads('h1'), fields: { name: { revision: 3, print: 'p' } }, state, ...more,
  })

  it('takes the text of the greatest revision, whichever copy is read first', () => {
    const older = copy({ revision: 3, snapshot: object('old') })
    const newer = copy({ revision: 5, snapshot: object('new') })
    for (const united of [uniteRecords([older], [newer]), uniteRecords([newer], [older])]) {
      expect(united).toHaveLength(1)
      expect(united[0]).toMatchObject({ revision: 5, snapshot: { name: 'new' } })
    }
  })

  it('unites the outputs, the furthest state of each, and keeps the other version', () => {
    const a = copy({ outs: [out('written')] })
    const b = copy({ outs: [out('confirmed', { heldBy: 'tab-z' }), out('sent', { workspace: V2 })] })
    const [ab] = uniteRecords([a], [b])
    const [ba] = uniteRecords([b], [a])
    for (const united of [ab, ba]) {
      const outs = (united as unknown as { outs: Array<{ workspace: string; state: string; heldBy?: string }> }).outs
      expect(outs).toHaveLength(2)
      expect(outs.find((entry) => entry.workspace === V1)).toMatchObject({ state: 'confirmed', heldBy: 'tab-z' })
      expect(outs.find((entry) => entry.workspace === V2)).toMatchObject({ state: 'sent' })
    }
  })

  it('keeps the latest offered revision of each field', () => {
    const a = copy({ offered: { name: { revision: 2, row: 'r2' }, description: { revision: 1, row: 'd1' } } })
    const b = copy({ offered: { name: { revision: 3, row: 'r3' } } })
    for (const united of [uniteRecords([a], [b]), uniteRecords([b], [a])]) {
      expect(united[0]).toMatchObject({ offered: { name: { revision: 3, row: 'r3' }, description: { revision: 1, row: 'd1' } } })
    }
  })

  it('adds nothing the second time, through the disk included', () => {
    const records = migrate(v4({ sent: { workspace: V1, carriers: heads('h1') } }), v4({ revision: 7 }))
    const stored = JSON.parse(JSON.stringify(records)) as JournalRecord[]
    expect(uniteRecords(records, stored)).toEqual(records)
  })
})
