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

/** the pure half of the fenced-change forwarding. */

import { describe, expect, it } from 'vitest'
import * as A from '@automerge/automerge'
import type { Pool } from 'pg'

import {
  FENCED_MESSAGE_BYTES_CAP,
  FENCED_RECORD_CONCURRENCY,
  applyEntityDelta,
  buildFencedChangeForwarder,
  resendRequest,
  buildFencedShadow,
  mergeWriterDelta,
  causalOrder,
  decodeFencedChanges,
  decodeFencedEntries,
  decodeFencedMessage,
  fencedBaselineDeletions,
  fencedRegistrySource,
  isForwardableFencedKind,
  planFencedCollectionForward,
} from './fencedForward.js'

type Obj = { id: string; name: string; description?: string }
type Objects = { objects: Record<string, Obj> }
type Registry = { diagrams: Record<string, Record<string, unknown>> }

/** What a writer sends to a server holding `to`. Asked with a filter that covers
 * nothing: the ordinary one hides a change of a hundred, at random. */
function sync(from: A.Doc<unknown>, to: A.Doc<unknown>): Uint8Array[] {
  const [writer, state] = A.receiveSyncMessage(from, A.initSyncState(), resendRequest(to)!)
  return A.decodeSyncMessage(A.generateSyncMessage(writer, state)[1]!).changes
}

describe('decodeFencedChanges', () => {
  it('accepts a change chunk AND a document chunk (the sync protocol ships either)', () => {
    const baseline = A.from<Objects>({ objects: { o1: { id: 'o1', name: 'one' } } })
    let writer = A.clone(baseline)
    writer = A.change(writer, (doc) => { doc.objects.o1.name = 'renamed' })
    const entries = sync(writer, baseline)
    expect(entries.length).toBeGreaterThan(0)
    const decoded = decodeFencedChanges(entries)
    const own = A.decodeChange(A.getLastLocalChange(writer)!).hash
    expect(decoded.map((change) => change.hash)).toContain(own)
    expect(decodeFencedChanges([A.getLastLocalChange(writer)!]).map((change) => change.hash)).toEqual([own])
    expect(decodeFencedChanges([new Uint8Array([1, 2, 3])]), 'garbage is skipped, never thrown').toEqual([])
  })
})

describe('decodeFencedEntries', () => {
  const written = (count: number) => {
    let baseline = A.from<Objects>({ objects: { o1: { id: 'o1', name: 'one' } } })
    for (let n = 0; n < 30; n += 1) baseline = A.change(baseline, (doc) => { doc.objects.o1.name = `history ${n}` })
    let writer = A.clone(baseline)
    const own: string[] = []
    for (let n = 0; n < count; n += 1) {
      // One of them long enough that Automerge compresses its chunk.
      writer = A.change(writer, (doc) => { doc.objects.o1.name = n === 1 ? 'long '.repeat(400) : `edit ${n}` })
      own.push(A.getHeads(writer)[0])
    }
    return { baseline, writer, own }
  }

  it('reads SEVERAL changes in one entry, as the sync protocol sends them; each stored alone applies', () => {
    const { baseline, writer, own } = written(4)
    const entries = sync(writer, baseline)
    expect(entries, 'VACUITY: one entry holds the four').toHaveLength(1)
    const { changes, unreadable } = decodeFencedEntries(entries)
    expect(changes.map((change) => change.hash)).toEqual(own)
    expect(unreadable).toBe(0)
    const stored = changes.map((change) => decodeFencedEntries([new Uint8Array(change.bytes)]).changes[0])
    const shadow = buildFencedShadow(baseline, stored)
    expect(shadow.incomplete).toBe(false)
    expect(shadow.doc.objects.o1.name).toBe('edit 3')
  })

  it('never reads a damaged change as another one, whichever byte is damaged', () => {
    const { baseline } = written(1)
    const [good] = A.getChanges(baseline, A.change(A.clone(baseline), (doc) => { doc.objects.o1.name = 'short' }))
    let otherwiseRead = 0
    for (let at = 0; at < good.byteLength; at += 1) {
      const bad = new Uint8Array(good)
      bad[at] ^= 0x01
      try { if (A.decodeChange(bad).hash) otherwiseRead += 1 } catch { /* refused */ }
      expect(decodeFencedEntries([bad]), `byte ${at}`).toEqual({ changes: [], unreadable: 1 })
    }
    expect(otherwiseRead, 'VACUITY: the library reads some of them').toBeGreaterThan(10)
  })

  it('counts what it cannot read, and keeps what it can', () => {
    const { baseline, writer, own } = written(3)
    const [entry] = sync(writer, baseline)
    const [first, second] = decodeFencedEntries([entry]).changes
    const damaged = new Uint8Array(entry)
    damaged[first.bytes.byteLength + second.bytes.byteLength - 1] ^= 0xff
    const partly = decodeFencedEntries([damaged])
    expect(partly.changes.map((change) => change.hash), 'the damaged one is not among them').toEqual([own[0], own[2]])
    expect(partly.unreadable).toBe(1)
    for (const [what, bytes] of [
      ['garbage', new Uint8Array([1, 2, 3])],
      ['cut short', entry.subarray(0, entry.byteLength - 1)],
      ['trailing bytes', new Uint8Array([...entry, 0])],
      ['a length without end', new Uint8Array([...entry.subarray(0, 9), ...new Array(40).fill(0xff)])],
    ] as const) expect(decodeFencedEntries([bytes]), what).toEqual({ changes: [], unreadable: 1 })
    expect(decodeFencedEntries([])).toEqual({ changes: [], unreadable: 0 })
    expect(decodeFencedMessage(new Uint8Array([9, 9, 9])), 'a message that is none').toEqual({ changes: [], unreadable: 1, heads: [] })
  })
})

