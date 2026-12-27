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

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { C4Object, Connection, DecisionRecord, Domain, Flow, Group, Tag } from '../../types'
import { createMemoryKvStore } from '../modelQuery/kvStore'
import {
  PendingEntityIntents,
  deepEqualPlain,
  entityIntentTabId,
  flushEntityIntentPersistence,
  forgetIntentsOnceDurable,
  hydrateEntityIntents,
  heldByLiveTabs,
  liveEntityIntentTabs,
  withoutLiveTabsHolds,
  TAB_ALIVE_LOCK_PREFIX,
  isEntityPlannerKind,
  mergeChangedFields,
  pendingEntityIntents,
  persistEntityIntents,
  noteCarriedOverride,
  planCarriedUpsert,
  connectionEndState,
  groupIdsAfterReplay,
  planEntityIntentReplay,
  planSmallCollectionIntentReplay,
  splitResidentPlannableIntents,
  type EntityIntentReplayInput,
  type SerializedEntityIntent,
} from './entityIntents'
import { PendingEntityIntents as EntityIntentsV4 } from './entityIntentsV4.testkit'

const WS = 'landscape-1::version-1'

function obj(id: string, name: string, extra: Partial<C4Object> = {}): C4Object {
  return { id, name, type: 'system', description: '', ...extra } as C4Object
}

/** The same, journaled as a small collection: those keep the v4 stages. */
function grp(id: string, name: string, extra: Partial<C4Object> = {}): Group {
  return obj(id, name, extra) as unknown as Group
}

/** Those records, as the object planner reads them. */
function asEntities(intents: readonly SerializedEntityIntent[]): SerializedEntityIntent[] {
  return intents.map((intent) => ({ ...intent, kind: intent.kind === 'domain' ? 'connection' : 'object' }) as SerializedEntityIntent)
}

function conn(id: string, label: string): Connection {
  return { id, fromId: 'a', toId: 'b', type: 'solid', label } as Connection
}

/** The upsert snapshot's name, for object intents (Connection has no name). */
function upsertName(intent: SerializedEntityIntent): string | undefined {
  return intent.op === 'upsert' ? (intent.snapshot as C4Object).name : undefined
}

const emptyReplayState: Omit<EntityIntentReplayInput, 'intents'> = {
  currentObjects: new Map<string, C4Object>(),
  currentConnections: new Map<string, Connection>(),
  objectBatchIds: new Set<string>(),
  connectionBatchIds: new Set<string>(), currentGroupIds: new Set(),
  deletedObjectIds: new Set<string>(),
  deletedConnectionIds: new Set<string>(),
}

// A journal that forgets an intent before the edit is durable is the defect this
// module exists to close, so most of these tests are about WHEN entries die.
describe('PendingEntityIntents — what the user typed', () => {
  it('a field whose value is equal but a new reference is not one the user typed (QA mutant M10)', () => {
    const journal = new PendingEntityIntents()
    const before = { ...grp('o1', 'v1'), tags: ['a', 'b'] }
    const after = { ...before, name: 'typed', tags: ['a', 'b'] }
    journal.recordUpsert(WS, 'group', 'o1', after as never, before as never)
    journal.noteTyped(WS, 'group', 'o1', before)
    expect(journal.pending(WS)[0]?.typed).toEqual(['name'])
  })
})

describe('PendingEntityIntents — latest-wins journal', () => {
  it('keeps one entry per kind:id, latest op wins in both directions', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'v1'))
    journal.recordDelete(WS, 'group', 'o1')
    expect(journal.pending(WS)).toHaveLength(1)
    expect(journal.pending(WS)[0].op).toBe('delete')

    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'v2'))
    expect(journal.pending(WS)).toHaveLength(1)
    const only = journal.pending(WS)[0]
    expect(only.op).toBe('upsert')
    expect(upsertName(only)).toBe('v2')
  })

  it('acknowledge respects the captured revision: an edit landing mid-flush survives', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'v1'))
    const captured = journal.revisionNow
    // The user keeps typing while the durable write is in flight.
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'v2'))
    journal.acknowledge(WS, 'group', ['o1'], captured)
    expect(journal.pending(WS)).toHaveLength(1)
    expect(journal.pending(WS)[0].revision).toBeGreaterThan(captured)
  })

  it('acknowledge is scoped by kind and by id', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'x', grp('x', 'o'))
    journal.recordUpsert(WS, 'domain', 'x', conn('x', 'c') as unknown as Domain)
    journal.acknowledge(WS, 'group', ['x'], journal.revisionNow)
    expect(journal.pending(WS)).toHaveLength(1)
    expect(journal.pending(WS)[0].kind).toBe('domain')
  })

  it('markWritten stamps only intents at or below the captured revision', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'v1'))
    journal.recordUpsert(WS, 'group', 'o2', grp('o2', 'v1'))
    const captured = journal.revisionNow
    journal.recordUpsert(WS, 'group', 'o2', grp('o2', 'v2')) // re-edit mid-flight
    journal.markWritten(WS, 'group', ['o1', 'o2'], captured, 'batch-A')
    const byId = new Map(journal.pending(WS).map((entry) => [entry.id, entry]))
    expect(byId.get('o1')?.writtenInBatchId).toBe('batch-A')
    // o2's live intent is the NEWER edit, which batch-A did not express.
    expect(byId.get('o2')?.writtenInBatchId).toBeUndefined()
  })

  it('is workspace-partitioned', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'a'))
    journal.recordUpsert('other::ws', 'group', 'o1', grp('o1', 'b'))
    journal.acknowledge(WS, 'group', ['o1'], journal.revisionNow)
    expect(journal.hasPending(WS)).toBe(false)
    expect(journal.hasPending('other::ws')).toBe(true)
  })

  it('serialize strips undefined from snapshot AND baseline, and never shares the live ref', () => {
    const journal = new PendingEntityIntents()
    const live = grp('o1', 'named', { parentId: undefined })
    const baseline = grp('o1', 'before', { parentId: undefined })
    journal.recordUpsert(WS, 'group', 'o1', live, baseline)
    const [entry] = journal.serialize(WS)
    expect(entry.op).toBe('upsert')
    if (entry.op !== 'upsert') throw new Error('unreachable')
    expect('parentId' in entry.snapshot).toBe(false)
    expect(entry.baseline && 'parentId' in entry.baseline).toBe(false)
    expect(entry.snapshot).not.toBe(live)
    expect(entry.baseline).not.toBe(baseline)
  })

  it('hydrate never clobbers a NEWER in-memory intent, and the revision counter continues past disk', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'stale-disk'))
    const disk = journal.serialize(WS)

    const fresh = new PendingEntityIntents()
    // Simulate a live session that re-edited before hydration finished.
    fresh.hydrate(WS, disk)
    fresh.recordUpsert(WS, 'group', 'o1', grp('o1', 'newer-live'))
    fresh.hydrate(WS, disk)
    const [only] = fresh.pending(WS)
    expect(upsertName(only)).toBe('newer-live')
    // A fresh record after hydrate must not reuse a revision the disk already
    // spent — otherwise an old ack could kill a new intent.
    expect(only.revision).toBeGreaterThan(disk[0].revision)
  })

  it('hydrate merges cross-tab entries by wall clock, not by incomparable revisions', () => {
    const journal = new PendingEntityIntents()
    const older: SerializedEntityIntent = {
      workspaceKey: WS, revision: 900, recordedAt: 1_000,
      kind: 'group', op: 'upsert', id: 'o1', snapshot: grp('o1', 'older-high-revision'),
    }
    const newer: SerializedEntityIntent = {
      workspaceKey: WS, revision: 3, recordedAt: 2_000,
      kind: 'group', op: 'upsert', id: 'o1', snapshot: grp('o1', 'newer-low-revision'),
    }
    journal.hydrate(WS, [older])
    journal.hydrate(WS, [newer])
    const [only] = journal.pending(WS)
    expect(upsertName(only)).toBe('newer-low-revision')
  })

  it('hydrate ignores entries from another workspace', () => {
    const journal = new PendingEntityIntents()
    const foreign = [{
      workspaceKey: 'other::ws', revision: 7, recordedAt: 1,
      kind: 'group', op: 'delete', id: 'o1',
    } satisfies SerializedEntityIntent]
    journal.hydrate(WS, foreign)
    expect(journal.hasPending(WS)).toBe(false)
  })
})

// SENT: the carrier's local flush happened, the server has not said so. These
// pin when a SENT entry dies, comes back, or is never there at all.
describe('PendingEntityIntents — the SENT stage', () => {
  const V1 = 'default/V1'
  const V2 = 'default/V2'
  const shard = { documentId: 'shard-1', heads: ['h1'] }
  const doc = { documentId: 'doc-1', heads: ['h2'] }

  it('markSent takes the intent out of everything a boot replays or counts, and keeps it on disk', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'diagram', 'd1', { id: 'd1', name: 'New' } as never)
    expect(journal.markSent(WS, 'diagram', ['d1'], journal.revisionNow, { workspace: V1, carriers: [shard] })).toBe(1)
    expect(journal.pending(WS)).toEqual([])
    expect(journal.hasPending(WS)).toBe(false)
    expect(journal.pendingCount(WS)).toBe(0)
    expect(journal.has(WS, 'diagram', 'd1')).toBe(false)
    expect(journal.sentCount(WS)).toBe(1)
    const [onDisk] = journal.serialize(WS)
    expect(onDisk.sent).toEqual({ workspace: V1, carriers: [shard] })

    const reloaded = new PendingEntityIntents()
    reloaded.hydrate(WS, journal.serialize(WS))
    expect(reloaded.pending(WS)).toEqual([])
    expect(reloaded.sentCount(WS)).toBe(1)
  })

  it('markSent respects the captured revision: an edit recorded during the flush stays PENDING', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'v1'))
    const captured = journal.revisionNow
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'v2'))
    expect(journal.markSent(WS, 'group', ['o1'], captured, { workspace: V1, carriers: [shard] })).toBe(0)
    expect(upsertName(journal.pending(WS)[0])).toBe('v2')
    expect(journal.sentCount(WS)).toBe(0)
  })

  it('a new record of the key supersedes its SENT entry', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'v1'), grp('o1', 'v0'))
    journal.markSent(WS, 'group', ['o1'], journal.revisionNow, { workspace: V1, carriers: [shard] })
    journal.recordDelete(WS, 'group', 'o1')
    expect(journal.sentCount(WS)).toBe(0)
    expect(journal.pending(WS).map((intent) => intent.op)).toEqual(['delete'])
  })

  it('a baselined edit over a SENT creation keeps its baseline and owes the creation (createIfAbsent)', () => {
    // The object capture reseeds its baseline at the flush, so the edit after
    // the creation's flush arrives baselined. As a bare patch, a repoint would
    // replay a patch for an entity the new version never had. Dropping the
    // baseline instead turned ordinary crash replays into whole-value writes.
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'created'))
    journal.markSent(WS, 'group', ['o1'], journal.revisionNow, { workspace: V1, carriers: [shard] })
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'renamed'), grp('o1', 'created'))
    const [only] = journal.pending(WS)
    expect(only.op === 'upsert' && only.baseline && upsertName({ ...only, snapshot: only.baseline } as never)).toBe('created')
    expect(only.createIfAbsent).toBe(true)
    expect(upsertName(only)).toBe('renamed')
    // The flag survives a further re-record while still unconfirmed…
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'again'), grp('o1', 'created'))
    expect(journal.pending(WS)[0].createIfAbsent).toBe(true)
    // …and a SENT EDIT does not make later edits owe a creation.
    journal.recordUpsert(WS, 'group', 'o2', grp('o2', 'b'), grp('o2', 'a'))
    journal.markSent(WS, 'group', ['o2'], journal.revisionNow, { workspace: V1, carriers: [shard] })
    journal.recordUpsert(WS, 'group', 'o2', grp('o2', 'c'), grp('o2', 'b'))
    const o2 = journal.pending(WS).find((intent) => intent.id === 'o2')!
    expect(o2.createIfAbsent).toBeUndefined()
  })

  it('a release round releases only what was marked BEFORE it asked', () => {
    // Reviewer lens: B marked SENT at newer heads during the round must not be
    // released by the answer about the older heads.
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'a', grp('a', 'x'))
    journal.markSent(WS, 'group', ['a'], journal.revisionNow, { workspace: V1, carriers: [{ documentId: 'D', heads: ['h1'] }] })
    const askedThrough = journal.sentSequenceNow
    expect(journal.sentCarriers(WS, V1, askedThrough)).toEqual([{ documentId: 'D', heads: ['h1'] }])
    journal.recordUpsert(WS, 'group', 'b', grp('b', 'y'))
    journal.markSent(WS, 'group', ['b'], journal.revisionNow, { workspace: V1, carriers: [{ documentId: 'D', heads: ['h2'] }] })
    expect(journal.releaseSent(WS, V1, () => true, askedThrough)).toBe(1)
    expect(journal.sentCarriers(WS, V1)).toEqual([{ documentId: 'D', heads: ['h2'] }])
    // A hydrated SENT intent was marked in an earlier page: before any ask.
    const reloaded = new PendingEntityIntents()
    reloaded.hydrate(WS, journal.serialize(WS))
    expect(reloaded.releaseSent(WS, V1, () => true, 0)).toBe(1)
  })

  it('a SENT intent tagged null is releasable in whatever workspace the session names', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'x'))
    journal.markSent(WS, 'group', ['o1'], journal.revisionNow, { workspace: null, carriers: [shard] })
    expect(journal.sentCarriers(WS, V2)).toEqual([shard])
    expect(journal.releaseSent(WS, V2, () => false)).toBe(0)
    expect(journal.releaseSent(WS, V2, () => true)).toBe(1)
  })

  it('pendingCreation and pendingOp see a SENT entry; has() does not', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'diagram', 'd1', { id: 'd1' } as never)
    journal.recordDelete(WS, 'group', 'g1')
    journal.markSent(WS, 'diagram', ['d1'], journal.revisionNow, { workspace: V1, carriers: [shard] })
    journal.markSent(WS, 'group', ['g1'], journal.revisionNow, { workspace: V1, carriers: [shard] })
    expect(journal.pendingCreation(WS, 'diagram', 'd1')).toBe(true)
    expect(journal.pendingOp(WS, 'diagram', 'd1')).toBe('upsert')
    expect(journal.pendingOp(WS, 'group', 'g1')).toBe('delete')
    expect(journal.has(WS, 'diagram', 'd1')).toBe(false)
  })

  it('acknowledge removes a SENT entry too: a create-then-delete must not come back on a repoint', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'diagram', 'd1', { id: 'd1' } as never)
    journal.markSent(WS, 'diagram', ['d1'], journal.revisionNow, { workspace: V1, carriers: [shard] })
    journal.acknowledge(WS, 'diagram', ['d1'], journal.revisionNow)
    expect(journal.sentCount(WS)).toBe(0)
    expect(journal.requeueSent(WS, V2)).toEqual([])
    expect(journal.pending(WS)).toEqual([])
  })

  it('releaseSent needs every carrier durable, and only for the workspace asked about', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'diagram', 'd1', { id: 'd1' } as never)
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'x'))
    journal.recordUpsert(WS, 'group', 'o2', grp('o2', 'y'))
    const through = journal.revisionNow
    journal.markSent(WS, 'diagram', ['d1'], through, { workspace: V1, carriers: [shard, doc] })
    journal.markSent(WS, 'group', ['o1'], through, { workspace: V1, carriers: [shard] })
    journal.markSent(WS, 'group', ['o2'], through, { workspace: V2, carriers: [shard] })
    expect(journal.sentCarriers(WS, V1)).toEqual([shard, doc])

    const durable = (carrier: { documentId: string }) => carrier.documentId === 'shard-1'
    expect(journal.releaseSent(WS, V1, durable)).toBe(1)
    // o1 is gone, d1 still waits for its DiagramDoc, o2 belongs to V2.
    expect(journal.sentCount(WS)).toBe(2)
    expect(journal.releaseSent(WS, V1, () => true)).toBe(1)
    expect(journal.releaseSent(WS, V2, () => true)).toBe(1)
    expect(journal.sentCount(WS)).toBe(0)
  })

  it('sentCarriers asks once per document, with its LATEST capture', () => {
    // The endpoint refuses a repeated id, and the union of every capture would
    // grow with the journal; the latest descends from the earlier ones.
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'a'))
    journal.markSent(WS, 'group', ['o1'], journal.revisionNow, { workspace: V1, carriers: [{ documentId: 'shard-1', heads: ['early'] }] })
    journal.recordUpsert(WS, 'group', 'o2', grp('o2', 'b'))
    journal.markSent(WS, 'group', ['o2'], journal.revisionNow, { workspace: V1, carriers: [{ documentId: 'shard-1', heads: ['late'] }] })
    expect(journal.sentCarriers(WS, V1)).toEqual([{ documentId: 'shard-1', heads: ['late'] }])
  })

  it('requeueSent also takes back what was WRITTEN into another version and not marked SENT yet', () => {
    const journal = new PendingEntityIntents()
    for (const [id, workspace] of [['there', V1], ['here', V2], ['unknown', null]] as const) {
      journal.recordUpsert(WS, 'group', id, grp(id, 'late'))
      journal.markWritten(WS, 'group', [id], journal.revisionNow, `batch-${id}`, workspace)
    }
    journal.recordUpsert(WS, 'group', 'unwritten', grp('unwritten', 'late'))
    expect(journal.requeueSent(WS, V2)).toEqual(['group:there'])
    const byId = new Map(journal.pending(WS).map((intent) => [intent.id, intent]))
    expect(byId.get('there')).toMatchObject({ carried: true })
    expect(byId.get('there')?.writtenInBatchId).toBeUndefined()
    expect(byId.get('there')?.writtenInWorkspace).toBeUndefined()
    expect(byId.get('here')?.writtenInBatchId).toBe('batch-here')
    expect(byId.get('unknown')?.writtenInBatchId).toBe('batch-unknown')
    expect(byId.get('unwritten')?.carried).toBeUndefined()
  })

  it('requeueSent puts ANOTHER workspace\'s SENT intents back, fresh revision, no batch stamp', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'offline'))
    journal.markWritten(WS, 'group', ['o1'], journal.revisionNow, 'batch-in-V1')
    journal.recordUpsert(WS, 'group', 'o2', grp('o2', 'here'))
    journal.recordUpsert(WS, 'group', 'o3', grp('o3', 'unknown'))
    const through = journal.revisionNow
    journal.markSent(WS, 'group', ['o1'], through, { workspace: V1, carriers: [shard] })
    journal.markSent(WS, 'group', ['o2'], through, { workspace: V2, carriers: [shard] })
    journal.markSent(WS, 'group', ['o3'], through, { workspace: null, carriers: [shard] })
    const before = journal.revisionNow

    expect(journal.requeueSent(WS, V2)).toEqual(['group:o1'])
    const [requeued] = journal.pending(WS)
    expect(requeued.id).toBe('o1')
    expect(requeued.sent).toBeUndefined()
    expect(requeued.writtenInBatchId).toBeUndefined()
    expect(requeued.carried, 'a requeued intent replays conflict-averse').toBe(true)
    expect(requeued.revision).toBeGreaterThan(before)
    // An ack captured before the requeue cannot retire it.
    journal.acknowledge(WS, 'group', ['o1'], before)
    expect(journal.pending(WS)).toHaveLength(1)
    // V2's own and the unnamed one stay SENT.
    expect(journal.sentCount(WS)).toBe(2)
  })

  it('the static-plane reaper: requeueSentCarriedBy puts back exactly the SENT intents a REAPED document carries, carried, fresh revision, its batch stamp KEPT', () => {
    const journal = new PendingEntityIntents()
    const reapedHead = { documentId: 'reaped-head', heads: ['h1'] }
    const liveHead = { documentId: 'live-head', heads: ['h2'] }
    journal.recordUpsert(WS, 'group', 'o1', grp('o1', 'offline at N-4'))
    journal.markWritten(WS, 'group', ['o1'], journal.revisionNow, 'batch-in-the-reaped-head')
    journal.recordUpsert(WS, 'group', 'o2', grp('o2', 'in the live head'))
    journal.recordUpsert(WS, 'group', 'o3', grp('o3', 'both'))
    journal.recordDelete(WS, 'domain', 'c1')
    const through = journal.revisionNow
    journal.markSent(WS, 'group', ['o1'], through, { workspace: V1, carriers: [reapedHead] })
    journal.markSent(WS, 'group', ['o2'], through, { workspace: V1, carriers: [liveHead] })
    journal.markSent(WS, 'group', ['o3'], through, { workspace: V1, carriers: [liveHead, reapedHead] })
    journal.markSent(WS, 'domain', ['c1'], through, { workspace: V1, carriers: [reapedHead] })
    const before = journal.revisionNow

    expect(journal.requeueSentCarriedBy(WS, new Set())).toEqual([])
    expect(journal.requeueSentCarriedBy(WS, new Set(['reaped-head'])).sort())
      .toEqual(['domain:c1', 'group:o1', 'group:o3'])
    const pending = journal.pending(WS)
    expect(pending.map((intent) => intent.id).sort()).toEqual(['c1', 'o1', 'o3'])
    expect(pending.find((intent) => intent.id === 'o1')?.writtenInBatchId,
      'the batch of THIS workspace is the replay\'s landed witness').toBe('batch-in-the-reaped-head')
    for (const intent of pending) {
      expect(intent.sent).toBeUndefined()
      expect(intent.carried, 'replayed conflict-averse: a later edit of another user wins (the field-merge rule)').toBe(true)
      expect(intent.revision).toBeGreaterThan(before)
    }
    expect(pending.find((intent) => intent.id === 'c1')?.op, 'a deletion stays a deletion').toBe('delete')
    // The intent the live head carries stays SENT, waiting for its proof.
    expect(journal.sentCount(WS)).toBe(1)
    expect(journal.sentCarriers(WS, V1)).toEqual([liveHead])
    // Another workspace's journal is untouched.
    expect(journal.requeueSentCarriedBy('another-workspace', new Set(['reaped-head']))).toEqual([])
  })

  it('hydration keeps a key in one stage, newest wins, and a malformed mark falls back to PENDING', () => {
    const journal = new PendingEntityIntents()
    const base = { workspaceKey: WS, kind: 'group' as const, op: 'upsert' as const }
    journal.hydrate(WS, [
      { ...base, id: 'o1', revision: 1, recordedAt: 100, snapshot: grp('o1', 'old'), sent: { workspace: V1, carriers: [shard] } },
      { ...base, id: 'o1', revision: 2, recordedAt: 200, snapshot: grp('o1', 'new') },
      { ...base, id: 'o2', revision: 3, recordedAt: 300, snapshot: grp('o2', 'bad'), sent: { workspace: 7, carriers: 'x' } as never },
    ])
    expect(journal.sentCount(WS)).toBe(0)
    expect(journal.pending(WS).map((intent) => upsertName(intent))).toEqual(['new', 'bad'])
    journal.hydrate(WS, [
      { ...base, id: 'o1', revision: 4, recordedAt: 400, snapshot: grp('o1', 'newest-sent'), sent: { workspace: V1, carriers: [shard] } },
    ])
    expect(journal.sentCount(WS)).toBe(1)
    expect(journal.pending(WS).map((intent) => intent.id)).toEqual(['o2'])
  })

  it('a SENT intent survives a reload through the per-tab persistence', async () => {
    const store = createMemoryKvStore()
    const ws = `${WS}:sent-reload`
    pendingEntityIntents.recordUpsert(ws, 'diagram', 'dR', { id: 'dR' } as never)
    pendingEntityIntents.markSent(ws, 'diagram', ['dR'], pendingEntityIntents.revisionNow, { workspace: V1, carriers: [shard] })
    await persistEntityIntents(store, ws)
    expect(await store.get(`pending-entity-intents:v5:tab:${entityIntentTabId}`)).toHaveLength(1)
    // Same module (the reload adopts its own previous key): the SENT entry is
    // still there, still SENT, and requeueable.
    await hydrateEntityIntents(store, ws)
    expect(pendingEntityIntents.sentCount(ws)).toBe(1)
    expect(pendingEntityIntents.requeueSent(ws, V2)).toEqual(['diagram:dR'])
    pendingEntityIntents.acknowledge(ws, 'diagram', ['dR'], pendingEntityIntents.revisionNow)
    await flushEntityIntentPersistence(store, ws)
  })
})

