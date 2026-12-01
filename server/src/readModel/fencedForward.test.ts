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

/** T-SUM-1 milestone D: the pure half of the fenced-change forwarding. */

import { describe, expect, it } from 'vitest'
import * as A from '@automerge/automerge'
import type { Pool } from 'pg'

import {
  FENCED_MESSAGE_BYTES_CAP,
  FENCED_RECORD_CONCURRENCY,
  applyEntityDelta,
  buildFencedChangeForwarder,
  buildFencedShadow,
  mergeWriterDelta,
  causalOrder,
  decodeFencedChanges,
  fencedBaselineDeletions,
  fencedRegistrySource,
  isForwardableFencedKind,
  planFencedCollectionForward,
} from './fencedForward.js'

type Obj = { id: string; name: string; description?: string }
type Objects = { objects: Record<string, Obj> }
type Registry = { diagrams: Record<string, Record<string, unknown>> }

function sync(from: A.Doc<unknown>, to: A.Doc<unknown>): Uint8Array[] {
  // What the writer's first sync message carries to a server holding `to`.
  let writer = A.initSyncState()
  let server = A.initSyncState()
  let serverDoc = to
  for (let round = 0; round < 6; round += 1) {
    const [nextWriter, message] = A.generateSyncMessage(from, writer)
    writer = nextWriter
    if (message) {
      const changes = A.decodeSyncMessage(message).changes
      if (changes.length) return changes
      ;[serverDoc, server] = A.receiveSyncMessage(serverDoc, server, message)
    }
    const [nextServer, reply] = A.generateSyncMessage(serverDoc, server)
    server = nextServer
    if (reply) [from, writer] = A.receiveSyncMessage(from, writer, reply)
  }
  return []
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