describe('resendRequest', () => {
  it('makes the writer send everything after the server\'s heads, once, and leaves its session working', () => {
    let baseline = A.from<Objects>({ objects: { o1: { id: 'o1', name: 'one' } } })
    for (let n = 0; n < 30; n += 1) baseline = A.change(baseline, (doc) => { doc.objects.o1.name = `history ${n}` })
    let writer = A.clone(baseline)
    let state = A.initSyncState()
    const heard = () => {
      [writer, state] = A.receiveSyncMessage(writer, state, resendRequest(baseline)!)
      const [next, reply] = A.generateSyncMessage(writer, state)
      state = next
      return reply ? decodeFencedEntries(A.decodeSyncMessage(reply).changes).changes.map((change) => change.hash) : []
    }
    for (const round of [1, 2]) {
      const own: string[] = []
      for (let n = 0; n < 3; n += 1) {
        writer = A.change(writer, (doc) => { doc.objects.o1.name = `round ${round} edit ${n}` })
        own.push(A.getHeads(writer)[0])
      }
      expect(heard().sort(), `round ${round}`).toEqual([...own].sort())
      expect(heard(), 'asked again, nothing is sent twice').toEqual([])
    }
    const { have, need, changes, heads } = A.decodeSyncMessage(resendRequest(baseline)!)
    expect(have.map((one) => [one.lastSync, one.bloom.byteLength]), 'a filter that covers nothing').toEqual([[A.getHeads(baseline), 0]])
    expect([need, changes, heads]).toEqual([[], [], A.getHeads(baseline)])
  })
})

describe('buildFencedShadow', () => {
  it('a change whose dependency is not stored waits (a causal prefix), and applies once it is', () => {
    const baseline = A.from<Objects>({ objects: { o1: { id: 'o1', name: 'one' } } })
    let writer = A.clone(baseline)
    writer = A.change(writer, (doc) => { doc.objects.o1.name = 'two' })
    writer = A.change(writer, (doc) => { doc.objects.o1.name = 'three' })
    const [first, second] = decodeFencedChanges(A.getChanges(baseline, writer))
    const partial = buildFencedShadow(baseline, [second])
    expect(partial.incomplete).toBe(true)
    expect(partial.applied).toEqual([])
    expect(partial.doc.objects.o1.name).toBe('one')
    const whole = buildFencedShadow(baseline, [second, first])
    expect(whole.incomplete).toBe(false)
    expect(whole.doc.objects.o1.name).toBe('three')
    expect(baseline.objects.o1.name, 'the baseline is never changed').toBe('one')
  })

  it('causalOrder puts every change after its dependencies', () => {
    const baseline = A.from<Objects>({ objects: {} })
    let writer = A.clone(baseline)
    for (let index = 0; index < 5; index += 1) writer = A.change(writer, (doc) => { doc.objects[`o${index}`] = { id: `o${index}`, name: 'x' } })
    const changes = decodeFencedChanges(A.getChanges(baseline, writer)).reverse()
    const ordered = causalOrder(changes)
    const seen = new Set<string>()
    for (const change of ordered) {
      for (const dep of change.deps) if (changes.some((other) => other.hash === dep)) expect(seen.has(dep)).toBe(true)
      seen.add(change.hash)
    }
    expect(ordered).toHaveLength(5)
  })
})