// A CARRIED intent may have reached the old version before the fork copied it:
// where the new version differs from what the user saw, the new version wins.
// what the user TYPED there is offered back, never dropped,
// whether the old version received it or not; it no longer overwrites.
describe('what the old version never received: kept out where the new version differs, offered back', () => {
  const WS = 'default/current'
  const object = (name: string, description = 'd') => ({ id: 'o', type: 'system', name, description }) as unknown as C4Object & Group
  const plan = (journal: PendingEntityIntents, current: C4Object | undefined, deleted: string[] = [], answered: string[] = []) => {
    journal.requeueSent(WS, 'default/V2', (workspace) => answered.includes(workspace))
    return planEntityIntentReplay({
      intents: asEntities(journal.pending(WS)), currentObjects: new Map(current ? [['o', current]] : []), currentConnections: new Map(),
      deletedObjectIds: new Set(deleted), deletedConnectionIds: new Set(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
    })
  }
  /** What the plan keeps out of the new version, by field: `[mine, theirs]`. */
  const offered = (p: ReturnType<typeof planEntityIntentReplay>) => Object.fromEntries(
    p.overridden.flatMap((finding) => finding.fields.map((f) => [f.field, [f.mine, f.theirs]])),
  )
  /** `edits` in order, over `seen`; those after `'offline'` with no socket. */
  function journalOf(seen: C4Object | undefined, ...edits: Array<C4Object | 'offline'>) {
    let connected = true
    let before = seen
    let n = 0
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => connected)
    for (const edit of edits) {
      if (edit === 'offline') { connected = false; continue }
      const revision = journal.recordUpsert(WS, 'group', 'o', edit, seen)
      journal.noteTyped(WS, 'group', 'o', before)
      journal.markSent(WS, 'group', ['o'], revision, { workspace: 'default/V1', carriers: [{ documentId: 'shard', heads: [`h${++n}`] }] })
      before = edit
    }
    return journal
  }

  it('is kept out where the new version differs, offered back, and only the fields it changed', () => {
    const journal = journalOf(object('seen'), 'offline', object('typed'))
    const p = plan(journal, object('older', 'a colleague’s'))
    expect(p.replayObjects, 'the new version keeps its value').toEqual([])
    expect(offered(p)).toEqual({ name: ['typed', 'older'] })
    expect(p.overridden[0]).toMatchObject({ kind: 'object', id: 'o' })
    expect(p.satisfied.map(({ id }) => id), 'acknowledged once offered').toEqual(['o'])
  })

  it('a typed field the new version still holds at the user\'s baseline is written; another, offered', () => {
    const journal = journalOf(object('seen', 'seen'), 'offline', object('typed', 'typed'))
    const p = plan(journal, object('seen', 'a colleague’s'))
    expect(p.replayObjects).toEqual([object('typed', 'a colleague’s')])
    expect(offered(p)).toEqual({ description: ['typed', 'a colleague’s'] })
  })

  it('a field confirmed long ago, or received from a colleague, is not one the user typed', () => {
    // The boot saw `seen`; `confirmed` was released since, so nothing but the
    // boot's baseline remembers it.
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => false)
    const revision = journal.recordUpsert(WS, 'group', 'o', object('confirmed', 'typed'), object('seen', 'seen'))
    journal.noteTyped(WS, 'group', 'o', object('confirmed', 'seen'))
    journal.markSent(WS, 'group', ['o'], revision, { workspace: 'default/V1', carriers: [] })
    const p = plan(journal, object('a colleague’s', 'seen'))
    expect(p.replayObjects).toEqual([object('a colleague’s', 'typed')])
    expect(p.overridden, 'the boot\'s stale name is not offered as typed').toEqual([])
  })

  it('typed just before the cut: offered back whether or not the old version could answer', () => {
    const edit = () => journalOf(object('seen'), object('typed just before the cut'))
    for (const [answered, why] of [[['default/V1'], 'V1 lacks it'], [[], 'nobody could be asked'], [['default/V0'], 'another version answered']] as const) {
      const p = plan(edit(), object('older'), [], [...answered])
      expect(p.replayObjects, why).toEqual([])
      expect(offered(p), why).toEqual({ name: ['typed just before the cut', 'older'] })
    }
  })

  it('a field delivered before the wait is not forced again with a later edit the old version lacks', () => {
    // Renamed while connected and SENT; the release round had not proved it
    // yet when the tab detached, and the description typed then replaced that
    // record. The old version lacks the description, not the name.
    const journal = journalOf(object('seen', 'seen'), object('mine', 'seen'), 'offline', object('mine', 'typed'))
    journal.requeueSent(WS, 'default/V2', (workspace, carrier) => workspace === 'default/V1' && carrier.heads.includes('h2'))
    expect(journal.pending(WS)[0]?.undelivered).toEqual(['description'])
    expect(planEntityIntentReplay({
      intents: asEntities(journal.pending(WS)), currentObjects: new Map([['o', object('a colleague’s', 'seen')]]), currentConnections: new Map(),
      deletedObjectIds: new Set(), deletedConnectionIds: new Set(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
    }).replayObjects).toEqual([object('a colleague’s', 'typed')])
  })

  it('an answer that only says "not durable" proves nothing', () => {
    const journal = journalOf(object('seen'), object('typed just before the cut'))
    journal.requeueSent(WS, 'default/V2', () => false)
    expect(journal.pending(WS)[0]?.undelivered).toBeUndefined()
  })

  it('what was edited before the socket closed, when nobody could be asked, is offered back too', () => {
    const journal = journalOf(object('seen', 'seen'), object('connected', 'seen'), 'offline', object('connected', 'typed'))
    const p = plan(journal, object('a colleague’s', 'older'))
    expect(p.replayObjects).toEqual([])
    expect(offered(p)).toEqual({ name: ['connected', 'a colleague’s'], description: ['typed', 'older'] })
  })

  it('an intent written in the old version but not SENT yet may have synced: conflict-averse', () => {
    const journal = new PendingEntityIntents()
    const revision = journal.recordUpsert(WS, 'group', 'o', object('typed'), object('seen'))
    journal.noteTyped(WS, 'group', 'o', object('seen'))
    journal.markWritten(WS, 'group', ['o'], revision, 'batch', 'default/V1')
    expect(plan(journal, object('older'), [], ['default/V1']).replayObjects).toEqual([])
  })

  it('detached from the old version: a field not written yet is one typed offline, a written one keeps its proof (QA lens, v21)', () => {
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const seen = object('seen', 'seen')
    const r1 = journal.recordUpsert(WS, 'group', 'o', object('written', 'seen'), seen)
    journal.noteTyped(WS, 'group', 'o', seen)
    journal.markWritten(WS, 'group', ['o'], r1, 'b1', 'default/V1')
    // Typed again, still in the write debounce when the frame arrives.
    journal.recordUpsert(WS, 'group', 'o', object('written', 'debounced'), seen)
    journal.noteTyped(WS, 'group', 'o', object('written', 'seen'))
    expect(journal.noteDetached(WS)).toBe(true)
    expect(journal.pending(WS)[0]?.typedOffline).toEqual(['description'])
    expect(journal.noteDetached(WS), 'nothing more to change').toBe(false)
    journal.markWritten(WS, 'group', ['o'], journal.revisionNow, 'b2', 'default/V1')
    journal.requeueSent(WS, 'default/V2')
    expect(journal.pending(WS)[0]?.undelivered).toEqual(['description'])
  })

  it('detached: a field typed after the flush being written is not written by it (W05, W06)', () => {
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const seen = object('seen', 'seen')
    const r1 = journal.recordUpsert(WS, 'group', 'o', object('written', 'seen'), seen)
    journal.noteTyped(WS, 'group', 'o', seen)
    journal.recordUpsert(WS, 'group', 'o', object('written', 'later'), seen)
    journal.noteTyped(WS, 'group', 'o', object('written', 'seen'))
    // The flush of r1 lands after r2 was typed.
    journal.markWritten(WS, 'group', ['o'], r1, 'b1', 'default/V1')
    journal.noteDetached(WS)
    expect(journal.pending(WS)[0]?.typedOffline).toEqual(['description'])
  })

  it('noteWritten flags only what was typed through the revision written (W10)', () => {
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const seen = object('seen', 'seen')
    const r1 = journal.recordUpsert(WS, 'group', 'o', object('written', 'seen'), seen)
    journal.noteTyped(WS, 'group', 'o', seen)
    journal.recordUpsert(WS, 'group', 'o', object('written', 'later'), seen)
    journal.noteTyped(WS, 'group', 'o', object('written', 'seen'))
    journal.noteWritten(WS, 'group', ['o'], r1)
    const marks = journal.pending(WS)[0]?.fieldMarks
    expect(marks?.name?.written).toBe(true)
    expect(marks?.description?.written).toBeUndefined()
  })

  it('a reload keeps the carriers of each field: they still decide what is forced (QA V15)', () => {
    const journal = journalOf(object('seen', 'seen'), object('mine', 'seen'))
    const reloaded = new PendingEntityIntents()
    reloaded.trackConnection(() => true)
    reloaded.hydrate(WS, JSON.parse(JSON.stringify(journal.serialize(WS))))
    const [carrier] = reloaded.serialize(WS)[0]?.fieldMarks?.name?.carriers ?? []
    expect(carrier, 'carriers survive').toBeDefined()
    reloaded.requeueSent(WS, 'default/V2', (workspace, c) => workspace === 'default/V1' && c.heads.join() === carrier!.heads.join())
    expect(reloaded.pending(WS)[0]?.undelivered).toEqual(['name'])
  })

  it('detached: a field of a record typed into again keeps the carriers its flush gave it (W03)', () => {
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const seen = object('seen', 'seen')
    const r1 = journal.recordUpsert(WS, 'group', 'o', object('sent', 'seen'), seen)
    journal.noteTyped(WS, 'group', 'o', seen)
    journal.recordUpsert(WS, 'group', 'o', object('sent', 'later'), seen)
    journal.noteTyped(WS, 'group', 'o', object('sent', 'seen'))
    journal.markSent(WS, 'group', ['o'], r1, { workspace: 'default/V1', carriers: [{ documentId: 'shard', heads: ['h1'] }] })
    journal.noteDetached(WS)
    expect(journal.pending(WS)[0]?.typedOffline).toEqual(['description'])
  })

  it('detached: what was written or SENT keeps its proof, across a reload too (W03, W07)', () => {
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const seen = object('seen', 'seen')
    const r1 = journal.recordUpsert(WS, 'group', 'o', object('sent', 'seen'), seen)
    journal.noteTyped(WS, 'group', 'o', seen)
    journal.markSent(WS, 'group', ['o'], r1, { workspace: 'default/V1', carriers: [{ documentId: 'shard', heads: ['h1'] }] })
    const r2 = journal.recordUpsert(WS, 'group', 'o', object('sent', 'written'), seen)
    journal.noteTyped(WS, 'group', 'o', object('sent', 'seen'))
    journal.markWritten(WS, 'group', ['o'], r2, 'b2', 'default/V1')
    // Another record only SENT: its carriers are its proof.
    const p0 = { ...seen, id: 'p' }
    const rp = journal.recordUpsert(WS, 'group', 'p', { ...p0, name: 'sent' }, p0)
    journal.noteTyped(WS, 'group', 'p', p0)
    journal.markSent(WS, 'group', ['p'], rp, { workspace: 'default/V1', carriers: [{ documentId: 'shard', heads: ['h3'] }] })
    const reloaded = new PendingEntityIntents()
    reloaded.trackConnection(() => true)
    reloaded.hydrate(WS, JSON.parse(JSON.stringify(journal.serialize(WS))))
    expect(reloaded.noteDetached(WS)).toBe(false)
    expect(reloaded.serialize(WS).every((intent) => intent.typedOffline === undefined)).toBe(true)
  })

  it('the same edit typed while no server was connected is offered back where the new version differs', () => {
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => false)
    const revision = journal.recordUpsert(WS, 'group', 'o', object('typed'), object('seen'))
    journal.noteTyped(WS, 'group', 'o', object('seen'))
    journal.markWritten(WS, 'group', ['o'], revision, 'batch', 'default/V1')
    const p = plan(journal, object('older'))
    expect(p.replayObjects).toEqual([])
    expect(offered(p)).toEqual({ name: ['typed', 'older'] })
    expect(plan(journalAgain(), object('seen')).replayObjects, 'unchanged there: written').toEqual([object('typed')])
    function journalAgain() {
      const again = new PendingEntityIntents()
      again.trackConnection(() => false)
      const r = again.recordUpsert(WS, 'group', 'o', object('typed'), object('seen'))
      again.noteTyped(WS, 'group', 'o', object('seen'))
      again.markWritten(WS, 'group', ['o'], r, 'batch', 'default/V1')
      return again
    }
  })

  it('typing without a pause: a field a flush SENT while the record was typed into again keeps that flush', () => {
    const journal = new PendingEntityIntents()
    let connected = true
    journal.trackConnection(() => connected)
    const r1 = journal.recordUpsert(WS, 'group', 'o', object('mine', 'seen'), object('seen', 'seen'))
    journal.noteTyped(WS, 'group', 'o', object('seen', 'seen'))
    journal.markWritten(WS, 'group', ['o'], r1, 'b1', 'default/V1')
    // Typed again before the flush of r1 ends: its mark skips the record.
    const r2 = journal.recordUpsert(WS, 'group', 'o', object('mine', 'more'), object('seen', 'seen'))
    journal.noteTyped(WS, 'group', 'o', object('mine', 'seen'))
    expect(journal.markSent(WS, 'group', ['o'], r1, { workspace: 'default/V1', carriers: [{ documentId: 'shard', heads: ['h1'] }] })).toBe(0)
    connected = false
    const r3 = journal.recordUpsert(WS, 'group', 'o', object('mine', 'typed offline'), object('seen', 'seen'))
    journal.noteTyped(WS, 'group', 'o', object('mine', 'more'))
    journal.markSent(WS, 'group', ['o'], r3, { workspace: 'default/V1', carriers: [{ documentId: 'shard', heads: ['h3'] }] })
    expect(r2).toBeLessThan(r3)
    // V1 holds h1 (the rename), lacks h3.
    journal.requeueSent(WS, 'default/V2', (workspace, carrier) => workspace === 'default/V1' && carrier.heads.includes('h3'))
    expect(journal.pending(WS)[0]?.undelivered).toEqual(['description'])
  })

  it('a move that forced nothing leaves nothing for a second move to force (F06)', () => {
    const journal = journalOf(object('seen', 'seen'), object('mine', 'seen'))
    journal.requeueSent(WS, 'default/V2')
    expect(journal.pending(WS)[0]?.undelivered).toBeUndefined()
    journal.markSent(WS, 'group', ['o'], journal.revisionNow, { workspace: 'default/V2', carriers: [] })
    journal.requeueSent(WS, 'default/V3', () => true)
    expect(journal.pending(WS)[0]?.undelivered).toBeUndefined()
  })

  it('a field typed again is judged by the flush that SENT its new value (F08, F10)', () => {
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const seen = object('seen', 'seen')
    const r1 = journal.recordUpsert(WS, 'group', 'o', object('first', 'seen'), seen)
    journal.noteTyped(WS, 'group', 'o', seen)
    // Typed again before the flush of r1 ends: `name` again, and `description`.
    const r2 = journal.recordUpsert(WS, 'group', 'o', object('second', 'typed'), seen)
    journal.noteTyped(WS, 'group', 'o', object('first', 'seen'))
    journal.markSent(WS, 'group', ['o'], r1, { workspace: 'default/V1', carriers: [{ documentId: 'shard', heads: ['h1'] }] })
    journal.markSent(WS, 'group', ['o'], r2, { workspace: 'default/V1', carriers: [{ documentId: 'shard', heads: ['h2'] }] })
    // V1 holds h1, lacks h2: both fields typed in r2 did not arrive.
    journal.requeueSent(WS, 'default/V2', (workspace, carrier) => workspace === 'default/V1' && carrier.heads.includes('h2'))
    expect(journal.pending(WS)[0]?.undelivered?.sort()).toEqual(['description', 'name'])
  })

  it('a field typed again after its first value was SENT is judged by its new flush (F08)', () => {
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const seen = object('seen', 'seen')
    const r1 = journal.recordUpsert(WS, 'group', 'o', object('first', 'seen'), seen)
    journal.noteTyped(WS, 'group', 'o', seen)
    journal.markSent(WS, 'group', ['o'], r1, { workspace: 'default/V1', carriers: [{ documentId: 'shard', heads: ['h1'] }] })
    const r2 = journal.recordUpsert(WS, 'group', 'o', object('second', 'seen'), seen)
    journal.noteTyped(WS, 'group', 'o', object('first', 'seen'))
    journal.markSent(WS, 'group', ['o'], r2, { workspace: 'default/V1', carriers: [{ documentId: 'shard', heads: ['h2'] }] })
    journal.requeueSent(WS, 'default/V2', (workspace, carrier) => workspace === 'default/V1' && carrier.heads.includes('h2'))
    expect(journal.pending(WS)[0]?.undelivered).toEqual(['name'])
  })

  it('a second move forces only what the first one forced and the new version lacks again (review I-a)', () => {
    const journal = journalOf(object('seen', 'seen'), object('mine', 'seen'), 'offline', object('mine', 'typed'))
    journal.requeueSent(WS, 'default/V2', (workspace, carrier) => workspace === 'default/V1' && carrier.heads.includes('h2'))
    expect(journal.pending(WS)[0]?.typed).toEqual(['description'])
    journal.markSent(WS, 'group', ['o'], journal.revisionNow, { workspace: 'default/V2', carriers: [{ documentId: 'shard2', heads: ['v2'] }] })
    journal.noteConnected(WS, 'default/V2')
    journal.requeueSent(WS, 'default/V3', (workspace) => workspace === 'default/V2')
    expect(journal.pending(WS)[0]?.undelivered).toEqual(['description'])
  })

  it('a creation the new version already holds otherwise: what was typed offline is offered back', () => {
    const journal = journalOf(undefined, 'offline', object('whole text'))
    const p = plan(journal, object('whole'))
    expect(p.replayObjects).toEqual([])
    expect(offered(p)).toEqual({ name: ['whole text', 'whole'] })
  })

  it('offers the fields of every edit, and one the user emptied', () => {
    const { description: _gone, ...emptied } = object('typed')
    const journal = journalOf(object('seen', 'seen'), 'offline', object('typed', 'seen'), emptied as C4Object)
    const p = plan(journal, object('older', 'older'))
    expect(p.replayObjects).toEqual([])
    expect(offered(p)).toEqual({ name: ['typed', 'older'], description: [undefined, 'older'] })
  })

  it('the new version’s own socket does not make the work it has yet to take an ordinary one', () => {
    const journal = journalOf(object('seen'), 'offline', object('typed'))
    expect(journal.noteConnected(WS, 'default/V2'), 'before the requeue').toBe(false)
    journal.requeueSent(WS, 'default/V2')
    journal.noteConnected(WS, 'default/V2')
    expect(offered(plan(journal, object('older')))).toEqual({ name: ['typed', 'older'] })
  })

  it('a later replay of the same record, for another reason, is conflict-averse', () => {
    const journal = journalOf(object('seen'), 'offline', object('typed'))
    journal.requeueSent(WS, 'default/V2')
    journal.markSent(WS, 'group', ['o'], journal.revisionNow, { workspace: 'default/V2', carriers: [{ documentId: 'D', heads: [] }] })
    journal.requeueSentCarriedBy(WS, new Set(['D']))
    expect(plan(journal, object('a colleague’s')).replayObjects).toEqual([])
  })

  it('adds up the fields of several edits made while connected', () => {
    const journal = journalOf(object('seen', 'seen'), object('typed', 'seen'), object('typed', 'typed'))
    const p = plan(journal, object('older', 'older'), [], ['default/V1'])
    expect(p.replayObjects).toEqual([])
    expect(offered(p)).toEqual({ name: ['typed', 'older'], description: ['typed', 'older'] })
  })

  it('a second move decides again: what the first new version may have taken is no longer proved undelivered', () => {
    const journal = journalOf(object('seen'), 'offline', object('typed'))
    journal.requeueSent(WS, 'default/V2')
    journal.markSent(WS, 'group', ['o'], journal.revisionNow, { workspace: 'default/V2', carriers: [] })
    journal.noteConnected(WS, 'default/V2')
    journal.requeueSent(WS, 'default/V3')
    expect(plan(journal, object('a colleague’s')).replayObjects).toEqual([])
  })

  it('never brings back an object deleted in the new version: the edit is offered back whole', () => {
    const journal = journalOf(object('seen'), 'offline', object('typed'))
    const p = plan(journal, undefined, ['o'], ['default/V1'])
    expect(p.replayObjects).toEqual([])
    expect(p.overridden).toEqual([expect.objectContaining({ kind: 'object', id: 'o', fields: [], deleted: object('typed') })])
  })

  it('offered back also after a reload, and once a server took this version’s documents', () => {
    const stored = JSON.parse(JSON.stringify(journalOf(object('seen'), 'offline', object('typed')).serialize(WS)))
    const reloaded = new PendingEntityIntents()
    reloaded.hydrate(WS, stored)
    expect(offered(plan(reloaded, object('older'))), 'kept by the journal').toEqual({ name: ['typed', 'older'] })
    const delivered = new PendingEntityIntents()
    delivered.hydrate(WS, stored)
    expect(delivered.noteConnected(WS, 'default/V1')).toBe(true)
    expect(delivered.noteConnected(WS, 'default/V1')).toBe(false)
    const p = plan(delivered, object('older'))
    expect(p.replayObjects).toEqual([])
    expect(offered(p)).toEqual({ name: ['typed', 'older'] })
  })

  describe('a connection whose end is not in the new version', () => {
    const connection = { id: 'c', fromId: 'o', toId: 'p', label: 'typed' } as unknown as Connection & Domain
    const end = (id: string) => ({ ...object('there'), id }) as C4Object
    const planned = (present: string[], more: Partial<Parameters<typeof planEntityIntentReplay>[0]> = {}) => {
      const journal = new PendingEntityIntents()
      const revision = journal.recordUpsert(WS, 'domain', 'c', connection, undefined)
      journal.markSent(WS, 'domain', ['c'], revision, { workspace: 'default/V1', carriers: [] })
      journal.requeueSent(WS, 'default/V2')
      return planEntityIntentReplay({
        intents: asEntities(journal.pending(WS)), currentObjects: new Map(present.map((id) => [id, end(id)])), currentConnections: new Map(),
        deletedObjectIds: new Set(), deletedConnectionIds: new Set(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(), ...more,
      })
    }

    it('is carried when both ends are there', () => {
      expect(planned(['o', 'p']).replayConnections).toEqual([connection])
    })

    it.each([['from', ['p']], ['to', ['o']]])('is not carried without its %s end, and is not asked again', (_end, present) => {
      const plan = planned(present)
      expect(plan.replayConnections).toEqual([])
      expect(plan.satisfied.map(({ id }) => id)).toEqual(['c'])
      expect(plan.droppedDeleted).toBe(1)
    })

    it('a deletion marker is enough; an absence nobody can prove is not', () => {
      expect(planned(['o'], { witnessesReliable: false, deletedObjectIds: new Set(['p']) }).replayConnections).toEqual([])
      expect(planned(['o'], { witnessesReliable: false }).replayConnections).toEqual([connection])
    })

    it('is carried with an end carried in the same pass, or waiting for its write', () => {
      const created = { kind: 'object', op: 'upsert', id: 'p', snapshot: end('p'), revision: 99, carried: true } as never
      const journal = new PendingEntityIntents()
      const revision = journal.recordUpsert(WS, 'domain', 'c', connection, undefined)
      journal.markSent(WS, 'domain', ['c'], revision, { workspace: 'default/V1', carriers: [] })
      journal.requeueSent(WS, 'default/V2')
      expect(planned(['o'], { intents: [...journal.pending(WS), created] }).replayConnections).toEqual([connection])
      expect(planned(['o'], { inFlightObjectIds: new Set(['p']) }).replayConnections).toEqual([connection])
    })
  })
})