describe('fencedRegistrySource', () => {
  const baseline = A.from<Registry>({ diagrams: { base1: { id: 'base1', name: 'Base', type: 'context' } } })

  it('carries only the writer\'s CREATIONS, stamps a creation and a same-second rename strictly increasing, and never a field it did not write', () => {
    let writer = A.clone(baseline)
    writer = A.change(writer, { time: 1_000 }, (doc) => { doc.diagrams.dg = { id: 'dg', name: 'Created', type: 'context' } })
    writer = A.change(writer, { time: 1_000 }, (doc) => { doc.diagrams.dg.name = 'Renamed' })
    writer = A.change(writer, { time: 1_000 }, (doc) => { doc.diagrams.base1.name = 'Base renamed by the classic tab' })
    const shadow = buildFencedShadow(baseline, decodeFencedChanges(A.getChanges(baseline, writer)))
    const source = fencedRegistrySource(baseline, shadow)
    expect(Object.keys(source.diagrams), 'a baseline entry is not copied').toEqual(['dg'])
    expect(source.diagrams.dg.name).toBe('Renamed')
    const stamps = source.editedAt.dg
    expect(stamps.name, 'the rename is stamped AFTER the creation, in the same second').toBeGreaterThan(stamps.type)
    expect(stamps.type).toBe(1_000_000)
    expect(source.editedAt.base1, 'nothing about a baseline entry').toBeUndefined()
  })

  it('a creation deleted again carries `$deleted` and no entry', () => {
    let writer = A.clone(baseline)
    writer = A.change(writer, { time: 2_000 }, (doc) => { doc.diagrams.dg = { id: 'dg', name: 'Created', type: 'context' } })
    writer = A.change(writer, { time: 2_001 }, (doc) => { delete doc.diagrams.dg })
    const shadow = buildFencedShadow(baseline, decodeFencedChanges(A.getChanges(baseline, writer)))
    const source = fencedRegistrySource(baseline, shadow)
    expect(source.diagrams).toEqual({})
    expect(source.editedAt.dg.$deleted).toBe(2_001_000)
  })

  it('fencedBaselineDeletions names the baseline entries the writer removed', () => {
    let writer = A.clone(baseline)
    writer = A.change(writer, (doc) => { delete doc.diagrams.base1 })
    const shadow = buildFencedShadow(baseline, decodeFencedChanges(A.getChanges(baseline, writer)))
    expect(fencedBaselineDeletions(baseline as never, shadow.doc as never, 'diagrams')).toEqual(['base1'])
  })
})