describe('planCarriedUpsert — conflict-averse replay into the new version', () => {
  const user = { id: 'o1', name: 'user', note: 'mine' }
  const seen = { id: 'o1', name: 'before', note: 'mine' }

  it('creates an absent entity; one the new version tombstoned is not re-created, and what was typed in it is offered (QA lens F2, the default-version carry rule)', () => {
    expect(planCarriedUpsert({ snapshot: user, baseline: undefined, current: undefined, tombstoned: false, createIfAbsent: false }))
      .toEqual({ write: true, value: user, created: true })
    // F2: the delete there wins, but the typed creation is offered back, never dropped.
    expect(planCarriedUpsert({ snapshot: user, baseline: undefined, current: undefined, tombstoned: true, createIfAbsent: false, typed: ['name'] }), 'F2: a typed creation under a tombstone is offered')
      .toEqual({ write: false, deletedUnder: true })
    expect(planCarriedUpsert({ snapshot: user, baseline: seen, current: undefined, tombstoned: true, createIfAbsent: true, typed: ['name'] }), 'F2: a creation edited before its confirmation')
      .toEqual({ write: false, deletedUnder: true })
    // Nothing typed in it: nothing to offer.
    expect(planCarriedUpsert({ snapshot: user, baseline: undefined, current: undefined, tombstoned: true, createIfAbsent: false, typed: [] }))
      .toEqual({ write: false })
    // A patch of an absent entity has nothing left to patch — unless it owes a creation.
    expect(planCarriedUpsert({ snapshot: user, baseline: seen, current: undefined, tombstoned: false, createIfAbsent: false }))
      .toEqual({ write: false })
    expect(planCarriedUpsert({ snapshot: user, baseline: seen, current: undefined, tombstoned: false, createIfAbsent: true }))
      .toEqual({ write: true, value: user, created: true })
  })

  it('never writes a creation over an entity the new version already holds', () => {
    const colleagues = { id: 'o1', name: 'theirs', note: 'theirs' }
    expect(planCarriedUpsert({ snapshot: user, baseline: undefined, current: colleagues, tombstoned: false, createIfAbsent: false }))
      .toEqual({ write: false })
  })

  it('patches only the fields the new version still holds at the user\'s baseline', () => {
    const forked = { id: 'o1', name: 'before', note: 'mine' }
    expect(planCarriedUpsert({ snapshot: user, baseline: seen, current: forked, tombstoned: false, createIfAbsent: false }))
      .toEqual({ write: true, value: user, created: false })
    // Someone renamed it in the new version since: their name stays.
    const renamed = { id: 'o1', name: 'theirs', note: 'mine' }
    // their name stays, the user's is offered back.
    expect(planCarriedUpsert({ snapshot: user, baseline: seen, current: renamed, tombstoned: false, createIfAbsent: false }))
      .toEqual({ write: false, overridden: [{ field: 'name', mine: 'user', theirs: 'theirs' }] })
    // Not typed by this user (a stale baseline): simply not written, not offered.
    expect(planCarriedUpsert({ snapshot: user, baseline: seen, current: renamed, tombstoned: false, createIfAbsent: false, typed: ['note'] }))
      .toEqual({ write: false })
    // Undelivered no longer overwrites (the earlier provisional carry rule is gone).
    expect(planCarriedUpsert({ snapshot: user, baseline: seen, current: renamed, tombstoned: false, createIfAbsent: false, undelivered: ['name'] }))
      .toEqual({ write: false, overridden: [{ field: 'name', mine: 'user', theirs: 'theirs' }] })
    // The ordinary merge would have overwritten it — the contrast this exists for.
    expect(mergeChangedFields(user, seen, renamed).name).toBe('user')
  })
})

describe('the planners replay a CARRIED intent conflict-averse', () => {
  it('entity planner: a carried creation the fork already holds is satisfied, not rewritten', () => {
    const colleagues = obj('o1', 'theirs')
    const intent = {
      workspaceKey: WS, revision: 1, recordedAt: 1, kind: 'object', op: 'upsert', id: 'o1',
      snapshot: obj('o1', 'offline'), carried: true,
    } as SerializedEntityIntent
    const plan = planEntityIntentReplay({ ...emptyReplayState, intents: [intent], currentObjects: new Map([['o1', colleagues]]) })
    expect(plan.replayObjects).toEqual([])
    expect(plan.satisfied.map((done) => done.id)).toEqual(['o1'])
    // The same intent, NOT carried (an ordinary crash replay): written.
    const ordinary = planEntityIntentReplay({ ...emptyReplayState, intents: [{ ...intent, carried: undefined }], currentObjects: new Map([['o1', colleagues]]) })
    expect(ordinary.replayObjects).toHaveLength(1)
  })

  it('entity planner: a carried creation is created when absent, and never un-tombstones', () => {
    const intent = {
      workspaceKey: WS, revision: 1, recordedAt: 1, kind: 'object', op: 'upsert', id: 'o1',
      snapshot: obj('o1', 'offline'), carried: true,
    } as SerializedEntityIntent
    expect(planEntityIntentReplay({ ...emptyReplayState, intents: [intent] }).replayObjects.map((o) => o.name)).toEqual(['offline'])
    const deletedThere = planEntityIntentReplay({ ...emptyReplayState, intents: [intent], deletedObjectIds: new Set(['o1']) })
    expect(deletedThere.replayObjects).toEqual([])
    expect(deletedThere.unTombObjectIds).toEqual([])
  })

  it('entity planner: a carried connection is kept when it ends on a frame, not when the frame is gone', () => {
    const intent = {
      workspaceKey: WS, revision: 1, recordedAt: 1, kind: 'connection', op: 'upsert', id: 'c1',
      snapshot: { id: 'c1', fromId: 'g1', toId: 'g2', type: 'solid' }, carried: true,
    } as unknown as SerializedEntityIntent
    const plan = (currentGroupIds: ReadonlySet<string> | 'unknown') =>
      planEntityIntentReplay({ ...emptyReplayState, intents: [intent], currentGroupIds })
    expect(plan(new Set(['g1', 'g2'])).replayConnections.map((c) => c.id)).toEqual(['c1'])
    expect(plan(new Set(['g1']))).toMatchObject({ replayConnections: [], deferred: 0, overridden: [{ id: 'c1' }] })
    // The frames have not arrived: it waits, neither written nor set aside.
    expect(plan('unknown')).toMatchObject({ replayConnections: [], deferred: 1, overridden: [], satisfied: [] })
    // A deleted object is gone, whatever the frames are.
    expect(connectionEndState({ ...emptyReplayState, deletedObjectIds: new Set(['o1']), currentGroupIds: 'unknown' }, new Set(), 'o1')).toBe('gone')
  })

  it('the frames after the replay: the journal\'s creations and deletes count, a carried patch of a missing frame does not', () => {
    const group = (id: string, over: Record<string, unknown>) =>
      ({ workspaceKey: WS, revision: 1, recordedAt: 1, kind: 'group', op: 'upsert', id, snapshot: { id }, ...over }) as unknown as SerializedEntityIntent
    expect(groupIdsAfterReplay(undefined, [group('new', {})])).toBe('unknown')
    expect(groupIdsAfterReplay({ kept: {}, dropped: {}, droppedCarried: {} }, [
      group('dropped', { op: 'delete' }),
      group('droppedCarried', { op: 'delete', carried: true }),
      group('patchedHere', { baseline: { id: 'patchedHere' } }),
      group('anObject', { kind: 'object' }),
      group('new', {}),
      group('carriedNew', { carried: true }),
      group('patched', { carried: true, baseline: { id: 'patched' } }),
      group('restored', { carried: true, baseline: { id: 'restored' }, createIfAbsent: true }),
    ])).toEqual(new Set(['kept', 'new', 'carriedNew', 'restored', 'patchedHere']))
  })

  it('small-collection planner: a carried patch keeps a colleague\'s later value', () => {
    const intent = {
      workspaceKey: WS, revision: 1, recordedAt: 1, kind: 'group', op: 'upsert', id: 'g1',
      snapshot: { id: 'g1', name: 'mine' }, baseline: { id: 'g1', name: 'before' }, carried: true,
    } as unknown as SerializedEntityIntent
    const current = {
      group: new Map([['g1', { id: 'g1', name: 'theirs' }]]), domain: new Map(), tagSnapshot: new Map(), decisionRecord: new Map(),
    }
    const plan = planSmallCollectionIntentReplay({ intents: [intent], current, deletedDecisionRecordIds: new Set() })
    expect(plan.replayUpserts.group).toEqual([])
    expect(plan.satisfied.map((done) => done.id)).toEqual(['g1'])
  })
})

describe('deepEqualPlain', () => {
  it('is key-order insensitive and array-order sensitive', () => {
    expect(deepEqualPlain({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true)
    expect(deepEqualPlain({ a: [1, 2] }, { a: [2, 1] })).toBe(false)
  })
  it('distinguishes a missing key from a present one', () => {
    expect(deepEqualPlain({ a: 1 }, { a: 1, c: 3 })).toBe(false)
  })
})

describe('planEntityIntentReplay — the boot decision', () => {
  it('acknowledges by BATCH ID without comparing values: an accomplished intent never re-asserts over later history', () => {
    const journal = new EntityIntentsV4()
    journal.recordUpsert(WS, 'object', 'o1', obj('o1', 'mine'))
    journal.markWritten(WS, 'object', ['o1'], journal.revisionNow, 'batch-7')
    // A colleague changed the value AFTER our write reached the shard.
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: journal.serialize(WS),
      currentObjects: new Map([['o1', obj('o1', 'colleague-newer')]]),
      objectBatchIds: new Set(['batch-7']),
    })
    expect(plan.replayObjects).toHaveLength(0)
    expect(plan.satisfied.map((s) => s.id)).toEqual(['o1'])
  })

  it('a stamped intent whose batch never reached the shard is NOT treated as accomplished', () => {
    const journal = new EntityIntentsV4()
    journal.recordUpsert(WS, 'object', 'o1', obj('o1', 'mine'))
    journal.markWritten(WS, 'object', ['o1'], journal.revisionNow, 'batch-lost')
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: journal.serialize(WS),
      objectBatchIds: new Set(['some-other-batch']),
    })
    expect(plan.satisfied).toHaveLength(0)
    expect(plan.replayObjects.map((o) => o.name)).toEqual(['mine'])
  })

  it('DEFERS a stamped intent when no witness can vouch for absence — never a blind whole-snapshot replay', () => {
    // Stamped + batch ids consumed server-side + overlay compacted + server
    // unreachable: "accomplished then compacted" and "lost" are
    // indistinguishable. Re-asserting the whole snapshot could clobber an
    // entity beyond the per-field residual; the intent must simply stay.
    const journal = new EntityIntentsV4()
    journal.recordUpsert(WS, 'object', 'o1', obj('o1', 'maybe-accomplished'))
    journal.markWritten(WS, 'object', ['o1'], journal.revisionNow, 'batch-consumed')
    journal.recordUpsert(WS, 'object', 'o2', obj('o2', 'never-written'))
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: journal.serialize(WS),
      witnessesReliable: false,
    })
    expect(plan.deferred).toBe(1)
    expect(plan.satisfied).toHaveLength(0)
    // The UNSTAMPED intent was never written anywhere — replaying it is the
    // only way it survives, witnesses or not.
    expect(plan.replayObjects.map((o) => o.name)).toEqual(['never-written'])
  })

  it('acknowledges (never re-writes) an upsert the model already holds — across undefined-field and key-order artifacts', () => {
    const journal = new EntityIntentsV4()
    journal.recordUpsert(WS, 'object', 'o1', obj('o1', 'same', { parentId: undefined }))
    // What the doc holds after stripUndefined + Automerge materialization: same
    // value, no undefined field, different key insertion order.
    const docValue = { description: '', type: 'system', name: 'same', id: 'o1' } as C4Object
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: journal.serialize(WS),
      currentObjects: new Map([['o1', docValue]]),
    })
    expect(plan.replayObjects).toHaveLength(0)
    expect(plan.satisfied).toEqual([{ kind: 'object', id: 'o1', revision: 1 }])
  })

  it('replays as a per-field three-way merge: a colleague edit to an untouched field survives', () => {
    const journal = new EntityIntentsV4()
    const baseline = obj('o1', 'old-name', { description: 'their-field' })
    const snapshot = obj('o1', 'my-new-name', { description: 'their-field' })
    journal.recordUpsert(WS, 'object', 'o1', snapshot, baseline)
    const colleagueCurrent = obj('o1', 'old-name', { description: 'colleague-updated' })
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: journal.serialize(WS),
      currentObjects: new Map([['o1', colleagueCurrent]]),
    })
    expect(plan.replayObjects).toHaveLength(1)
    const replayed = plan.replayObjects[0]
    expect(replayed.name).toBe('my-new-name')            // our change asserted
    expect(replayed.description).toBe('colleague-updated') // theirs preserved
  })

  it('a created entity (no baseline) replays whole when the model does not hold it', () => {
    const journal = new EntityIntentsV4()
    journal.recordUpsert(WS, 'object', 'o1', obj('o1', 'created-offline'))
    journal.recordUpsert(WS, 'connection', 'c1', conn('c1', 'flows'))
    const plan = planEntityIntentReplay({ ...emptyReplayState, intents: journal.serialize(WS) })
    expect(plan.replayObjects.map((o) => o.name)).toEqual(['created-offline'])
    expect(plan.replayConnections.map((c) => c.label)).toEqual(['flows'])
    expect(plan.satisfied).toHaveLength(0)
  })

  it('a delete is satisfied only when tombstoned in meta AND gone from the model', () => {
    const journal = new EntityIntentsV4()
    journal.recordDelete(WS, 'object', 'gone')
    journal.recordDelete(WS, 'object', 'half-gone')
    journal.recordDelete(WS, 'connection', 'c-gone')
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: journal.serialize(WS),
      currentObjects: new Map([['half-gone', obj('half-gone', 'still-here')]]),
      deletedObjectIds: new Set(['gone', 'half-gone']),
    })
    expect(plan.satisfied.map((s) => s.id)).toEqual(['gone'])
    expect(plan.replayDeleteObjectIds).toEqual(['half-gone'])
    expect(plan.replayDeleteConnectionIds).toEqual(['c-gone'])
  })

  it('an upsert over a durably tombstoned id also lifts the tombstone', () => {
    const journal = new EntityIntentsV4()
    journal.recordUpsert(WS, 'object', 'o1', obj('o1', 'recreated'))
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: journal.serialize(WS),
      deletedObjectIds: new Set(['o1']),
    })
    expect(plan.replayObjects.map((o) => o.id)).toEqual(['o1'])
    expect(plan.unTombObjectIds).toEqual(['o1'])
  })
})

describe('planEntityIntentReplay — the arrival-watermark work: absence provable, the batch out of sight', () => {
  // The defect, as measured on a stack: Marie's stamped rename
  // landed, its segment left the loaded head (rotation, fold, compaction),
  // Paul deleted the entity; with the absence provable the planner replayed
  // the snapshot and the entity came back.
  const landedRename = () => {
    const journal = new EntityIntentsV4()
    journal.recordUpsert(WS, 'object', 'x', obj('x', 'marie-renamed'), obj('x', 'before'))
    journal.markWritten(WS, 'object', ['x'], journal.revisionNow, 'batch-marie')
    journal.recordUpsert(WS, 'connection', 'cx', conn('cx', 'marie-label'), conn('cx', 'before'))
    journal.markWritten(WS, 'connection', ['cx'], journal.revisionNow, 'batch-marie-c')
    return journal.serialize(WS)
  }

  it('a stamped upsert whose batch the SERVER received is accomplished: a colleague\'s deletion is not undone, tombstone or not', () => {
    for (const deletedObjectIds of [new Set<string>(), new Set(['x'])]) {
      const plan = planEntityIntentReplay({
        ...emptyReplayState,
        intents: landedRename(),
        deletedObjectIds,
        deletedConnectionIds: new Set(deletedObjectIds.size ? ['cx'] : []),
        witnessesReliable: true,
        landedBatchIds: new Set(['batch-marie', 'batch-marie-c']),
      })
      expect(plan.replayObjects).toEqual([])
      expect(plan.replayConnections).toEqual([])
      expect(plan.unTombObjectIds).toEqual([])
      expect(plan.unTombConnectionIds).toEqual([])
      expect(plan.satisfied.map((s) => `${s.kind}:${s.id}`)).toEqual(['object:x', 'connection:cx'])
    }
  })

  it('the landed proof wins over a present, newer value too: nothing is re-asserted over later history', () => {
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: landedRename(),
      currentObjects: new Map([['x', obj('x', 'paul-later')]]),
      landedBatchIds: new Set(['batch-marie']),
    })
    expect(plan.replayObjects).toEqual([])
    expect(plan.satisfied.map((s) => s.id)).toContain('x')
  })

  it('WITHOUT the server\'s answer the same journal resurrects — the control the proof is measured against', () => {
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: landedRename(),
      deletedObjectIds: new Set(['x']),
      witnessesReliable: true,
    })
    expect(plan.replayObjects.map((o) => o.name)).toEqual(['marie-renamed'])
    expect(plan.unTombObjectIds).toEqual(['x'])
  })

  it('a batch the server never received is still replayed: the legitimate upsert of an entity nobody deleted is not dropped', () => {
    const journal = new EntityIntentsV4()
    journal.recordUpsert(WS, 'object', 'n', obj('n', 'created-then-crashed'))
    journal.markWritten(WS, 'object', ['n'], journal.revisionNow, 'batch-never-sent')
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: journal.serialize(WS),
      witnessesReliable: true,
      // The server answered about OTHER batches only.
      landedBatchIds: new Set(['someone-elses-batch']),
    })
    expect(plan.replayObjects.map((o) => o.name)).toEqual(['created-then-crashed'])
    expect(plan.satisfied).toEqual([])
    expect(plan.deferred).toBe(0)
  })

  it('the landed proof is per batch, never per entity: an UNSTAMPED intent is not satisfied by a landed batch of another', () => {
    const journal = new EntityIntentsV4()
    journal.recordUpsert(WS, 'object', 'u', obj('u', 'never-written'))
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: journal.serialize(WS),
      landedBatchIds: new Set(['batch-marie']),
    })
    expect(plan.replayObjects.map((o) => o.name)).toEqual(['never-written'])
  })

  it('an upsert whose value already waits for this session\'s write is left in flight, not replayed a second time', () => {
    const journal = new EntityIntentsV4()
    journal.recordUpsert(WS, 'object', 'n', obj('n', 'created'))
    journal.markWritten(WS, 'object', ['n'], journal.revisionNow, 'batch-never-sent')
    journal.recordUpsert(WS, 'connection', 'c', conn('c', 'created'))
    const input = { ...emptyReplayState, intents: journal.serialize(WS), witnessesReliable: true }
    // First pass: both replayed.
    const first = planEntityIntentReplay(input)
    expect(first.replayObjects.map((o) => o.id)).toEqual(['n'])
    expect(first.replayConnections.map((c) => c.id)).toEqual(['c'])
    // Second pass before the write: both dirty — nothing replayed, nothing
    // acknowledged, both still journaled.
    const second = planEntityIntentReplay({
      ...input,
      inFlightObjectIds: new Set(['n']),
      inFlightConnectionIds: new Set(['c']),
    })
    expect(second.replayObjects).toEqual([])
    expect(second.replayConnections).toEqual([])
    expect(second.satisfied).toEqual([])
    expect(second.inFlight).toBe(2)
  })

  it('a landed batch is accomplished even while the absence is NOT provable (a positive fact, never deferred)', () => {
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: landedRename(),
      witnessesReliable: false,
      landedBatchIds: new Set(['batch-marie']),
    })
    expect(plan.satisfied.map((s) => s.id)).toContain('x')
    expect(plan.deferred).toBe(1) // only the connection, whose batch was not answered
  })

  describe('deletionWins — a durable deletion beats any upsert but a re-add', () => {
    const neverSentEdit = (reAdd = false) => {
      const journal = new EntityIntentsV4()
      journal.recordUpsert(WS, 'object', 'x', obj('x', 'marie-offline'), obj('x', 'before'))
      if (reAdd) journal.markReAdded(WS, 'object', 'x')
      journal.markWritten(WS, 'object', ['x'], journal.revisionNow, 'batch-never-sent')
      return journal.serialize(WS)
    }

    it('tombstoned: acknowledged, not replayed, the tombstone kept — even with an overlay copy present', () => {
      for (const currentObjects of [new Map<string, C4Object>(), new Map([['x', obj('x', 'before')]])]) {
        const plan = planEntityIntentReplay({
          ...emptyReplayState, intents: neverSentEdit(), currentObjects,
          deletedObjectIds: new Set(['x']), witnessesReliable: true, deletionWins: true,
        })
        expect(plan.replayObjects).toEqual([])
        expect(plan.unTombObjectIds).toEqual([])
        expect(plan.satisfied.map((s) => s.id)).toEqual(['x'])
        expect(plan.droppedDeleted).toBe(1)
      }
    })

    it('tombstone cleared by a compaction: an edit of an entity proved absent is acknowledged, not resurrected', () => {
      const plan = planEntityIntentReplay({
        ...emptyReplayState, intents: neverSentEdit(), witnessesReliable: true, deletionWins: true,
      })
      expect(plan.replayObjects).toEqual([])
      expect(plan.droppedDeleted).toBe(1)
    })

    it('…but only under a PROOF: absence not provable keeps the stamped edit deferred', () => {
      const plan = planEntityIntentReplay({
        ...emptyReplayState, intents: neverSentEdit(), witnessesReliable: false, deletionWins: true,
      })
      expect(plan.deferred).toBe(1)
      expect(plan.satisfied).toEqual([])
    })

    it('…and an UNSTAMPED edit of an entity merely not found (no proof) is replayed, never dropped', () => {
      // Found in review: the stamped case above is deferred by the branch before the
      // rule, so it cannot pin the rule's own `witnessesReliable` guard. No
      // read model (`serverWitness` off) + an entity living only in the base
      // shards: `current` is undefined and nobody deleted anything.
      const journal = new EntityIntentsV4()
      journal.recordUpsert(WS, 'object', 'b', obj('b', 'marie-edit'), obj('b', 'before'))
      const plan = planEntityIntentReplay({
        ...emptyReplayState, intents: journal.serialize(WS), witnessesReliable: false, deletionWins: true,
      })
      expect(plan.replayObjects.map((o) => o.name)).toEqual(['marie-edit'])
      expect(plan.droppedDeleted).toBe(0)
    })

    it('the re-add flag survives an edit made while the re-add is SENT and unconfirmed', () => {
      const journal = new EntityIntentsV4()
      journal.recordUpsert(WS, 'object', 'x', obj('x', 'undone'), obj('x', 'before'))
      journal.markReAdded(WS, 'object', 'x')
      journal.markSent(WS, 'object', ['x'], journal.revisionNow, { workspace: 'default/V1', carriers: [{ documentId: 'shard-1', heads: ['h1'] }] })
      journal.recordUpsert(WS, 'object', 'x', obj('x', 'undone-then-edited'), obj('x', 'undone'))
      const [record] = journal.pending(WS)
      expect(record.reAdded).toBe(true)
    })

    it('a RE-ADD over the tombstone still lifts it and is replayed (the user undid a delete)', () => {
      const plan = planEntityIntentReplay({
        ...emptyReplayState, intents: neverSentEdit(true),
        deletedObjectIds: new Set(['x']), witnessesReliable: true, deletionWins: true,
      })
      expect(plan.replayObjects.map((o) => o.name)).toEqual(['marie-offline'])
      expect(plan.unTombObjectIds).toEqual(['x'])
      expect(plan.droppedDeleted).toBe(0)
    })

    it('the re-add flag survives the later edits of the same entity', () => {
      const journal = new EntityIntentsV4()
      journal.recordUpsert(WS, 'object', 'x', obj('x', 'undone'), obj('x', 'before'))
      journal.markReAdded(WS, 'object', 'x')
      journal.recordUpsert(WS, 'object', 'x', obj('x', 'undone-then-edited'), obj('x', 'before'))
      expect(journal.serialize(WS)[0].reAdded).toBe(true)
    })

    it('a creation (no baseline) is replayed whatever is absent — the legitimate upsert is not dropped', () => {
      const journal = new EntityIntentsV4()
      journal.recordUpsert(WS, 'object', 'n', obj('n', 'created'))
      const plan = planEntityIntentReplay({
        ...emptyReplayState, intents: journal.serialize(WS), witnessesReliable: true, deletionWins: true,
      })
      expect(plan.replayObjects.map((o) => o.name)).toEqual(['created'])
    })

    it('an edit of a creation still PENDING owes the creation: replayed when absent, not dropped', () => {
      const journal = new EntityIntentsV4()
      journal.recordUpsert(WS, 'object', 'n', obj('n', 'created'))
      journal.recordUpsert(WS, 'object', 'n', obj('n', 'created-then-renamed'), obj('n', 'created'))
      const [record] = journal.serialize(WS)
      expect(record.createIfAbsent).toBe(true)
      const plan = planEntityIntentReplay({
        ...emptyReplayState, intents: [record], witnessesReliable: true, deletionWins: true,
      })
      expect(plan.replayObjects.map((o) => o.name)).toEqual(['created-then-renamed'])
    })

    it('an edit of an entity nobody deleted (present) is still merged and replayed', () => {
      const plan = planEntityIntentReplay({
        ...emptyReplayState, intents: neverSentEdit(),
        currentObjects: new Map([['x', obj('x', 'before', { description: 'paul' })]]),
        witnessesReliable: true, deletionWins: true,
      })
      expect(plan.replayObjects.map((o) => [o.name, o.description])).toEqual([['marie-offline', 'paul']])
    })

    it('off (the resident replay): the old upsert-wins behaviour is unchanged', () => {
      const plan = planEntityIntentReplay({
        ...emptyReplayState, intents: neverSentEdit(), deletedObjectIds: new Set(['x']), witnessesReliable: true,
      })
      expect(plan.unTombObjectIds).toEqual(['x'])
    })
  })

  it('in flight never hides a delete, nor an intent its batch already proves', () => {
    const journal = new EntityIntentsV4()
    journal.recordDelete(WS, 'object', 'd')
    journal.recordUpsert(WS, 'object', 'w', obj('w', 'written'))
    journal.markWritten(WS, 'object', ['w'], journal.revisionNow, 'batch-w')
    const plan = planEntityIntentReplay({
      ...emptyReplayState,
      intents: journal.serialize(WS),
      objectBatchIds: new Set(['batch-w']),
      inFlightObjectIds: new Set(['d', 'w']),
    })
    expect(plan.replayDeleteObjectIds).toEqual(['d'])
    expect(plan.satisfied.map((s) => s.id)).toEqual(['w'])
    expect(plan.inFlight).toBe(0)
  })
})

describe('splitResidentPlannableIntents — a delete never proves itself by absence', () => {
  const journalWith = (...records: Array<(j: PendingEntityIntents) => void>) => {
    const journal = new PendingEntityIntents()
    for (const record of records) record(journal)
    return journal.pending(WS)
  }

  it('DEFERS a delete whose id is absent from the local docs (the blocker scenario)', () => {
    // Session 1 (BFS, shards never loaded locally) deletes an entity that only
    // ever existed in the server copy; crash before the tombstone is durable.
    // Session 2 boots resident on a copy that does not contain the entity. If
    // that absence counted as the tombstone, the delete would be ACKNOWLEDGED
    // and sync would later resurrect the entity with the journal already
    // purged. A planner that plans every delete fails here.
    const intents = journalWith((j) => j.recordDelete(WS, 'object', 'ghost'))
    const { plannable, deferredDeletes } = splitResidentPlannableIntents(intents, new Map(), new Map())
    expect(plannable).toEqual([])
    expect(deferredDeletes).toHaveLength(1)
    expect(deferredDeletes[0].id).toBe('ghost')
    // And the planner, fed the plannable set with NO fabricated tombstones,
    // neither satisfies nor replays it — the journal keeps it.
    const plan = planEntityIntentReplay({ ...emptyReplayState, intents: plannable })
    expect(plan.satisfied).toEqual([])
    expect(plan.replayDeleteObjectIds).toEqual([])
  })

  it('PLANS a delete whose id IS present locally — removing it emits a real CRDT delete', () => {
    const intents = journalWith((j) => j.recordDelete(WS, 'connection', 'c1'))
    const current = new Map([['c1', conn('c1', 'kill me')]])
    const { plannable, deferredDeletes } = splitResidentPlannableIntents(intents, new Map(), current)
    expect(deferredDeletes).toEqual([])
    const plan = planEntityIntentReplay({
      ...emptyReplayState, intents: plannable, currentConnections: current,
    })
    expect(plan.replayDeleteConnectionIds).toEqual(['c1'])
    expect(plan.satisfied).toEqual([])
  })

  it('leaves upserts alone in both directions (absent → replay is the SAFE direction)', () => {
    const intents = journalWith(
      (j) => j.recordUpsert(WS, 'object', 'o1', obj('o1', 'wanted')),
      (j) => j.recordDelete(WS, 'object', 'gone'),
    )
    const { plannable, deferredDeletes } = splitResidentPlannableIntents(intents, new Map(), new Map())
    expect(plannable.map((intent) => intent.id)).toEqual(['o1'])
    expect(deferredDeletes.map((intent) => intent.id)).toEqual(['gone'])
    const plan = planEntityIntentReplay({ ...emptyReplayState, intents: plannable })
    expect(plan.replayObjects.map((o) => o.id)).toEqual(['o1'])
  })
})