describe('planFencedCollectionForward', () => {
  const o = (name: string, extra: Partial<Obj> = {}): Obj => ({ id: 'o1', name, ...extra })

  it('forwards an edit of a baseline entity, whole', () => {
    const plan = planFencedCollectionForward<Obj>({
      baseline: { o1: o('Before'), o2: { id: 'o2', name: 'Untouched' } },
      shadow: { o1: o('After'), o2: { id: 'o2', name: 'Untouched' } },
      contributed: new Map(),
      current: (id) => ({ o1: o('Before'), o2: { id: 'o2', name: 'Untouched' } } as Record<string, Obj>)[id],
      tombstones: new Set(),
    })
    expect([...plan.upserts.entries()]).toEqual([['o1', { value: o('After'), before: o('Before') }]])
    expect(plan.records).toEqual([{ entityId: 'o1', value: o('After') }])
    expect(plan.conflicts).toEqual([])
  })

  it('is EDGE-triggered: an unchanged contribution writes nothing, even when another writer changed the entity since', () => {
    const plan = planFencedCollectionForward<Obj>({
      baseline: { o1: o('Before') },
      shadow: { o1: o('Paul') },
      contributed: new Map([['o1', o('Paul')]]),
      current: () => o('Marie, later'),
      tombstones: new Set(),
    })
    expect(plan.upserts.size).toBe(0)
    expect(plan.records).toEqual([])
  })

  it('a new field of the writer is merged with another writer\'s newer name, which is kept', () => {
    const plan = planFencedCollectionForward<Obj>({
      baseline: { o1: o('Before') },
      shadow: { o1: o('Paul', { description: 'Paul description' }) },
      contributed: new Map([['o1', o('Paul')]]),
      current: () => o('Marie'),
      tombstones: new Set(),
    })
    expect(plan.upserts.get('o1')?.value).toEqual(o('Marie', { description: 'Paul description' }))
  })

  it('a RE-EDIT of a field another writer changed since wins: it is the latest edit the server knows of', () => {
    const plan = planFencedCollectionForward<Obj>({
      baseline: { o1: o('Before') },
      shadow: { o1: o('Paul, again') },
      contributed: new Map([['o1', o('Paul')]]),
      current: () => o('Marie'),
      tombstones: new Set(),
    })
    expect(plan.upserts.get('o1')?.value).toEqual(o('Paul, again'))
    expect(plan.conflicts).toEqual([])
  })

  it('the writer\'s OWN creation, forwarded and then deleted, is tombstoned; changed by another writer since, it is reported', () => {
    const created = { id: 'o3', name: 'Created by Paul' }
    const own = planFencedCollectionForward<Obj>({
      baseline: {}, shadow: {}, contributed: new Map([['o3', created]]), current: () => created, tombstones: new Set(),
    })
    expect(own.deletions).toEqual(['o3'])
    expect(own.conflicts).toEqual([])
    expect(own.records).toEqual([{ entityId: 'o3', value: null }])
    const touched = planFencedCollectionForward<Obj>({
      baseline: {}, shadow: {}, contributed: new Map([['o3', created]]), current: () => ({ ...created, name: 'Marie' }), tombstones: new Set(),
    })
    expect(touched.deletions).toEqual([])
    expect(touched.conflicts.map((conflict) => conflict.conflictPaths)).toEqual([['$fenced-deletion']])
  })

  it('a field both changed is a reported conflict that keeps the published value', () => {
    const plan = planFencedCollectionForward<Obj>({
      baseline: { o1: o('Before') },
      shadow: { o1: o('Paul') },
      contributed: new Map(),
      current: () => o('Marie'),
      tombstones: new Set(),
    })
    expect(plan.upserts.size).toBe(0)
    expect(plan.conflicts.map((conflict) => conflict.conflictPaths)).toEqual([['name']])
  })

  it('a deletion is reported `$fenced-deletion`, never forwarded; a tombstoned id is never resurrected', () => {
    const deletion = planFencedCollectionForward<Obj>({
      baseline: { o1: o('Before') }, shadow: {}, contributed: new Map(), current: () => o('Before'), tombstones: new Set(),
    })
    expect(deletion.upserts.size).toBe(0)
    expect(deletion.conflicts.map((conflict) => conflict.conflictPaths)).toEqual([['$fenced-deletion']])
    expect(deletion.records).toEqual([{ entityId: 'o1', value: null }])
    // The overlay chain still holds the entity (a tombstone is applied by the
    // projector, not removed from the heads): a forward would resurrect it.
    const tombstoned = planFencedCollectionForward<Obj>({
      baseline: { o1: o('Before') }, shadow: { o1: o('After') }, contributed: new Map(), current: () => o('Before'), tombstones: new Set(['o1']),
    })
    expect(tombstoned.conflicts).toEqual([])
    expect(tombstoned.upserts.size).toBe(0)
    expect(tombstoned.records).toEqual([{ entityId: 'o1', value: o('After') }])
  })
})