describe('forgetIntentsOnceDurable — the ordering that makes the journal a journal', () => {
  it('a flush that NEVER settles keeps the intents forever', async () => {
    // Fails if intents are acknowledged before (or without) the carrier flush.
    let forgot = false
    let persisted = false
    void forgetIntentsOnceDurable(
      () => new Promise(() => { /* the adapter save that never completes */ }),
      () => { forgot = true },
      async () => { persisted = true },
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(forgot).toBe(false)
    expect(persisted).toBe(false)
  })

  it('a flush that REJECTS forgets nothing and propagates', async () => {
    let forgot = false
    await expect(forgetIntentsOnceDurable(
      () => Promise.reject(new Error('adapter save failed')),
      () => { forgot = true },
      async () => { /* unreachable */ },
    )).rejects.toThrow('adapter save failed')
    expect(forgot).toBe(false)
  })

  it('a flush that resolves forgets THEN persists, in that order', async () => {
    const order: string[] = []
    await forgetIntentsOnceDurable(
      async () => { order.push('flush') },
      () => { order.push('forget') },
      async () => { order.push('persist') },
    )
    expect(order).toEqual(['flush', 'forget', 'persist'])
  })
})

describe('persistence — per-tab keys + registry (IndexedDB via KvStore)', () => {
  it('persists under THIS tab\'s key, registers the tab, and cleans both when drained', async () => {
    const store = createMemoryKvStore()
    const ws = `${WS}:tabkey`
    pendingEntityIntents.recordUpsert(ws, 'group', 'o1', grp('o1', 'durable-intent'))
    await persistEntityIntents(store, ws)
    const ownKey = `pending-entity-intents:v5:tab:${entityIntentTabId}`
    expect(await store.get(ownKey)).toHaveLength(1)
    expect(await store.get('pending-entity-intents:v5:tabs')).toContain(entityIntentTabId)

    pendingEntityIntents.acknowledge(ws, 'group', ['o1'], pendingEntityIntents.revisionNow)
    await flushEntityIntentPersistence(store, ws)
    expect(await store.get(ownKey)).toBeUndefined()
    // Deregistration is an atomic SUBTRACT, never a delete of the whole key —
    // a concurrent sibling registration must survive it.
    expect(await store.get('pending-entity-intents:v5:tabs')).toEqual([])
  })

  it('registry mutations never recompose from a stale read: a registration landing MID-hydration survives', async () => {
    const base = createMemoryKvStore()
    const ws = `${WS}:race`
    await base.set('pending-entity-intents:v4:tab:dead-tab', [{
      workspaceKey: ws, revision: 1, recordedAt: Date.now(),
      kind: 'group', op: 'upsert', id: 'oR', snapshot: grp('oR', 'orphan'),
    } satisfies SerializedEntityIntent])
    await base.set('pending-entity-intents:v4:tabs', ['dead-tab'])
    // Interleaving harness: the instant hydration performs its FIRST registry
    // read, a sibling tab registers 'live-late'. A survivor write recomposed
    // from that first read would erase the registration — stranding the
    // sibling's journal key forever if it crashes before re-persisting.
    let raced = false
    const store = {
      ...base,
      get: async <T,>(key: string): Promise<T | undefined> => {
        const value = await base.get<T>(key)
        if (key === 'pending-entity-intents:v4:tabs' && !raced) {
          raced = true
          await base.update<string[]>('pending-entity-intents:v4:tabs', (tabs) => [...(tabs ?? []), 'live-late'])
        }
        return value
      },
    }
    await hydrateEntityIntents(store, ws)
    const registry = await base.get<string[]>('pending-entity-intents:v4:tabs')
    expect(registry).toContain('live-late')
    expect(registry).not.toContain('dead-tab')
    pendingEntityIntents.acknowledge(ws, 'group', ['oR'], pendingEntityIntents.revisionNow)
    await flushEntityIntentPersistence(store, ws)
  })

  it('adopts a crashed tab\'s journal at hydration, re-homes it, and drops the orphan key', async () => {
    const store = createMemoryKvStore()
    const ws = `${WS}:adopt`
    // A previous page load (different tab id) died with one pending intent.
    const crashed: SerializedEntityIntent = {
      workspaceKey: ws, revision: 42, recordedAt: Date.now(),
      kind: 'group', op: 'upsert', id: 'oX', snapshot: grp('oX', 'from-crashed-tab'),
    }
    await store.set('pending-entity-intents:v4:tab:dead-tab', [crashed])
    await store.set('pending-entity-intents:v4:tabs', ['dead-tab'])

    await hydrateEntityIntents(store, ws)
    expect(pendingEntityIntents.hasPending(ws)).toBe(true)
    const [only] = pendingEntityIntents.pending(ws)
    expect(upsertName(only)).toBe('from-crashed-tab')
    // Re-homed under OUR key; the orphan key is EMPTIED (a conditional atomic
    // update, never a blind delete); registry no longer lists the dead tab.
    expect(await store.get('pending-entity-intents:v4:tab:dead-tab')).toEqual([])
    expect(await store.get(`pending-entity-intents:v5:tab:${entityIntentTabId}`)).toHaveLength(1)
    expect(await store.get('pending-entity-intents:v5:tabs')).toEqual([entityIntentTabId])

    pendingEntityIntents.acknowledge(ws, 'group', ['oX'], pendingEntityIntents.revisionNow)
    await flushEntityIntentPersistence(store, ws)
  })

  it('adoption never wipes a LIVE sibling that re-recorded mid-adoption', async () => {
    // The first draft deleted foreign keys outright: a sibling that recorded a
    // new intent between our read and our delete lost it from disk — the
    // stale-read disease one level above the registry. The conditional atomic
    // empty must leave the newer content untouched AND keep the sibling
    // registered.
    const base = createMemoryKvStore()
    const ws = `${WS}:live-adopt`
    const staleEntry: SerializedEntityIntent = {
      workspaceKey: ws, revision: 1, recordedAt: 1_000,
      kind: 'group', op: 'upsert', id: 'oA', snapshot: grp('oA', 'adopted-old'),
    }
    const newerEntry: SerializedEntityIntent = {
      workspaceKey: ws, revision: 2, recordedAt: 2_000,
      kind: 'group', op: 'upsert', id: 'oB', snapshot: grp('oB', 'recorded-mid-adoption'),
    }
    await base.set('pending-entity-intents:v4:tab:live-sib', [staleEntry])
    await base.set('pending-entity-intents:v4:tabs', ['live-sib'])
    let raced = false
    const store = {
      ...base,
      get: async <T,>(key: string): Promise<T | undefined> => {
        const value = await base.get<T>(key)
        if (key === 'pending-entity-intents:v4:tab:live-sib' && !raced) {
          raced = true
          // The live sibling records a NEW intent right after our read.
          await base.set('pending-entity-intents:v4:tab:live-sib', [staleEntry, newerEntry])
        }
        return value
      },
    }
    await hydrateEntityIntents(store, ws)
    // The sibling's key kept its newer content — nothing was wiped.
    const sibling = await base.get<SerializedEntityIntent[]>('pending-entity-intents:v4:tab:live-sib')
    expect(sibling?.map((entry) => entry.id)).toEqual(['oA', 'oB'])
    // And it stays registered, so its journal remains adoptable later.
    expect(await base.get('pending-entity-intents:v4:tabs')).toContain('live-sib')
    // We still adopted the stale entry we DID read.
    expect(pendingEntityIntents.pending(ws).map((entry) => entry.id)).toContain('oA')
    pendingEntityIntents.acknowledge(ws, 'group', ['oA'], pendingEntityIntents.revisionNow)
    await flushEntityIntentPersistence(store, ws)
  })

  it('a sibling tab persisting an empty journal does not erase this tab\'s key', async () => {
    const store = createMemoryKvStore()
    const ws = `${WS}:sibling`
    // Another live tab holds a pending intent under its own key.
    await store.set('pending-entity-intents:v4:tab:live-sibling', [{
      workspaceKey: ws, revision: 1, recordedAt: Date.now(),
      kind: 'group', op: 'upsert', id: 'oS', snapshot: grp('oS', 'sibling-pending'),
    } satisfies SerializedEntityIntent])
    await store.set('pending-entity-intents:v4:tabs', ['live-sibling'])
    // THIS tab has nothing pending and persists (e.g. after an ack).
    await persistEntityIntents(store, ws)
    expect(await store.get('pending-entity-intents:v4:tab:live-sibling')).toHaveLength(1)
    expect(await store.get('pending-entity-intents:v4:tabs')).toContain('live-sibling')
  })
})

// ── the small-collection families (groups/domains/tagSnapshots/ADRs) ─────────

function group(id: string, name: string, extra: Record<string, unknown> = {}): Group {
  return { id, name, objectIds: [], ...extra } as unknown as Group
}

function adr(id: string, title: string, extra: Record<string, unknown> = {}): DecisionRecord {
  return {
    id, number: 1, title, summary: '', status: 'proposed', author: '',
    content: '', createdAt: 't0', updatedAt: 't0', ...extra,
  } as unknown as DecisionRecord
}

function tagSnap(tagId: string, label: string): Tag {
  return { tagId, id: tagId, label } as unknown as Tag
}

const emptySmallCurrent = () => ({
  group: new Map<string, Record<string, unknown>>(),
  domain: new Map<string, Record<string, unknown>>(),
  tagSnapshot: new Map<string, Record<string, unknown>>(),
  decisionRecord: new Map<string, Record<string, unknown>>(),
})

describe('small-collection journal (round 8)', () => {
  it('records, counts and latest-wins the new kinds exactly like entities — the badge is free', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'g1', group('g1', 'v1'))
    journal.recordUpsert(WS, 'group', 'g1', group('g1', 'v2'))
    journal.recordDelete(WS, 'domain', 'd1')
    journal.recordUpsert(WS, 'tagSnapshot', 'tag-a', tagSnap('tag-a', 'A'))
    journal.recordUpsert(WS, 'decisionRecord', 'adr1', adr('adr1', 'Choose DB'))
    // Latest-wins per kind:id — g1 collapsed to one entry.
    expect(journal.pendingCount(WS)).toBe(4)
    // A delete replaces a pending upsert across the new kinds too.
    journal.recordDelete(WS, 'group', 'g1')
    expect(journal.pending(WS).find((i) => i.kind === 'group' && i.id === 'g1')?.op).toBe('delete')
  })

  it('adopts a LEGACY v2 journal at hydration — a pre-round-8 build must never read the new kinds', async () => {
    // Storage bumped to v3 because the old planner dispatches binary
    // (`kind === 'object' ? … : connection`): a rolled-back build hydrating a
    // 'group' upsert would write the Group into the CONNECTION overlay shard.
    // Old builds see only v2; new builds adopt
    // leftover v2 journals like any crashed sibling tab's.
    const store = createMemoryKvStore()
    const crashedV2: SerializedEntityIntent = {
      workspaceKey: WS, revision: 4, recordedAt: 100,
      kind: 'object', op: 'upsert', id: 'legacy-o1', snapshot: obj('legacy-o1', 'from-v2'),
    }
    await store.set('pending-entity-intents:v2:tab:old-build-tab', [crashedV2])
    await store.set('pending-entity-intents:v2:tabs', ['old-build-tab'])
    await hydrateEntityIntents(store, WS)
    try {
      const hydrated = pendingEntityIntents.pending(WS).find((entry) => entry.id === 'legacy-o1')
      expect(hydrated).toBeTruthy()
      // Re-homed under the v3 namespace; the v2 key emptied, its registry pruned.
      expect(await store.get(`pending-entity-intents:v5:tab:${entityIntentTabId}`)).toBeTruthy()
      expect(await store.get('pending-entity-intents:v2:tab:old-build-tab')).toEqual([])
      expect(await store.get('pending-entity-intents:v2:tabs')).toEqual([])
    } finally {
      pendingEntityIntents.acknowledge(WS, 'object', ['legacy-o1'], pendingEntityIntents.revisionNow)
      await persistEntityIntents(store, WS)
    }
  })

  it('adopts a LEGACY v3 journal at hydration — a round-8 build must never read the diagram kinds', async () => {
    // Storage bumped to v4 because the v3-era entity dispatch is the
    // NEGATIVE `!isSmallCollectionKind(kind)`: a hydrated 'flow' upsert would
    // fall through and be planned as a CONNECTION. Old builds see only v3/v2;
    // this build adopts leftover v3 journals like any crashed sibling tab's.
    const store = createMemoryKvStore()
    const crashedV3: SerializedEntityIntent = {
      workspaceKey: WS, revision: 6, recordedAt: 200,
      kind: 'group', op: 'upsert', id: 'legacy-g1', snapshot: group('legacy-g1', 'from-v3'),
    }
    await store.set('pending-entity-intents:v3:tab:round8-tab', [crashedV3])
    await store.set('pending-entity-intents:v3:tabs', ['round8-tab'])
    await hydrateEntityIntents(store, WS)
    try {
      const hydrated = pendingEntityIntents.pending(WS).find((entry) => entry.id === 'legacy-g1')
      expect(hydrated).toBeTruthy()
      expect(await store.get(`pending-entity-intents:v5:tab:${entityIntentTabId}`)).toBeTruthy()
      expect(await store.get('pending-entity-intents:v3:tab:round8-tab')).toEqual([])
      expect(await store.get('pending-entity-intents:v3:tabs')).toEqual([])
    } finally {
      pendingEntityIntents.acknowledge(WS, 'group', ['legacy-g1'], pendingEntityIntents.revisionNow)
      await persistEntityIntents(store, WS)
    }
  })

  it('the entity planner admission is POSITIVE: an unknown kind is parked, never planned as a connection', () => {
    // The guard the bridge dispatch filters use. A negative filter
    // (`!isSmallCollectionKind`) would route any future kind into the binary
    // object/connection planner — a 'flow' would be written into the
    // connection overlay shard.
    expect(isEntityPlannerKind('object')).toBe(true)
    expect(isEntityPlannerKind('connection')).toBe(true)
    expect(isEntityPlannerKind('group')).toBe(false)
    expect(isEntityPlannerKind('comment')).toBe(false)
    expect(isEntityPlannerKind('flow')).toBe(false)
    expect(isEntityPlannerKind('diagram')).toBe(false)
    expect(isEntityPlannerKind('hologram' as never)).toBe(false)
  })

  it('pendingCreation is true only while the pending intent is a baseline-less upsert', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'diagram', 'dNew', { id: 'dNew', name: 'Fresh', type: 'container', objectIds: [], connectionIds: [], groupIds: [] })
    expect(journal.pendingCreation(WS, 'diagram', 'dNew')).toBe(true)
    journal.recordDelete(WS, 'diagram', 'dNew')
    expect(journal.pendingCreation(WS, 'diagram', 'dNew')).toBe(false)
    expect(journal.pendingCreation(WS, 'diagram', 'absent')).toBe(false)
    journal.recordUpsert(
      WS, 'group', 'g1', group('g1', 'edited'), group('g1', 'durable'),
    )
    expect(journal.pendingCreation(WS, 'group', 'g1')).toBe(false)
  })

  it('an op flip on a pending intent demands immediate persistence (pendingOp)', () => {
    const journal = new PendingEntityIntents()
    journal.recordDelete(WS, 'group', 'g1')
    expect(journal.pendingOp(WS, 'group', 'g1')).toBe('delete')
    // The undo/re-create: until this persists, the DISK holds the delete —
    // a hard kill inside the coalescing window would replay a delete of an
    // entity the user just restored. The capture layer reads
    // this to force persistEntityIntentsNow.
    journal.recordUpsert(WS, 'group', 'g1', group('g1', 'restored'))
    expect(journal.pendingOp(WS, 'group', 'g1')).toBe('upsert')
    expect(journal.pendingOp(WS, 'group', 'missing')).toBeNull()
  })

  it('round-trips the new kinds through persistence and hydration', async () => {
    const store = createMemoryKvStore()
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'group', 'g1', group('g1', 'crashed'), group('g1', 'base'))
    journal.recordDelete(WS, 'decisionRecord', 'adr9')
    const key = `pending-entity-intents:v5:tab:${entityIntentTabId}`
    await store.set(key, journal.serialize(WS))
    const revived = new PendingEntityIntents()
    revived.hydrate(WS, await store.get(key))
    expect(revived.pendingCount(WS)).toBe(2)
    const g = revived.pending(WS).find((i) => i.kind === 'group')
    expect(g?.op).toBe('upsert')
    expect(g && g.op === 'upsert' ? (g.baseline as Group | undefined)?.name : null).toBe('base')
  })

  describe('planSmallCollectionIntentReplay', () => {
    const intentFor = (journal: PendingEntityIntents) => journal.pending(WS)

    it('a carried edit keeps out the field the new version holds otherwise, and offers it back', () => {
      const journal = new PendingEntityIntents()
      const seen = group('g1', 'seen', { color: 'blue' })
      const revision = journal.recordUpsert(WS, 'group', 'g1', group('g1', 'typed', { color: 'blue' }), seen)
      journal.noteTyped(WS, 'group', 'g1', seen)
      journal.markSent(WS, 'group', ['g1'], revision, { workspace: 'default/V1', carriers: [{ documentId: 'shard', heads: ['h1'] }] })
      journal.requeueSent(WS, 'default/V2', (workspace) => workspace === 'default/V1')
      const current = emptySmallCurrent()
      current.group.set('g1', group('g1', 'older', { color: 'red' }) as unknown as Record<string, unknown>)
      const plan = planSmallCollectionIntentReplay({ intents: intentFor(journal), current, deletedDecisionRecordIds: new Set() })
      expect(plan.replayUpserts.group).toEqual([])
      expect(plan.overridden).toEqual([{ kind: 'group', id: 'g1', revision: expect.any(Number), fields: [{ field: 'name', mine: 'typed', theirs: 'older' }] }])
      expect(plan.satisfied.map(({ id }) => id)).toEqual(['g1'])
    })

    it('acknowledges a deep-equal value without re-writing, replays a missing one whole', () => {
      const journal = new PendingEntityIntents()
      journal.recordUpsert(WS, 'group', 'g1', group('g1', 'durable'))
      journal.recordUpsert(WS, 'group', 'g2', group('g2', 'lost'))
      const current = emptySmallCurrent()
      current.group.set('g1', group('g1', 'durable') as unknown as Record<string, unknown>)
      const plan = planSmallCollectionIntentReplay({
        intents: intentFor(journal), current, deletedDecisionRecordIds: new Set(),
      })
      expect(plan.satisfied.map((s) => s.id)).toEqual(['g1'])
      expect(plan.replayUpserts.group.map((g) => (g as { id: string }).id)).toEqual(['g2'])
    })

    it('replays per-FIELD onto the current value: a colleague edit to an untouched field survives', () => {
      const journal = new PendingEntityIntents()
      // Local crash-journaled edit: renamed the group (name base->mine), color untouched.
      journal.recordUpsert(
        WS, 'group', 'g1',
        group('g1', 'mine', { color: 'blue' }),
        group('g1', 'base', { color: 'blue' }),
      )
      // Meanwhile a colleague recolored it (durable value).
      const current = emptySmallCurrent()
      current.group.set('g1', group('g1', 'base', { color: 'red' }) as unknown as Record<string, unknown>)
      const plan = planSmallCollectionIntentReplay({
        intents: intentFor(journal), current, deletedDecisionRecordIds: new Set(),
      })
      expect(plan.replayUpserts.group).toHaveLength(1)
      const merged = plan.replayUpserts.group[0] as { name: string; color: string }
      expect(merged.name).toBe('mine')
      expect(merged.color).toBe('red')
    })

    it('plans a full-set-family delete even when the target is already absent — removing an absent key is a no-op, deferring would hold the badge forever', () => {
      const journal = new PendingEntityIntents()
      journal.recordDelete(WS, 'group', 'g-gone')
      journal.recordDelete(WS, 'domain', 'd-gone')
      const plan = planSmallCollectionIntentReplay({
        intents: intentFor(journal), current: emptySmallCurrent(), deletedDecisionRecordIds: new Set(),
      })
      expect(plan.replayDeletes.group).toEqual(['g-gone'])
      expect(plan.replayDeletes.domain).toEqual(['d-gone'])
      expect(plan.satisfied).toHaveLength(0)
    })

    it('ADR deletes have a positive artifact: tombstoned AND absent is satisfied, anything else replays', () => {
      const journal = new PendingEntityIntents()
      journal.recordDelete(WS, 'decisionRecord', 'adr-done')
      journal.recordDelete(WS, 'decisionRecord', 'adr-pending')
      const current = emptySmallCurrent()
      current.decisionRecord.set('adr-pending', adr('adr-pending', 'still here') as unknown as Record<string, unknown>)
      const plan = planSmallCollectionIntentReplay({
        intents: intentFor(journal), current,
        deletedDecisionRecordIds: new Set(['adr-done']),
      })
      expect(plan.satisfied.map((s) => s.id)).toEqual(['adr-done'])
      expect(plan.replayDeletes.decisionRecord).toEqual(['adr-pending'])
    })

    it('an ADR upsert over a durable tombstone lifts it, or a delta-mode meta keeps excluding the record', () => {
      const journal = new PendingEntityIntents()
      journal.recordUpsert(WS, 'decisionRecord', 'adr1', adr('adr1', 'revived'))
      const plan = planSmallCollectionIntentReplay({
        intents: intentFor(journal), current: emptySmallCurrent(),
        deletedDecisionRecordIds: new Set(['adr1']),
      })
      expect(plan.replayUpserts.decisionRecord).toHaveLength(1)
      expect(plan.unTombDecisionRecordIds).toEqual(['adr1'])
    })

    it('skips an UNKNOWN kind cleanly instead of poisoning the pass (closed-world guard)', () => {
      // With an open-world `kind !== object/connection` check, a hydrated
      // intent of a FUTURE kind would classify as small-collection, throw on
      // the missing `current` map, and the caught throw would abort the whole
      // replay forever — one poison record disabling recovery while the badge
      // counts it.
      const journal = new PendingEntityIntents()
      journal.hydrate(WS, [{
        workspaceKey: WS, revision: 5, recordedAt: 10,
        kind: 'flow' as never, op: 'upsert' as const, id: 'f1',
        snapshot: { id: 'f1' } as never,
      } as SerializedEntityIntent])
      journal.recordUpsert(WS, 'group', 'g1', group('g1', 'ok'))
      const plan = planSmallCollectionIntentReplay({
        intents: journal.pending(WS), current: emptySmallCurrent(), deletedDecisionRecordIds: new Set(),
      })
      // The unknown kind is neither replayed nor satisfied — it stays
      // journaled, waiting for a build that knows it — and the known intent
      // still plans.
      expect(plan.replayUpserts.group).toHaveLength(1)
      expect(plan.satisfied).toHaveLength(0)
    })

    it('treats a value that already carries every changed field as satisfied (merge predicate)', () => {
      // Raw equality would call a previously-MERGED value unsatisfied forever:
      // snapshot {name:mine,color:blue}, durable {name:mine,color:red} (a
      // colleague recolored; an earlier replay already asserted the rename).
      // Nothing of the user's edit is missing — re-planning it would loop.
      const journal = new PendingEntityIntents()
      journal.recordUpsert(
        WS, 'group', 'g1',
        group('g1', 'mine', { color: 'blue' }),
        group('g1', 'base', { color: 'blue' }),
      )
      const current = emptySmallCurrent()
      current.group.set('g1', group('g1', 'mine', { color: 'red' }) as unknown as Record<string, unknown>)
      const plan = planSmallCollectionIntentReplay({
        intents: journal.pending(WS), current, deletedDecisionRecordIds: new Set(),
      })
      expect(plan.satisfied.map((s) => s.id)).toEqual(['g1'])
      expect(plan.replayUpserts.group).toHaveLength(0)
    })

    it('ignores object/connection intents — they belong to the entity planner', () => {
      const journal = new PendingEntityIntents()
      journal.recordUpsert(WS, 'object', 'o1', obj('o1', 'x'))
      journal.recordUpsert(WS, 'group', 'g1', group('g1', 'y'))
      const plan = planSmallCollectionIntentReplay({
        intents: intentFor(journal), current: emptySmallCurrent(), deletedDecisionRecordIds: new Set(),
      })
      expect(plan.replayUpserts.group).toHaveLength(1)
      expect(plan.replayDeletes.group).toHaveLength(0)
      // No object leaked into any small-collection bucket.
      const total = Object.values(plan.replayUpserts).reduce((n, list) => n + list.length, 0)
      expect(total).toBe(1)
    })
  })
})

describe('the default-version carry work review findings (correctness B1, B2; architect Q1-A)', () => {
  const RWS = 'L/current'
  const RV1 = 'L/V1'
  const RV2 = 'L/V2'
  const sys = (name: string, description = 'd') => ({ id: 'o', type: 'system', name, description }) as unknown as C4Object & Group
  const replay = (intents: SerializedEntityIntent[], current: C4Object) => planEntityIntentReplay({
    intents: asEntities(intents), currentObjects: new Map([['o', current]]), currentConnections: new Map(),
    deletedObjectIds: new Set(), deletedConnectionIds: new Set(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
  } as unknown as EntityIntentReplayInput)

  it('B1: a typed field of a carried CREATION (no baseline) that the new version holds otherwise is offered, not dropped', () => {
    const decision = planCarriedUpsert({
      snapshot: { id: 'd', name: 'Payments', type: 'context' }, baseline: undefined,
      current: { id: 'd', name: 'Untitled', type: 'context' }, tombstoned: false, createIfAbsent: false, typed: ['name'],
    })
    expect(decision).toMatchObject({ write: false, overridden: [{ field: 'name', mine: 'Payments', theirs: 'Untitled' }] })
    // Already there: nothing to offer.
    expect(planCarriedUpsert({
      snapshot: { id: 'd', name: 'Payments' }, baseline: undefined, current: { id: 'd', name: 'Payments' },
      tombstoned: false, createIfAbsent: false, typed: ['name'],
    })).toEqual({ write: false })
    // A record of an older build (typed names unknown): unchanged behaviour.
    expect(planCarriedUpsert({
      snapshot: { id: 'd', name: 'Payments' }, baseline: undefined, current: { id: 'd', name: 'Untitled' },
      tombstoned: false, createIfAbsent: false,
    })).toEqual({ write: false })
  })

  it('B2: a held record folded into a live record NOT yet written is carried — the colleague keeps the field, the held text is offered', () => {
    const j = new PendingEntityIntents()
    j.trackConnection(() => true)
    j.holdReleasesIn(RWS, RV1)
    const r = j.recordUpsert(RWS, 'group', 'o', sys('typed while held', 'seen'), sys('seen', 'seen'))
    j.noteTyped(RWS, 'group', 'o', sys('seen', 'seen'))
    j.markSent(RWS, 'group', ['o'], r, { workspace: RV1, carriers: [{ documentId: 'shard', heads: ['h1'] }] } as never)
    expect(j.releaseSent(RWS, RV1, () => true)).toBe(1)
    // Typed next, recorded but not yet written anywhere when the tab follows.
    j.recordUpsert(RWS, 'group', 'o', sys('typed while held', 'typed late'), sys('typed while held', 'seen'))
    j.noteTyped(RWS, 'group', 'o', sys('typed while held', 'seen'))
    expect(j.requeueSent(RWS, RV2)).toHaveLength(1)
    const intents = j.pending(RWS)
    expect(intents[0]).toMatchObject({ carried: true })
    const plan = replay(intents, sys('colleague', 'seen'))
    expect(plan.replayObjects.map((o) => o.name), 'the name the colleague typed is never written over').not.toContain('typed while held')
    expect(plan.replayObjects.map((o) => o.description), 'the field nobody else touched is written').toEqual(['typed late'])
    expect(plan.overridden).toEqual([expect.objectContaining({ kind: 'object', id: 'o', fields: [{ field: 'name', mine: 'typed while held', theirs: 'colleague' }] })])
  })

  it('bogus row (browser, rc10d): a record with NO typed field (a re-expression from the store) is never offered once carried', () => {
    const j = new PendingEntityIntents()
    j.trackConnection(() => true)
    // Another tab's object, re-expressed by this tab from a stale store: nobody typed it here.
    const r = j.recordUpsert(RWS, 'group', 'o', sys('New system'), sys('renamed after the copy 1'))
    j.markSent(RWS, 'group', ['o'], r, { workspace: RV1, carriers: [{ documentId: 'shard', heads: ['h1'] }] })
    expect(j.requeueSent(RWS, RV2)).toHaveLength(1)
    const plan = replay(j.pending(RWS), sys('written in the outage 1'))
    expect(plan.overridden, 'offering it would erase the colleague’s text').toEqual([])
    expect(plan.replayObjects).toEqual([])
  })

  it('F1: proved absent, a patch with NO typed field is not offered (only an old baseline differs)', () => {
    const base = { snapshot: { id: 'o', name: 'confirmed long ago' }, baseline: { id: 'o', name: 'older' }, current: undefined, tombstoned: false, createIfAbsent: false, provedAbsent: true }
    expect(planCarriedUpsert({ ...base, typed: [] })).toEqual({ write: false })
    expect(planCarriedUpsert({ ...base, typed: ['name'] })).toEqual({ write: false, deletedUnder: true })
  })

  it('QA M2: a field the user REMOVED is removed where the new version still holds what they saw', () => {
    const d = planCarriedUpsert({
      snapshot: { id: 'o', name: 'n' },
      baseline: { id: 'o', name: 'n', description: 'old' },
      current: { id: 'o', name: 'n', description: 'old' },
      tombstoned: false, createIfAbsent: false, typed: ['description'],
    })
    expect(d.write).toBe(true)
    expect(d.write && 'description' in d.value).toBe(false)
  })

  it('QA M24: a connection the user DREW to an object the new version deleted is offered back, never written', () => {
    const j = new PendingEntityIntents()
    j.trackConnection(() => true)
    const drawn = { id: 'c', fromId: 'o', toId: 'gone', label: 'calls' } as unknown as Connection & Domain
    const r = j.recordUpsert(RWS, 'domain', 'c', drawn, undefined)
    j.noteTyped(RWS, 'domain', 'c', undefined)
    j.markSent(RWS, 'domain', ['c'], r, { workspace: RV1, carriers: [{ documentId: 'shard', heads: ['h1'] }] })
    expect(j.requeueSent(RWS, RV2)).toHaveLength(1)
    const plan = planEntityIntentReplay({
      intents: asEntities(j.pending(RWS)), currentObjects: new Map([['o', sys('kept')]]), currentConnections: new Map(),
      deletedObjectIds: new Set(['gone']), deletedConnectionIds: new Set(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
    } as unknown as EntityIntentReplayInput)
    expect(plan.replayConnections).toEqual([])
    expect(plan.overridden).toEqual([expect.objectContaining({ kind: 'connection', id: 'c', fields: [], deleted: expect.objectContaining({ toId: 'gone' }) })])
  })

  it('Q4-A, the « waiting » banner: a record written NOWHERE when the tab follows is carried from the version it left (browser, the default-version carry work)', () => {
    const j = new PendingEntityIntents()
    j.trackConnection(() => false)
    // Typed while the tab showed V1 (« renamed after the copy »); its write was
    // never tagged with a version.
    j.recordUpsert(RWS, 'group', 'o', sys('written in the outage'), sys('renamed after the copy'))
    j.noteTyped(RWS, 'group', 'o', sys('renamed after the copy'))
    // Without the version left: untouched, as before (nothing says where it belongs).
    expect(j.requeueSent(RWS, RV2)).toEqual([])
    expect(j.requeueSent(RWS, RV2, () => false, RV2), 'left = the new version: nothing moved').toEqual([])
    expect(j.requeueSent(RWS, RV2, () => false, RV1)).toHaveLength(1)
    const intents = j.pending(RWS)
    expect(intents[0]).toMatchObject({ carried: true })
    // V2 holds the copy's value (« New system »), not what the user saw: offered, never written.
    const plan = replay(intents, sys('New system'))
    expect(plan.replayObjects).toEqual([])
    expect(plan.overridden).toEqual([expect.objectContaining({ fields: [{ field: 'name', mine: 'written in the outage', theirs: 'New system' }] })])
    // V2 still holds what the user saw: written.
    const j2 = new PendingEntityIntents()
    j2.trackConnection(() => false)
    j2.recordUpsert(RWS, 'group', 'o', sys('written in the outage'), sys('seen'))
    j2.noteTyped(RWS, 'group', 'o', sys('seen'))
    j2.requeueSent(RWS, RV2, () => false, RV1)
    expect(replay(j2.pending(RWS), sys('seen')).replayObjects.map((o) => o.name)).toEqual(['written in the outage'])
  })

  it('a comment or flow finding names its diagram; an object finding does not', () => {
    const out: Parameters<typeof noteCarriedOverride>[0] = []
    const overridden = [{ field: 'text', mine: 'mine', theirs: 'theirs' }]
    noteCarriedOverride(out, { kind: 'comment', id: 'c', revision: 2 }, { overridden }, { id: 'c', diagramId: 'B', text: 'mine' })
    noteCarriedOverride(out, { kind: 'flow', id: 'f', revision: 3 }, { deletedUnder: true }, { id: 'f', diagramId: 'B' })
    noteCarriedOverride(out, { kind: 'object', id: 'o', revision: 4 }, { overridden }, { id: 'o', diagramId: 'not-a-diagram-field' })
    expect(out.map((f) => f.diagramId)).toEqual(['B', 'B', undefined])
  })
})

// Cause (a) of the stale baseline (measured in the browser): a baseline for the
// carry only. The merge baseline — crash replay, the flows — must not move.
describe('the carry baseline (objects and connections only)', () => {
  const sys = (name: string) => ({ id: 'o', type: 'system', name }) as unknown as C4Object & Group
  const upsert = (journal: PendingEntityIntents, kind: string, id: string) =>
    journal.serialize(WS).find((r) => r.kind === kind && r.id === id) as SerializedEntityIntent & { baseline?: unknown; carryBaseline?: unknown }

  it('takes the latest value known on the server, and leaves the merge baseline as the capture gave it', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'object', 'o', sys('second'), sys('hydrated'), sys('written'))
    expect(upsert(journal, 'object', 'o')).toMatchObject({ baseline: { name: 'hydrated' }, carryBaseline: { name: 'written' } })
  })

  // A seed's advance of the journal record follows the seed's own
  // per-field decision (`local` against the edit base it used). A field the
  // series already wrote is not typed for the carry and must not get the
  // merge baseline's old value.
  it('advancing the carry baseline keeps a field the series already wrote as not typed', () => {
    const journal = new PendingEntityIntents()
    const obj = (name: string, description: string) => ({ id: 'o', type: 'system', name, description }) as unknown as C4Object
    journal.recordUpsert(WS, 'object', 'o', obj('Y', 'mine'), obj('X', 'd0'), obj('Y', 'd0'))
    expect(upsert(journal, 'object', 'o')).toMatchObject({ baseline: { name: 'X' }, carryBaseline: { name: 'Y' } })
    journal.advanceCarryBaseline(WS, 'object', 'o', obj('Y', 'colleague'), obj('Y', 'mine'), obj('X', 'd0'))
    const carry = upsert(journal, 'object', 'o').carryBaseline as { name: string; description: string }
    expect(carry.name, 'the written field is the server\'s, not the merge baseline\'s X').toBe('Y')
    expect(carry.description, 'the typed field keeps the carry\'s start').toBe('d0')
    // The written field stays at its carry value even when the remote has a
    // colleague's later value when the seed's edit base is the merge baseline
    // (X, no server copy known): the edit keeps Y, and a carry baseline at Z would
    // read Y as typed over the new version (21/12/2026;
    // the end-to-end case is rc15Carry.test.ts).
    journal.recordUpsert(WS, 'object', 'o', obj('Y', 'mine'), obj('X', 'd0'), obj('Y', 'd0'))
    journal.advanceCarryBaseline(WS, 'object', 'o', obj('Z', 'colleague'), obj('Y', 'mine'), obj('X', 'd0'))
    expect((upsert(journal, 'object', 'o').carryBaseline as { name: string }).name, 'typed against the edit base (the merge baseline here): kept').toBe('Y')
    // And a field typed against neither baseline takes the remote's value.
    const withTech = (name: string, description: string, technology: string) => ({ ...obj(name, description), technology }) as unknown as C4Object
    const fresh = new PendingEntityIntents()
    fresh.recordUpsert(WS, 'object', 'o', withTech('Y', 'mine', 't0'), withTech('X', 'd0', 't0'), withTech('Y', 'd0', 't0'))
    fresh.advanceCarryBaseline(WS, 'object', 'o', withTech('Y', 'colleague', 't1 by a colleague'), withTech('Y', 'mine', 't0'), withTech('X', 'd0', 't0'))
    expect((upsert(fresh, 'object', 'o').carryBaseline as { technology: string }).technology, 'untyped: the remote\'s').toBe('t1 by a colleague')
    // A field the seed's OWN edit base counts as typed (a cycle base that
    // differs from the merge baseline) keeps its carry value as well: the
    // seed kept this tab's value for it.
    const cycled = new PendingEntityIntents()
    cycled.recordUpsert(WS, 'object', 'o', withTech('Y', 'mine', 't0'), withTech('X', 'd0', 't0'), withTech('Y', 'd0', 't0'))
    cycled.advanceCarryBaseline(WS, 'object', 'o', withTech('Y', 'colleague', 't1 by a colleague'), withTech('Y', 'mine', 't0'), withTech('X', 'd0', 't-cycle'))
    expect((upsert(cycled, 'object', 'o').carryBaseline as { technology: string }).technology, 'typed against the edit base: kept').toBe('t0')
    // And the other way: when the seed's edit base is the server's copy of the
    // written value (a replay with a witness or substrate), the written field
    // is NOT typed against it, the seed moves the edit to a colleague's later
    // value, and the carry baseline follows: a stale carry value would make
    // the colleague's value read as this tab's at a carry.
    const served = new PendingEntityIntents()
    served.recordUpsert(WS, 'object', 'o', obj('Y', 'mine'), obj('X', 'd0'), obj('Y', 'd0'))
    served.advanceCarryBaseline(WS, 'object', 'o', obj('Z', 'colleague'), obj('Y', 'mine'), obj('Y', 'd0'))
    const after = upsert(served, 'object', 'o').carryBaseline as { name: string; description: string }
    expect(after.name, 'not typed against the edit base: the colleague\'s').toBe('Z')
    expect(after.description, 'typed against the edit base: kept').toBe('d0')
    // The snapshot and the MERGE baseline move with it: a crash replay then
    // asserts only what this tab kept, and a colleague's later value of a
    // moved field (written or untyped) stays.
    const crashed = new PendingEntityIntents()
    crashed.recordUpsert(WS, 'object', 'o', withTech('Y', 'mine', 't0'), withTech('X', 'd0', 't0'), withTech('Y', 'd0', 't0'))
    crashed.advanceCarryBaseline(WS, 'object', 'o', withTech('Z', 'd0', 't1'), withTech('Y', 'mine', 't0'), withTech('Y', 'd0', 't0'))
    const record = upsert(crashed, 'object', 'o') as unknown as { snapshot: Record<string, unknown>; baseline: Record<string, unknown> }
    expect(record.snapshot, 'the snapshot: moved fields the remote\'s, the typed one kept')
      .toMatchObject({ name: 'Z', description: 'mine', technology: 't1' })
    const replayed = mergeChangedFields(record.snapshot, record.baseline, withTech('Z2', 'd0', 't2') as unknown as Record<string, unknown>)
    expect({ name: replayed.name, description: replayed.description, technology: replayed.technology }, 'a crash replay over a colleague\'s later values')
      .toEqual({ name: 'Z2', description: 'mine', technology: 't2' })
  })

  it('keeps where an unreleased series started, and starts afresh once it is released', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'object', 'o', sys('Paym'), sys('Original'), sys('Original'))
    journal.markSent(WS, 'object', ['o'], journal.revisionNow, { workspace: 'L/V1', carriers: [{ documentId: 'd', heads: ['h'] }] })
    journal.recordUpsert(WS, 'object', 'o', sys('Payment'), sys('Original'), sys('Paym'))
    expect(upsert(journal, 'object', 'o').carryBaseline, 'the series started at Original').toMatchObject({ name: 'Original' })
    journal.markSent(WS, 'object', ['o'], journal.revisionNow, { workspace: 'L/V1', carriers: [{ documentId: 'd', heads: ['h2'] }] })
    journal.releaseSent(WS, 'L/V1', () => true)
    journal.recordUpsert(WS, 'object', 'o', sys('Payment API'), sys('Original'), sys('Payment'))
    expect(upsert(journal, 'object', 'o').carryBaseline, 'released: the last write').toMatchObject({ name: 'Payment' })
  })

  it('Baseline invariant: no other kind gets one, and their merge baseline is the one passed', () => {
    const journal = new PendingEntityIntents()
    const flow = (title: string) => ({ id: 'f', diagramId: 'D', title, steps: [] }) as unknown as Flow
    journal.recordUpsert(WS, 'flow', 'f', flow('first'), flow('before'))
    journal.recordUpsert(WS, 'flow', 'f', flow('second'), flow('first'))
    expect(upsert(journal, 'flow', 'f')).not.toHaveProperty('carryBaseline')
    expect(upsert(journal, 'flow', 'f').baseline, 'a flow’s baseline moves with each record').toMatchObject({ title: 'first' })
    journal.recordUpsert(WS, 'group', 'g', { id: 'g', name: 'b' } as never, { id: 'g', name: 'a' } as never)
    expect(upsert(journal, 'group', 'g')).not.toHaveProperty('carryBaseline')
  })

  it('a creation has none: the carry creates it whole', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'object', 'o', sys('new'), undefined, sys('anything'))
    expect(upsert(journal, 'object', 'o')).not.toHaveProperty('carryBaseline')
  })

  it('survives a reload', () => {
    const journal = new PendingEntityIntents()
    journal.recordUpsert(WS, 'connection', 'c', { id: 'c', label: 'b' } as never, { id: 'c', label: 'a' } as never, { id: 'c', label: 'w' } as never)
    const reloaded = new PendingEntityIntents()
    reloaded.hydrate(WS, journal.serialize(WS))
    expect(upsert(reloaded, 'connection', 'c').carryBaseline).toEqual({ id: 'c', label: 'w' })
  })
})