describe('applyEntityDelta', () => {
  it('writes only the fields the forward changes: another writer\'s concurrent field survives the merge', () => {
    const base = A.from<Objects>({ objects: { o1: { id: 'o1', name: 'Carrier API' } } })
    // Marie, concurrently, renames it (not yet seen by the forward).
    const marie = A.change(A.clone(base), (doc) => { doc.objects.o1.name = 'Marie name' })
    // The forward adds Paul's description, planned against the old value.
    const server = A.change(A.clone(base), (doc) => {
      applyEntityDelta(doc.objects as unknown as Record<string, unknown>, 'o1',
        { id: 'o1', name: 'Carrier API' }, { id: 'o1', name: 'Carrier API', description: 'Paul description' })
    })
    const merged = A.merge(server, marie)
    expect(merged.objects.o1).toEqual({ id: 'o1', name: 'Marie name', description: 'Paul description' })
  })

  it('a field the forward did NOT change is never rewritten, even when the head already holds another writer\'s newer value', () => {
    // Marie's rename ARRIVED between the plan (made against 'Carrier API')
    // and the change: the head holds it when the delta is applied.
    const doc = A.change(A.from<Objects>({ objects: { o1: { id: 'o1', name: 'Marie name' } } }), (d) => {
      applyEntityDelta(d.objects as unknown as Record<string, unknown>, 'o1',
        { id: 'o1', name: 'Carrier API' }, { id: 'o1', name: 'Carrier API', description: 'Paul description' })
    })
    expect(doc.objects.o1).toEqual({ id: 'o1', name: 'Marie name', description: 'Paul description' })
  })

  it('removes a field the forward removed, writes an absent entity whole, and recurses into plain objects', () => {
    const doc = A.change(A.from<{ objects: Record<string, Record<string, unknown>> }>({ objects: { o1: { id: 'o1', name: 'n', tags: ['a'], style: { color: 'red', shape: 'box' } } } }), (d) => {
      applyEntityDelta(d.objects as Record<string, unknown>, 'o1',
        { id: 'o1', name: 'n', tags: ['a'], style: { color: 'red', shape: 'box' } },
        { id: 'o1', name: 'n', style: { color: 'blue', shape: 'box' } })
      applyEntityDelta(d.objects as Record<string, unknown>, 'o2', undefined, { id: 'o2', name: 'new' })
    })
    expect(doc.objects.o1).toEqual({ id: 'o1', name: 'n', style: { color: 'blue', shape: 'box' } })
    expect(doc.objects.o2).toEqual({ id: 'o2', name: 'new' })
  })
})

describe('mergeWriterDelta', () => {
  it('takes the writer\'s value for the fields it changed and keeps the published ones', () => {
    expect(mergeWriterDelta(
      { id: 'o1', name: 'Paul', description: 'd' },
      { id: 'o1', name: 'Paul again', description: 'd' },
      { id: 'o1', name: 'Marie', description: 'd', owner: 'x' },
    )).toEqual({ id: 'o1', name: 'Paul again', description: 'd', owner: 'x' })
  })
})