// Architect lens B1 / N1: with a carry baseline beside
// the merge baseline, a field the user did NOT type can differ between the
// snapshot and the carry baseline (a held record rebuilt from the merge
// baseline; a colleague's value adopted into the store mid-series). The carry
// writes only what the user typed: anything else is not theirs to carry.
describe('the carry writes only typed fields (architect B1, N1)', () => {
  it('an untyped field rebuilt from the merge baseline is not written back over the new version', () => {
    const decision = planCarriedUpsert({
      snapshot: { id: 'o', name: 'old', description: 'typed' },
      baseline: { id: 'o', name: 'mine, written before', description: 'd' },
      current: { id: 'o', name: 'mine, written before', description: 'd' },
      tombstoned: false, createIfAbsent: false, typed: ['description'],
    })
    expect(decision).toMatchObject({ write: true, value: { name: 'mine, written before', description: 'typed' } })
  })

  it('a colleague’s value adopted mid-series is not carried into the new version', () => {
    const decision = planCarriedUpsert({
      snapshot: { id: 'o', name: 'colleague, in the old version', description: 'typed' },
      baseline: { id: 'o', name: 'copied', description: 'd' },
      current: { id: 'o', name: 'copied', description: 'd' },
      tombstoned: false, createIfAbsent: false, typed: ['description'],
    })
    expect(decision).toMatchObject({ write: true, value: { name: 'copied', description: 'typed' } })
  })

  it('a record of an older build (typed names unknown) keeps the old rule: every changed field', () => {
    const decision = planCarriedUpsert({
      snapshot: { id: 'o', name: 'n2', description: 'd2' },
      baseline: { id: 'o', name: 'n', description: 'd' },
      current: { id: 'o', name: 'n', description: 'd' },
      tombstoned: false, createIfAbsent: false,
    })
    expect(decision).toMatchObject({ write: true, value: { name: 'n2', description: 'd2' } })
  })

  it('end to end through the replay planner: a carried record whose two baselines differ', () => {
    const intent = {
      workspaceKey: WS, revision: 7, recordedAt: 1, kind: 'object', op: 'upsert', id: 'o', carried: true,
      carriedTyped: ['description'],
      snapshot: { id: 'o', type: 'system', name: 'old', description: 'typed' },
      baseline: { id: 'o', type: 'system', name: 'old', description: 'd' },
      carryBaseline: { id: 'o', type: 'system', name: 'X', description: 'd' },
    } as unknown as SerializedEntityIntent
    const current = { id: 'o', type: 'system', name: 'X', description: 'd' } as unknown as C4Object
    const plan = planEntityIntentReplay({
      intents: [intent], currentObjects: new Map([['o', current]]), currentConnections: new Map(),
      deletedObjectIds: new Set(), deletedConnectionIds: new Set(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
    } as unknown as EntityIntentReplayInput)
    expect(plan.replayObjects).toHaveLength(1)
    expect(plan.replayObjects[0]).toMatchObject({ name: 'X', description: 'typed' })
  })
})

// Correctness lens N4: under selective sync a ModelMeta
// family map can be undefined — missing is not empty. A carried group edit
// there is neither offered as deleted nor acknowledged: it waits.
describe('a carried small-collection edit whose family map is not loaded waits (correctness N4)', () => {
  const carriedGroup = {
    workspaceKey: WS, revision: 3, recordedAt: 1, kind: 'group', op: 'upsert', id: 'g', carried: true,
    carriedTyped: ['name'], snapshot: { id: 'g', name: 'renamed' }, baseline: { id: 'g', name: 'seen' },
  } as unknown as SerializedEntityIntent
  const empty = () => ({ group: new Map(), domain: new Map(), tagSnapshot: new Map(), decisionRecord: new Map() })

  it('unloaded: no row, not acknowledged, nothing written', () => {
    const plan = planSmallCollectionIntentReplay({
      intents: [carriedGroup], current: empty(), deletedDecisionRecordIds: new Set(), unloaded: new Set(['group']),
    })
    expect(plan.overridden).toEqual([])
    expect(plan.satisfied).toEqual([])
    expect(plan.replayUpserts.group).toEqual([])
  })

  it('loaded and absent: a delete there, the typed patch offered back (F1)', () => {
    const plan = planSmallCollectionIntentReplay({ intents: [carriedGroup], current: empty(), deletedDecisionRecordIds: new Set() })
    expect(plan.overridden).toEqual([expect.objectContaining({ kind: 'group', id: 'g', deleted: expect.anything() })])
  })
})

// Correctness lens B1: the user edits an entity in the new
// version before its carried record was replayed (hydration, overlay
// materialisation, witnesses; the F3 deferral can hold it while offline). The
// re-edit is written first, as the store holds it; then what was typed in the
// old version is still offered, or written. Before the fix the re-edit took the
// carried record's place and the old version's value was neither.
describe('a re-edit before the carry was replayed keeps the carry (correctness B1)', () => {
  const sys = (name: string, description = 'd') => ({ id: 'o', type: 'system', name, description }) as unknown as C4Object & Group
  const V1K = 'L/V1'
  const V2K = 'L/V2'
  const plan = (journal: PendingEntityIntents, current: C4Object) => planEntityIntentReplay({
    intents: asEntities(journal.pending(WS)), currentObjects: new Map([['o', current]]), currentConnections: new Map(),
    deletedObjectIds: new Set(), deletedConnectionIds: new Set(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
  } as unknown as EntityIntentReplayInput)

  function carriedName(): PendingEntityIntents {
    const journal = new PendingEntityIntents()
    const r = journal.recordUpsert(WS, 'group', 'o', sys('typed in V1'), sys('seen'))
    journal.noteTyped(WS, 'group', 'o', sys('seen'))
    journal.markSent(WS, 'group', ['o'], r, { workspace: V1K, carriers: [{ documentId: 'shard', heads: ['h1'] }] })
    expect(journal.requeueSent(WS, V2K), 'void-run guard: carried').toHaveLength(1)
    return journal
  }
  /** The re-edit in V2, then the flush that writes it (as the store holds it). */
  function reEditAndFlush(journal: PendingEntityIntents, value: Group & C4Object, shown: Group & C4Object): void {
    journal.recordUpsert(WS, 'group', 'o', value, shown)
    journal.noteTyped(WS, 'group', 'o', shown)
    journal.markSent(WS, 'group', ['o'], journal.revisionNow, { workspace: V2K, carriers: [{ documentId: 'shard2', heads: ['h2'] }] })
  }

  it('V2 holds a colleague’s name: the V1 name is offered, the description typed in V2 stays written', () => {
    const journal = carriedName()
    reEditAndFlush(journal, sys('colleague', 'typed in V2'), sys('colleague'))
    expect(journal.pendingCount(WS), 'the carried record is still owed').toBe(1)
    const result = plan(journal, sys('colleague', 'typed in V2'))
    expect(result.overridden, 'the name typed in V1, silently dropped').toEqual([
      expect.objectContaining({ kind: 'object', id: 'o', fields: [{ field: 'name', mine: 'typed in V1', theirs: 'colleague' }] }),
    ])
    expect(result.replayObjects).toEqual([])
  })

  it('V2 still holds what the user saw: the V1 name is written beside the V2 description', () => {
    const journal = carriedName()
    reEditAndFlush(journal, sys('seen', 'typed in V2'), sys('seen'))
    const result = plan(journal, sys('seen', 'typed in V2'))
    expect(result.overridden ?? []).toEqual([])
    expect(result.replayObjects).toEqual([expect.objectContaining({ name: 'typed in V1', description: 'typed in V2' })])
  })

  it('the same field typed again in V2 is the user’s latest: nothing carried, nothing offered', () => {
    const journal = carriedName()
    reEditAndFlush(journal, sys('typed again in V2'), sys('colleague'))
    expect(journal.pendingCount(WS)).toBe(0)
    const result = plan(journal, sys('typed again in V2'))
    expect(result.overridden ?? []).toEqual([])
    expect(result.replayObjects).toEqual([])
  })

  it('while the newer record is pending, the planners see it alone; the carried one is counted', () => {
    const journal = carriedName()
    journal.recordUpsert(WS, 'group', 'o', sys('colleague', 'typed in V2'), sys('colleague'))
    journal.noteTyped(WS, 'group', 'o', sys('colleague'))
    expect(journal.pending(WS)).toEqual([expect.objectContaining({ snapshot: expect.objectContaining({ description: 'typed in V2' }) })])
    expect(journal.pending(WS)[0].carried).toBeUndefined()
    expect(journal.pendingCount(WS)).toBe(2)
    expect(journal.hasPending(WS)).toBe(true)
  })

  it('kept apart across a reload (persisted), then pending again when the newer record is written', () => {
    const journal = carriedName()
    journal.recordUpsert(WS, 'group', 'o', sys('colleague', 'typed in V2'), sys('colleague'))
    journal.noteTyped(WS, 'group', 'o', sys('colleague'))
    const reloaded = new PendingEntityIntents()
    reloaded.hydrate(WS, journal.serialize(WS))
    expect(reloaded.pendingCount(WS)).toBe(2)
    expect(reloaded.apartCount(WS)).toBe(1)
    let ready = 0
    reloaded.onCarriedReady(() => { ready += 1 })
    reloaded.markSent(WS, 'group', ['o'], reloaded.revisionNow, { workspace: V2K, carriers: [{ documentId: 'shard2', heads: ['h2'] }] })
    expect(ready, 'the bridge is told to replay').toBe(1)
    expect(reloaded.pending(WS)).toEqual([expect.objectContaining({ carried: true, snapshot: expect.objectContaining({ name: 'typed in V1' }) })])
  })

  it('an acknowledgement captured before the release does not retire the released record', () => {
    const journal = carriedName()
    journal.recordUpsert(WS, 'group', 'o', sys('colleague', 'typed in V2'), sys('colleague'))
    journal.noteTyped(WS, 'group', 'o', sys('colleague'))
    const captured = journal.revisionNow
    journal.acknowledge(WS, 'group', ['o'], captured)
    expect(journal.pendingCount(WS)).toBe(1)
    journal.acknowledge(WS, 'group', ['o'], captured)
    expect(journal.pending(WS)).toEqual([expect.objectContaining({ carried: true })])
  })

  it('QA3-U1 a second repoint while a record waits apart keeps both carries (kills keepApart overwrite)', () => {
    const journal = carriedName()
    journal.recordUpsert(WS, 'group', 'o', sys('seen', 'typed in V2'), sys('seen'))
    journal.noteTyped(WS, 'group', 'o', sys('seen'))
    expect(journal.apartCount(WS), 'void-run guard: apart').toBe(1)
    journal.markWritten(WS, 'group', ['o'], journal.revisionNow, 'b2', V2K)
    expect(journal.requeueSent(WS, 'L/V3'), 'void-run guard: the V2 record is carried to V3').toHaveLength(1)
    const before = { ...sys('seen', 'typed in V2'), technology: 'x' } as unknown as C4Object & Group
    journal.recordUpsert(WS, 'group', 'o', { ...before, technology: 'typed in V3' } as unknown as C4Object & Group, before)
    journal.noteTyped(WS, 'group', 'o', before)
    journal.markSent(WS, 'group', ['o'], journal.revisionNow, { workspace: 'L/V3', carriers: [{ documentId: 'shard3', heads: ['h3'] }] })
    const released = journal.pending(WS)
    expect(released).toHaveLength(1)
    expect(new Set(released[0].carriedTyped ?? [])).toEqual(new Set(['name', 'description']))
  })

  it('QA3-U2 an apart record hydrated without its newer record is pending again (kills the final hydrate loop removal)', () => {
    const journal = carriedName()
    journal.recordUpsert(WS, 'group', 'o', sys('colleague', 'typed in V2'), sys('colleague'))
    journal.noteTyped(WS, 'group', 'o', sys('colleague'))
    const onlyApart = journal.serialize(WS).filter((record) => (record as { apart?: true }).apart === true)
    expect(onlyApart, 'void-run guard').toHaveLength(1)
    const reloaded = new PendingEntityIntents()
    reloaded.hydrate(WS, onlyApart)
    expect(reloaded.apartCount(WS)).toBe(0)
    expect(reloaded.pending(WS)).toEqual([expect.objectContaining({ carried: true })])
  })

  it('the user deletes the entity in V2: the carried edit is moot and goes', () => {
    const journal = carriedName()
    journal.recordUpsert(WS, 'group', 'o', sys('colleague', 'typed in V2'), sys('colleague'))
    journal.recordDelete(WS, 'group', 'o')
    expect(journal.pending(WS)).toEqual([expect.objectContaining({ op: 'delete' })])
    expect(journal.pendingCount(WS)).toBe(1)
  })
})

// QA lens 2: the carry baseline of an unreleased series (kills E2b).
describe('QA2 carry baseline of an unreleased series', () => {
  const sys = (name: string) => ({ id: 'o', type: 'system', name }) as unknown as C4Object & Group
  it('QA2-P2 the second edit keeps the FIRST record carry baseline, not its merge baseline', () => {
    const journal = new EntityIntentsV4()
    // First edit: hydrated value "hydrated" (stale), colleague value "colleague" adopted, user typed "u1".
    journal.recordUpsert(WS, 'object', 'o', sys('u1'), sys('hydrated'), sys('colleague'))
    journal.noteTyped(WS, 'object', 'o', sys('colleague'))
    journal.markSent(WS, 'object', ['o'], journal.revisionNow, { workspace: 'L/V1', carriers: [{ documentId: 'd', heads: ['h'] }] })
    journal.recordUpsert(WS, 'object', 'o', sys('u2'), sys('hydrated'), sys('u1'))
    journal.noteTyped(WS, 'object', 'o', sys('u1'))
    const rec = journal.serialize(WS).find((r) => r.id === 'o') as unknown as { carryBaseline?: { name: string } }
    expect.soft(rec.carryBaseline?.name).toBe('colleague')
    // The default moves to V2, which still holds the pre-fork "hydrated" value
    // (the colleague's rename was made in V1 after the copy).
    journal.markSent(WS, 'object', ['o'], journal.revisionNow, { workspace: 'L/V1', carriers: [{ documentId: 'd', heads: ['h2'] }] })
    journal.requeueSent(WS, 'L/V2')
    const intents = journal.serialize(WS)
    const plan = planEntityIntentReplay({
      intents,
      currentObjects: new Map([['o', sys('hydrated')]]),
      currentConnections: new Map(),
      objectBatchIds: new Set(),
      connectionBatchIds: new Set(), currentGroupIds: new Set(),
      deletedObjectIds: new Set(),
      deletedConnectionIds: new Set(),
      witnessesReliable: true,
    } as never)
    // V2 does not hold what the user saw ("colleague"): offered, not written.
    expect(plan.overridden.map((f) => f.fields.map((x) => x.field)).flat()).toContain('name')
  })
})

// Freeze-3 lenses: probes P2 and P3 of the correctness lens
// (red on the frozen tree; the probes were the lens's own, not kept in the
// repository), and the architect's A11.
describe('freeze-3 lenses: the hold when the default comes back, and the apart stage', () => {
  const W = 'L::current'
  const sys = (name: string) => ({ id: 'o', type: 'system', name, description: 'd' }) as unknown as C4Object & Group
  const mark = (workspace: string, heads = ['h1']) => ({ workspace, carriers: [{ documentId: 'shard', heads }] })
  const plan = (j: PendingEntityIntents, current: C4Object) => planEntityIntentReplay({
    intents: asEntities(j.pending(W)), currentObjects: new Map([['o', current]]), currentConnections: new Map(),
    deletedObjectIds: new Set(), deletedConnectionIds: new Set(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
  } as unknown as EntityIntentReplayInput)
  function editFlushedIntoV1(j: PendingEntityIntents, name: string): void {
    const r = j.recordUpsert(W, 'group', 'o', sys(name), sys('seen'))
    j.noteTyped(W, 'group', 'o', sys('seen'))
    j.markSent(W, 'group', ['o'], r, mark('L/V1'))
  }

  it('the default back on V1 (V1 → V2 → V1) forgets what the hold kept, and V1 work is no longer kept for a later version (architect A1, P2)', () => {
    const j = new PendingEntityIntents()
    j.holdReleasesIn(W, 'L/V1')
    editFlushedIntoV1(j, 'confirmed while V2 was the default')
    expect(j.releaseSent(W, 'L/V1', () => true)).toBe(1)
    expect(j.heldCount(W), 'void-run guard: kept while the default was V2').toBe(1)
    expect(j.forgetHeldIn(W, 'L/V1')).toBe(1)
    expect(j.holdingFor(W)).toBeNull()
    editFlushedIntoV1(j, 'confirmed while V1 is the default again')
    j.releaseSent(W, 'L/V1', () => true)
    expect({ held: j.heldCount(W), carried: j.requeueSent(W, 'L/V3') }).toEqual({ held: 0, carried: [] })
  })

  it('a hold on ANOTHER version is not lifted by its neighbour coming back', () => {
    const j = new PendingEntityIntents()
    j.holdReleasesIn(W, 'L/V1')
    editFlushedIntoV1(j, 'kept')
    j.releaseSent(W, 'L/V1', () => true)
    expect(j.forgetHeldIn(W, 'L/V9')).toBe(0)
    expect(j.holdingFor(W)).toBe('L/V1')
    expect(j.heldCount(W)).toBe(1)
  })

  it('hydrate releases an apart record against the SENT record of its key: the user’s own later value is not offered back (correctness N-2, P3)', () => {
    const a = new PendingEntityIntents()
    const r = a.recordUpsert(W, 'group', 'o', sys('typed in V1'), sys('seen'))
    a.noteTyped(W, 'group', 'o', sys('seen'))
    a.markSent(W, 'group', ['o'], r, mark('L/V1'))
    expect(a.requeueSent(W, 'L/V2')).toHaveLength(1)
    a.recordUpsert(W, 'group', 'o', sys('typed again in V2'), sys('colleague'))
    a.noteTyped(W, 'group', 'o', sys('colleague'))
    const disk = a.serialize(W)
    expect(disk.some((x) => (x as { apart?: true }).apart === true), 'void-run guard: an apart record').toBe(true)
    const b = new PendingEntityIntents()
    b.hydrate(W, disk.filter((x) => !(x as { apart?: true }).apart))
    b.markSent(W, 'group', ['o'], b.revisionNow, mark('L/V2', ['h2']))
    b.hydrate(W, disk)
    expect(plan(b, sys('typed again in V2')).overridden ?? []).toEqual([])
  })

  it('forgetPinnedElsewhere puts back the apart record of a dropped pending one (architect A11)', () => {
    const a = new PendingEntityIntents()
    const r = a.recordUpsert(W, 'group', 'o', sys('typed in V1'), sys('seen'))
    a.noteTyped(W, 'group', 'o', sys('seen'))
    a.markSent(W, 'group', ['o'], r, mark('L/V1'))
    a.requeueSent(W, 'L/V2')
    a.recordUpsert(W, 'group', 'o', sys('pinned edit'), sys('seen'))
    a.noteTyped(W, 'group', 'o', sys('seen'))
    const disk = a.serialize(W).map((x) => (x as { apart?: true }).apart ? x : { ...x, pinnedWorkspaceKey: 'L/VX' })
    const b = new PendingEntityIntents()
    b.hydrate(W, disk as SerializedEntityIntent[])
    expect(b.pending(W).some((x) => x.carried === true), 'void-run guard: still apart behind the pinned record').toBe(false)
    expect(b.forgetPinnedElsewhere(W, 'L/V2')).toBe(1)
    expect(b.pending(W).filter((x) => x.carried === true).map((x) => x.id)).toEqual(['o'])
  })
})

// the default-version carry work freeze 5 (coordinator decision A, 18/12): the G1 hold reaches the
// disk as a stamp on the SENT records it keeps (`keptByHold`). The three risks
// the decision named, each red before the stamp existed.
describe('the G1 hold survives a reload (freeze 5)', () => {
  const V1 = 'L/V1'
  const V2 = 'L/V2'
  const carrier = (documentId: string) => ({ documentId, heads: [`h-${documentId}`] })
  const sentTo = (journal: PendingEntityIntents, ws: string, id: string, workspace: string) => {
    journal.recordUpsert(ws, 'group', id, grp(id, `typed ${id}`))
    journal.markSent(ws, 'group', [id], journal.revisionNow, { workspace, carriers: [carrier(`shard-${id}`)] })
  }
  const stamps = (records: readonly SerializedEntityIntent[]) =>
    records.filter((record) => record.keptByHold === true || typeof record.heldIn === 'string').map((record) => record.id).sort()

  it('a record SENT before the hold, and one SENT during it, are both stamped and survive serialize → hydrate', () => {
    const journal = new PendingEntityIntents()
    const ws = `${WS}:hold-stamp`
    sentTo(journal, ws, 'before', V1)
    expect(journal.holdReleasesIn(ws, V1), 'the hold stamps what V1 has not confirmed yet').toBe(1)
    sentTo(journal, ws, 'during', V1)
    sentTo(journal, ws, 'elsewhere', V2)
    expect(stamps(journal.serialize(ws))).toEqual(['before', 'during'])
    // A fresh page: nothing in memory, the journal read back.
    const reloaded = new PendingEntityIntents()
    reloaded.hydrate(ws, journal.serialize(ws))
    expect(reloaded.holdingFor(ws), 'the session hold itself is not persisted').toBeNull()
    expect(reloaded.releaseSent(ws, V1, () => true)).toBe(2)
    expect(reloaded.heldCount(ws), 'V1 confirmed them: kept for the default, not forgotten').toBe(2)
    expect(reloaded.requeueSent(ws, V2).sort(), 'and carried').toEqual(['group:before', 'group:during'])
  })

  it('a stop lifts the session hold and keeps the stamps; a record SENT after it is not stamped', () => {
    const journal = new PendingEntityIntents()
    const ws = `${WS}:hold-stop`
    journal.holdReleasesIn(ws, V1)
    sentTo(journal, ws, 'during', V1)
    expect(journal.holdReleasesIn(ws, null)).toBe(0)
    sentTo(journal, ws, 'after', V1)
    expect(stamps(journal.serialize(ws))).toEqual(['during'])
  })

  it('risk 2: no stamp and no kept record outlives its use — after the carry, and after the default came back (A1)', () => {
    const carried = new PendingEntityIntents()
    const ws = `${WS}:hold-end`
    carried.holdReleasesIn(ws, V1)
    sentTo(carried, ws, 'confirmed', V1)
    sentTo(carried, ws, 'unconfirmed', V1)
    carried.releaseSent(ws, V1, (c) => c.documentId === 'shard-confirmed')
    expect(stamps(carried.serialize(ws)), 'void-run guard: one kept, one stamped').toEqual(['confirmed', 'unconfirmed'])
    carried.holdReleasesIn(ws, null)
    carried.requeueSent(ws, V2)
    expect(stamps(carried.serialize(ws)), 'after the carry').toEqual([])

    const back = new PendingEntityIntents()
    back.holdReleasesIn(ws, V1)
    sentTo(back, ws, 'confirmed', V1)
    sentTo(back, ws, 'unconfirmed', V1)
    back.releaseSent(ws, V1, (c) => c.documentId === 'shard-confirmed')
    expect(back.forgetHeldIn(ws, V1), 'the kept record and the stamp').toBe(2)
    expect(stamps(back.serialize(ws)), 'after the default came back').toEqual([])
    expect(back.releaseSent(ws, V1, () => true), 'an ordinary SENT record again: released').toBe(1)
    expect(back.serialize(ws)).toEqual([])
  })

  it('risk 1: a stale stamp read back is forgotten by forgetHeldIn, and nothing is carried', () => {
    const before = new PendingEntityIntents()
    const ws = `${WS}:hold-stale`
    before.holdReleasesIn(ws, V1)
    sentTo(before, ws, 'stamped', V1)
    const reloaded = new PendingEntityIntents()
    reloaded.hydrate(ws, before.serialize(ws))
    expect(reloaded.forgetHeldIn(ws, V1)).toBe(1)
    expect(reloaded.releaseSent(ws, V1, () => true)).toBe(1)
    expect(reloaded.heldCount(ws)).toBe(0)
    expect(reloaded.requeueSent(ws, V2), 'nothing carried').toEqual([])
  })

  it('lens 5 N1: two copies SENT to one version keep the stamp either carries, on a tie and against a newer copy', () => {
    const ws = `${WS}:hold-merge`
    const source = new PendingEntityIntents()
    source.holdReleasesIn(ws, V1)
    sentTo(source, ws, 'o', V1)
    const stamped = source.serialize(ws)[0]!
    const { keptByHold: _kept, ...plain } = stamped
    // A tie: the unstamped copy adopted first.
    const tie = new PendingEntityIntents()
    tie.hydrate(ws, [plain as SerializedEntityIntent, stamped])
    expect(stamps(tie.serialize(ws)), 'tie').toEqual(['o'])
    // A newer unstamped copy over the stamped one.
    const newer = new PendingEntityIntents()
    newer.hydrate(ws, [stamped, { ...plain, recordedAt: plain.recordedAt + 1, revision: plain.revision + 1 } as SerializedEntityIntent])
    expect(stamps(newer.serialize(ws)), 'newer').toEqual(['o'])
    // Control: a copy SENT to another version does not inherit it.
    const elsewhere = new PendingEntityIntents()
    elsewhere.hydrate(ws, [stamped, { ...plain, recordedAt: plain.recordedAt + 1, revision: plain.revision + 1, sent: { workspace: V2, carriers: [carrier('v2')] } } as SerializedEntityIntent])
    expect(stamps(elsewhere.serialize(ws)), 'control').toEqual([])
  })

  it('risk 3: two tabs of one profile keep their own stamps on disk, and the adopted journal carries each record once', async () => {
    const store = createMemoryKvStore()
    const ws = `${WS}:hold-tabs`
    const siblingKey = 'pending-entity-intents:v4:tab:sibling-tab'
    // The sibling tab: the same record (it adopted it once) and one of its own,
    // both stamped.
    const sibling = new PendingEntityIntents()
    sibling.holdReleasesIn(ws, V1)
    sentTo(sibling, ws, 'shared', V1)
    sentTo(sibling, ws, 'siblings', V1)
    const siblingJournal = sibling.serialize(ws)
    await store.set(siblingKey, siblingJournal)
    await store.update<string[]>('pending-entity-intents:v4:tabs', (tabs) => [...(tabs ?? []), 'sibling-tab'])
    // This tab: the shared record, stamped too.
    pendingEntityIntents.holdReleasesIn(ws, V1)
    sentTo(pendingEntityIntents, ws, 'shared', V1)
    pendingEntityIntents.holdReleasesIn(ws, null)
    await persistEntityIntents(store, ws)
    expect(await store.get(siblingKey), 'this tab never writes the sibling\'s key').toEqual(siblingJournal)
    expect(stamps(await store.get<SerializedEntityIntent[]>(`pending-entity-intents:v5:tab:${entityIntentTabId}`) ?? [])).toEqual(['shared'])
    // A reload of this tab adopts both journals.
    pendingEntityIntents.__forgetInMemoryForTest(ws)
    await hydrateEntityIntents(store, ws)
    expect(stamps(pendingEntityIntents.serialize(ws)), 'one record per entity, both stamps kept').toEqual(['shared', 'siblings'])
    expect(pendingEntityIntents.releaseSent(ws, V1, () => true)).toBe(2)
    expect(pendingEntityIntents.requeueSent(ws, V2).sort(), 'each carried once').toEqual(['group:shared', 'group:siblings'])
    expect(stamps(pendingEntityIntents.serialize(ws))).toEqual([])
    await persistEntityIntents(store, ws)
    const own = await store.get<SerializedEntityIntent[]>(`pending-entity-intents:v5:tab:${entityIntentTabId}`)
    expect(stamps(own ?? []), 'nothing stamped left on disk').toEqual([])
    expect(await store.get(siblingKey) ?? [], 'the adopted key is emptied').toEqual([])
    pendingEntityIntents.__forgetInMemoryForTest(ws)
    await flushEntityIntentPersistence(store, ws)
  })
})

// the default-version carry work freeze 7 (coordinator decision O1, 18/12): a hold belongs to its tab
// while that tab lives. Tab A is a second journal (`new PendingEntityIntents('tab-A')`)
// writing its own per-tab key; this module's journal is tab C, which adopts.
describe('a live tab keeps its own hold: no second carry by a sibling (freeze 7)', () => {
  const V1 = 'L/V1'
  const V2 = 'L/V2'
  const A_KEY = 'pending-entity-intents:v4:tab:tab-A'
  const carrier = (documentId: string) => ({ documentId, heads: [`h-${documentId}`] })
  /** Tab A: X kept (confirmed by V1), Y stamped (SENT to V1, not confirmed yet). */
  async function tabAHolding(ws: string) {
    const store = createMemoryKvStore()
    const a = new PendingEntityIntents('tab-A')
    a.holdReleasesIn(ws, V1)
    for (const id of ['x', 'y']) {
      a.recordUpsert(ws, 'group', id, grp(id, `typed in A ${id}`))
      a.markSent(ws, 'group', [id], a.revisionNow, { workspace: V1, carriers: [carrier(`shard-${id}`)] })
    }
    a.releaseSent(ws, V1, (c) => c.documentId === 'shard-x')
    expect(a.serialize(ws).map((r) => [r.id, r.heldIn ?? (r.keptByHold ? 'stamped' : 'sent'), r.keptBy]), 'void-run guard')
      .toEqual([['y', 'stamped', 'tab-A'], ['x', 'L/V1', 'tab-A']])
    await store.set(A_KEY, a.serialize(ws))
    await store.update<string[]>('pending-entity-intents:v4:tabs', (tabs) => [...(tabs ?? []), 'tab-A'])
    return { store, a }
  }
  const locks = (held: string[]) => vi.stubGlobal('navigator', {
    ...globalThis.navigator,
    locks: { query: async () => ({ held: held.map((name) => ({ name, mode: 'exclusive' })) }), request: async () => undefined },
  })
  afterEach(() => vi.unstubAllGlobals())
  /** Tab C adopts, V1 confirms everything, C follows V2: what C carries. */
  async function tabCCarries(ws: string, store: ReturnType<typeof createMemoryKvStore>): Promise<string[]> {
    await hydrateEntityIntents(store, ws)
    pendingEntityIntents.releaseSent(ws, V1, () => true)
    const carried = pendingEntityIntents.requeueSent(ws, V2).sort()
    // What the bridge does after a release and a carry: the journal written.
    await persistEntityIntents(store, ws)
    pendingEntityIntents.__forgetInMemoryForTest(ws)
    return carried
  }

  it('A alive: C carries neither X nor Y; A carries both, once', async () => {
    const ws = `${WS}:live-a`
    const { store, a } = await tabAHolding(ws)
    locks([`${TAB_ALIVE_LOCK_PREFIX}tab-A`])
    expect(await tabCCarries(ws, store), 'carried by the adopting tab').toEqual([])
    a.releaseSent(ws, V1, () => true)
    expect(a.requeueSent(ws, V2).sort(), 'carried by its owner').toEqual(['group:x', 'group:y'])
  })

  it('a record adopted unstamped AFTER the hold was set is kept as this tab\'s own', () => {
    const ws = `${WS}:kept-unstamped`
    const a = new PendingEntityIntents('tab-A')
    a.holdReleasesIn(ws, V1)
    a.recordUpsert(ws, 'group', 'z', grp('z', 'typed z'))
    a.markSent(ws, 'group', ['z'], a.revisionNow, { workspace: V1, carriers: [carrier('shard-z')] })
    const unstamped = a.serialize(ws).map(({ keptByHold: _k, keptBy: _b, ...r }) => r) as SerializedEntityIntent[]
    const b = new PendingEntityIntents('tab-B')
    b.holdReleasesIn(ws, V1)
    b.hydrate(ws, unstamped)
    b.releaseSent(ws, V1, () => true)
    expect(b.serialize(ws).map((r) => [r.id, r.heldIn, r.keptBy])).toEqual([['z', V1, 'tab-B']])
  })

  it('records SENT BEFORE the hold starts are stamped as the holding tab\'s own: a sibling adopting them carries nothing (QA 7 Q5)', async () => {
    const ws = `${WS}:sent-before-hold`
    const store = createMemoryKvStore()
    const a = new PendingEntityIntents('tab-A')
    a.recordUpsert(ws, 'group', 'w', grp('w', 'typed in A w'))
    a.markSent(ws, 'group', ['w'], a.revisionNow, { workspace: V1, carriers: [carrier('shard-w')] })
    expect(a.holdReleasesIn(ws, V1), 'void-run guard: stamped by the hold').toBe(1)
    expect(a.serialize(ws).map((r) => r.keptBy)).toEqual(['tab-A'])
    await store.set(A_KEY, a.serialize(ws))
    await store.update<string[]>('pending-entity-intents:v4:tabs', (tabs) => [...(tabs ?? []), 'tab-A'])
    locks([`${TAB_ALIVE_LOCK_PREFIX}tab-A`])
    expect(await tabCCarries(ws, store)).toEqual([])
  })

  it('control, A dead (reloaded or crashed: no lock): C carries both (P2 stays green)', async () => {
    const ws = `${WS}:dead-a`
    const { store } = await tabAHolding(ws)
    locks([`${TAB_ALIVE_LOCK_PREFIX}some-other-tab`])
    expect(await tabCCarries(ws, store)).toEqual(['group:x', 'group:y'])
  })

  it('no Web Locks in the browser: every hold is honoured, the behaviour before the lock', async () => {
    const ws = `${WS}:no-locks`
    const { store } = await tabAHolding(ws)
    vi.stubGlobal('navigator', { ...globalThis.navigator, locks: undefined })
    expect(await liveEntityIntentTabs()).toEqual(new Set())
    expect(await tabCCarries(ws, store)).toEqual(['group:x', 'group:y'])
  })

  it('A alive at C\'s adoption, then A is discarded without writing its journal again: X and Y stay on A\'s key, the next page carries them (lens 7 B2)', async () => {
    const ws = `${WS}:live-then-discarded`
    const { store } = await tabAHolding(ws)
    locks([`${TAB_ALIVE_LOCK_PREFIX}tab-A`])
    expect(await tabCCarries(ws, store)).toEqual([])
    expect(((await store.get<SerializedEntityIntent[]>(A_KEY)) ?? []).map((r) => r.id).sort(), 'A\'s key keeps what C left to A').toEqual(['x', 'y'])
    expect(await store.get<string[]>('pending-entity-intents:v4:tabs'), 'A stays in the registry').toContain('tab-A')
    // A is discarded (its memory and its lock are gone); a later page adopts.
    locks([])
    expect(await tabCCarries(ws, store), 'X and Y reach V2, once').toEqual(['group:x', 'group:y'])
  })

  it('ownership moves to the adopting tab: A dies, A\' adopts, then E opens while A\' lives — E carries nothing (lens 7 B1)', async () => {
    const ws = `${WS}:a-then-a2-then-e`
    const { store } = await tabAHolding(ws)
    locks([])
    await hydrateEntityIntents(store, ws)
    await persistEntityIntents(store, ws)
    const own = ((await store.get<SerializedEntityIntent[]>(`pending-entity-intents:v5:tab:${entityIntentTabId}`)) ?? [])
    expect(own.map((r) => [r.id, r.keptBy]).sort(), 'A\' owns what it adopted').toEqual([['x', entityIntentTabId], ['y', entityIntentTabId]])
    // E, another page, adopts while A' is alive.
    expect(withoutLiveTabsHolds(own, new Set([entityIntentTabId]), 'tab-E'), 'E keeps none of A\'s holds').toEqual([])
    expect(heldByLiveTabs(own, new Set([entityIntentTabId]), 'tab-E').map((r) => r.id).sort(), 'they stay on A\'s key').toEqual(['x', 'y'])
    pendingEntityIntents.__forgetInMemoryForTest(ws)
  })

  it('C adopts from a live A and then holds V1 itself (G1): it re-stamps nothing of A\'s (lens 7 architect B2)', async () => {
    const ws = `${WS}:c-holds-too`
    const { store, a } = await tabAHolding(ws)
    locks([`${TAB_ALIVE_LOCK_PREFIX}tab-A`])
    await hydrateEntityIntents(store, ws)
    pendingEntityIntents.holdReleasesIn(ws, V1)
    pendingEntityIntents.releaseSent(ws, V1, () => true)
    expect(pendingEntityIntents.requeueSent(ws, V2), 'carried by C').toEqual([])
    pendingEntityIntents.holdReleasesIn(ws, null)
    pendingEntityIntents.__forgetInMemoryForTest(ws)
    a.releaseSent(ws, V1, () => true)
    expect(a.requeueSent(ws, V2).sort(), 'carried by A, once').toEqual(['group:x', 'group:y'])
  })
})