describe('buildFencedChangeForwarder', () => {
  const change = () => {
    const baseline = A.from<Objects>({ objects: { o1: { id: 'o1', name: 'one' } } })
    let writer = A.clone(baseline)
    writer = A.change(writer, (doc) => { doc.objects.o1.name = 'two' })
    // The writer's change-carrying message, as the fence sees it.
    const message = A.encodeSyncMessage({ heads: A.getHeads(writer), need: [], have: [], changes: sync(writer, baseline) })
    return { baseline, writer, message }
  }
  const pool = (calls: string[]): Pool => ({
    query: async (sql: string) => { calls.push(sql); return { rows: [], rowCount: 0 } },
  }) as unknown as Pool
  const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

  it('nothing is decoded before the peer is authorised, and never inside the gate\'s call', async () => {
    const order: string[] = []
    let release!: (value: boolean) => void
    const forward = buildFencedChangeForwarder({
      pool: pool([]), onRecorded: () => undefined, log: () => undefined,
      authorize: () => { order.push('authorize'); return new Promise<boolean>((resolve) => { release = resolve }) },
      serverDoc: () => { order.push('decoded'); return undefined },
    })
    forward({ peerId: 'p', documentId: 'd', data: change().message })
    expect(order, 'synchronously: the permission lookup only').toEqual(['authorize'])
    release(false)
    await flush()
    expect(order, 'a refused peer is never decoded').toEqual(['authorize'])
  })

  it('an oversized message is refused unread', async () => {
    const asked: string[] = []
    const logged: Array<Record<string, unknown>> = []
    const forward = buildFencedChangeForwarder({
      pool: pool([]), onRecorded: () => undefined, log: (line) => logged.push(line),
      authorize: async (peerId) => { asked.push(peerId); return true },
    })
    forward({ peerId: 'p', documentId: 'd', data: new Uint8Array(FENCED_MESSAGE_BYTES_CAP + 1) })
    await flush()
    expect(asked).toEqual([])
    expect(logged.map((line) => line.event)).toEqual(['sync.baseline_fence.forward_too_large'])
  })

  it('a set that could not be recorded makes the writer RECONNECT: a fault of the permission lookup, of the record, the busy bound', async () => {
    const unrecorded: string[] = []
    const failing = { query: async () => { throw new Error('pool down') }, connect: async () => { throw new Error('pool down') } } as unknown as Pool
    const authorizeFault = buildFencedChangeForwarder({
      pool: pool([]), onRecorded: () => undefined, log: () => undefined,
      authorize: async () => { throw new Error('rbac lookup failed') },
      onUnrecorded: (_peer, _doc, reason) => unrecorded.push(reason),
    })
    authorizeFault({ peerId: 'p', documentId: 'd', data: change().message })
    const recordFault = buildFencedChangeForwarder({
      pool: failing, onRecorded: () => undefined, log: () => undefined, retryDelayMs: 1,
      authorize: async () => true,
      onUnrecorded: (_peer, _doc, reason) => unrecorded.push(reason),
    })
    recordFault({ peerId: 'p', documentId: 'd', data: change().message })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(unrecorded.sort()).toEqual(['authorize-fault', 'record-fault'])

    const busy: string[] = []
    const never = new Promise<boolean>(() => undefined)
    const crowded = buildFencedChangeForwarder({
      pool: pool([]), onRecorded: () => undefined, log: () => undefined,
      authorize: () => never, onUnrecorded: (_peer, _doc, reason) => busy.push(reason),
    })
    for (let index = 0; index <= FENCED_RECORD_CONCURRENCY; index += 1) crowded({ peerId: `p${index}`, documentId: 'd', data: change().message })
    expect(busy).toEqual(['busy'])
  })

  it(' a document gone inside the record (reaped base, re-marked fence row) records nothing and makes the writer RECONNECT', async () => {
    for (const missing of ['allow-list', 'fenced-row'] as const) {
      const unrecorded: string[] = []
      const inTransaction: string[] = []
      const racing = {
        // The first read, outside the transaction: still static.
        query: async () => ({ rows: [{ landscape_id: 'l', version_id: 'v', kind: 'superseded-object-base' }], rowCount: 1 }),
        connect: async () => ({
          query: async (sql: string) => {
            inTransaction.push(sql.trim())
            const gone = (missing === 'allow-list' && sql.includes('FOR KEY SHARE'))
              || (missing === 'fenced-row' && sql.includes('read_model_fenced_documents') && sql.includes('FOR UPDATE'))
            return gone ? { rows: [], rowCount: 0 } : { rows: [{ '?column?': 1 }], rowCount: 1 }
          },
          release: () => undefined,
        }),
      } as unknown as Pool
      const forward = buildFencedChangeForwarder({
        pool: racing, onRecorded: () => { throw new Error('nothing is recorded') }, log: () => undefined, retryDelayMs: 1,
        authorize: async () => true,
        onUnrecorded: (_peer, _doc, reason) => unrecorded.push(reason),
      })
      forward({ peerId: 'p', documentId: 'd', data: change().message })
      await flush()
      expect(unrecorded, missing).toEqual(['gone'])
      expect(inTransaction.at(-1), `${missing}: rolled back`).toBe('ROLLBACK')
      expect(inTransaction.filter((sql) => sql.startsWith('INSERT INTO read_model_fenced_changes') || sql.startsWith('UPDATE')),
        `${missing}: no change written, no revision moved`).toEqual([])
    }
  })

  it('(QA10) an onUnrecorded that THROWS on a gone record is contained: logged as forward_reconnect_failed, no unhandled rejection', async () => {
    const events: string[] = []
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => { rejections.push(reason) }
    process.on('unhandledRejection', onRejection)
    try {
      const gonePool = {
        query: async () => ({ rows: [{ landscape_id: 'l', version_id: 'v', kind: 'superseded-object-base' }], rowCount: 1 }),
        connect: async () => ({
          query: async (sql: string) => (sql.includes('FOR KEY SHARE') ? { rows: [], rowCount: 0 } : { rows: [{ '?column?': 1 }], rowCount: 1 }),
          release: () => undefined,
        }),
      } as unknown as Pool
      const reasons: string[] = []
      const forward = buildFencedChangeForwarder({
        pool: gonePool, onRecorded: () => undefined, retryDelayMs: 1,
        log: (entry) => events.push(String(entry.event)),
        authorize: async () => true,
        onUnrecorded: (_peer, _doc, reason) => { reasons.push(reason); throw new Error('reconnect blew up') },
      })
      forward({ peerId: 'p', documentId: 'd', data: change().message })
      await flush()
      await new Promise((resolve) => setImmediate(resolve))
      expect(reasons, 'called once, for gone, never re-entered as a fault').toEqual(['gone'])
      expect(events).toContain('sync.baseline_fence.forward_reconnect_failed')
      expect(rejections, 'no unhandled rejection escapes the forwarder').toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })

  it(' a fence-dropped write on a document the database no longer lists is LOGGED, throttled per document, and records nothing', async () => {
    const logged: Array<Record<string, unknown>> = []
    const unrecorded: string[] = []
    let connected = 0
    const unlisted = {
      // The first read finds no allow-list row: a reaped superseded base.
      query: async () => ({ rows: [], rowCount: 0 }),
      connect: async () => { connected += 1; throw new Error('no transaction for an unlisted document') },
    } as unknown as Pool
    const forward = buildFencedChangeForwarder({
      pool: unlisted, onRecorded: () => { throw new Error('nothing is recorded') }, log: (line) => logged.push(line), retryDelayMs: 1,
      authorize: async () => true,
      onUnrecorded: (_peer, _doc, reason) => unrecorded.push(reason),
    })
    forward({ peerId: 'p', documentId: 'reaped-a', data: change().message })
    forward({ peerId: 'p', documentId: 'reaped-a', data: change().message })
    forward({ peerId: 'r', documentId: 'reaped-a', data: change().message })
    forward({ peerId: 'q', documentId: 'reaped-b', data: change().message })
    await flush()
    const lines = logged.filter((line) => line.event === 'sync.baseline_fence.forward_unlisted')
    expect(lines.map((line) => [line.documentId, line.peerId]), 'one line per document per minute, whatever the peer').toEqual([['reaped-a', 'p'], ['reaped-b', 'q']])
    expect(lines[0]!.changes, 'how many changes the fence dropped').toBeGreaterThan(0)
    expect(unrecorded, 'no reconnect: the next session would find it unlisted again').toEqual([])
    expect(connected, 'no transaction opened').toBe(0)
  })

  it('an unauthorised peer records nothing', async () => {
    const calls: string[] = []
    const forward = buildFencedChangeForwarder({ pool: pool(calls), authorize: async () => false, onRecorded: () => undefined, log: () => undefined })
    forward({ peerId: 'p', documentId: 'd', data: change().message })
    await flush()
    expect(calls).toEqual([])
  })

  it('changes the server copy already holds are not offered to the record; the others are', async () => {
    const { baseline, writer, message } = change()
    const allCalls: string[] = []
    const holdingAll = buildFencedChangeForwarder({
      pool: pool(allCalls), authorize: async () => true, onRecorded: () => undefined,
      log: () => undefined, serverDoc: () => writer,
    })
    holdingAll({ peerId: 'holds-all', documentId: 'd', data: message })
    const baselineCalls: string[] = []
    const holdingBaseline = buildFencedChangeForwarder({
      pool: pool(baselineCalls), authorize: async () => true, onRecorded: () => undefined,
      log: () => undefined, serverDoc: () => baseline,
    })
    holdingBaseline({ peerId: 'holds-baseline', documentId: 'd', data: message })
    await flush()
    expect(allCalls, 'nothing to record for a server that holds every change').toEqual([])
    expect(baselineCalls.length, 'the rename is offered to the record for one holding the baseline').toBeGreaterThan(0)
  })

  it('kinds: object-base, connection-base and registry forward; decision-record-base and writable kinds do not', () => {
    expect(['object-base', 'connection-base', 'registry'].every(isForwardableFencedKind)).toBe(true)
    expect(['decision-record-base', 'registry-shard', 'diagram', 'root'].some(isForwardableFencedKind)).toBe(false)
  })
})
