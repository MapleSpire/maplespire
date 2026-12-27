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

// From the QA lens's probe: fields carried into a new default version.
// Each test states what the earlier carry rule allows: only a field typed DURING THE WAIT, or
// one the old version says it never received, replaces a colleague's value.

import { describe, expect, it } from 'vitest'
import type { C4Object, Comment, Group } from '../../types'
import {
  PendingEntityIntents,
  planDiagramCollectionIntentReplay,
  planEntityIntentReplay,
  planSmallCollectionIntentReplay,
} from './entityIntents'
import { DiagramCollectionCapture } from './diagramCollectionCapture'
import { SmallCollectionCapture } from './smallCollectionCapture'

const WS = 'L/current'
const V1 = 'L/V1'
const V2 = 'L/V2'
const object = (name: string, description: string) => ({ id: 'o', type: 'system', name, description }) as unknown as C4Object

function planObjects(journal: PendingEntityIntents, current: C4Object) {
  return planEntityIntentReplay({
    intents: journal.pending(WS), currentObjects: new Map([['o', current]]), currentConnections: new Map(),
    deletedObjectIds: new Set(), deletedConnectionIds: new Set(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
  })
}

/** A rename made while connected and SENT to V1 (possibly delivered: the
 * confirmation round had not run), then the network goes, then a description
 * typed during the wait. */
function renameThenOfflineDescription(secondStage: 'sent' | 'written') {
  let connected = true
  const journal = new PendingEntityIntents()
  journal.trackConnection(() => connected)
  const seen = object('seen', 'seen')
  const renamed = object('renamed online', 'seen')
  let revision = journal.recordUpsert(WS, 'object', 'o', renamed, seen)
  journal.noteTyped(WS, 'object', 'o', seen)
  journal.markWritten(WS, 'object', ['o'], revision, 'b1', V1)
  journal.markSent(WS, 'object', ['o'], revision, { workspace: V1, carriers: [{ documentId: 'shard', heads: ['h1'] }] })
  connected = false
  const described = object('renamed online', 'typed offline')
  // Baseline: the render, still the boot's view (no re-render while offline).
  revision = journal.recordUpsert(WS, 'object', 'o', described, seen)
  journal.noteTyped(WS, 'object', 'o', renamed)
  journal.markWritten(WS, 'object', ['o'], revision, 'b2', V1)
  if (secondStage === 'sent') {
    journal.markSent(WS, 'object', ['o'], revision, { workspace: V1, carriers: [{ documentId: 'shard', heads: ['h2'] }] })
  }
  return journal
}

describe('QA the default-version placement work: a field typed BEFORE the wait is not forced over a colleague', () => {
  const colleague = object('colleague renamed in V2', 'seen')

  it('old version could NOT be asked, second edit SENT: only the offline field is forced (control)', () => {
    const journal = renameThenOfflineDescription('sent')
    journal.requeueSent(WS, V2)
    expect(planObjects(journal, colleague).replayObjects).toEqual([object('colleague renamed in V2', 'typed offline')])
  })

  it('old version ANSWERED it lacks the latest heads (it may hold h1): the online rename must not be forced', () => {
    const journal = renameThenOfflineDescription('sent')
    // V1 holds h1 (the rename) but not h2: the per-document question asks
    // only about the latest heads, so V1 is « answered ».
    journal.releaseSent(WS, V1, (carrier) => carrier.heads[0] === 'h1')
    journal.requeueSent(WS, V2, (workspace, carrier) => workspace === V1 && carrier.heads[0] === 'h2')
    expect(planObjects(journal, colleague).replayObjects).toEqual([object('colleague renamed in V2', 'typed offline')])
  })

  it('second edit WRITTEN into V1 but not SENT yet (stop flush still running): the online rename must not be forced', () => {
    const journal = renameThenOfflineDescription('written')
    journal.requeueSent(WS, V2)
    expect(planObjects(journal, colleague).replayObjects).toEqual([object('colleague renamed in V2', 'typed offline')])
  })
})

describe('QA the default-version placement work: a colleague value received by remote reseed is not « typed »', () => {
  it('comment: a pending user edit overlaid on the store, then a colleague resolves it remotely', () => {
    const capture = new DiagramCollectionCapture()
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const c0: Comment = {
      id: 'c', diagramId: 'd', type: 'question', text: 'seen', position: { x: 0, y: 0 }, author: 'me',
      createdAt: '2026-12-17T00:00:00Z', resolved: false, pinned: false, replies: [],
    }
    capture.seed({ comment: [c0], flow: [] })
    const typed = { ...c0, text: 'typed' }
    capture.diff({ comment: [typed], flow: [] }, journal, WS)
    // Remote projection: durable value now resolved by a colleague; the store
    // shows the overlay (the pending intent's snapshot, same ref).
    capture.seed({ comment: [{ ...c0, resolved: true }], flow: [] })
    // Any later user tick runs the diff over the same slice.
    capture.diff({ comment: [typed], flow: [] }, journal, WS)
    const record = journal.pending(WS)[0] as { typed?: string[] }
    expect(record.typed).toEqual(['text'])
  })

  it('comment: the same once the user’s edit was SENT and not confirmed yet', () => {
    const capture = new DiagramCollectionCapture()
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const c0: Comment = {
      id: 'c', diagramId: 'd', type: 'question', text: 'seen', position: { x: 0, y: 0 }, author: 'me',
      createdAt: '2026-12-17T00:00:00Z', resolved: false, pinned: false, replies: [],
    }
    capture.seed({ comment: [c0], flow: [] })
    const typed = { ...c0, text: 'typed' }
    capture.diff({ comment: [typed], flow: [] }, journal, WS)
    journal.markSent(WS, 'comment', ['c'], journal.revisionNow, { workspace: V1, carriers: [{ documentId: 'shard', heads: ['h1'] }] })
    capture.seed({ comment: [{ ...c0, resolved: true }], flow: [] })
    capture.diff({ comment: [{ ...typed, pinned: true }], flow: [] }, journal, WS)
    expect((journal.pending(WS)[0] as { typed?: string[] }).typed).toEqual(['text', 'pinned'])
  })

  it('comment carried: the flag a colleague set is neither typed nor forced', () => {
    const capture = new DiagramCollectionCapture()
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const c0: Comment = {
      id: 'c', diagramId: 'd', type: 'question', text: 'seen', position: { x: 0, y: 0 }, author: 'me',
      createdAt: '2026-12-17T00:00:00Z', resolved: false, pinned: false, replies: [],
    }
    capture.seed({ comment: [c0], flow: [] })
    const typed = { ...c0, text: 'typed' }
    capture.diff({ comment: [typed], flow: [] }, journal, WS)
    capture.seed({ comment: [{ ...c0, resolved: true }], flow: [] })
    capture.diff({ comment: [typed], flow: [] }, journal, WS)
    journal.markSent(WS, 'comment', ['c'], journal.revisionNow, { workspace: V1, carriers: [{ documentId: 'shard', heads: ['h9'] }] })
    // Proved never received: what the user typed is written, nothing else.
    journal.requeueSent(WS, V2, (workspace) => workspace === V1)
    const there = { ...c0, resolved: true, pinned: true }
    const plan = planDiagramCollectionIntentReplay({
      intents: journal.pending(WS), activeDiagramId: 'd',
      current: { comment: new Map([['c', there as unknown as Record<string, unknown>]]), flow: new Map() },
    })
    // What this lot decides: only `text` is written whatever V2 holds.
    expect(journal.pending(WS)[0]?.undelivered).toEqual(['text'])
    expect(plan.replayUpserts.comment?.[0]).toMatchObject({ text: 'typed', pinned: true })
    // `resolved` then follows the conflict-averse rule that predates the lot
    // (`planCarriedUpsert`): the snapshot still shows the overlay's
    // `false`, the reseeded baseline `true`, and V2 kept `true` — so it is
    // written back. Recorded in the measure, not this lot's change.
  })

  it('group: a colleague’s value the store shows after a reseed is not typed by the user’s next edit (review I-b)', () => {
    const capture = new SmallCollectionCapture()
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const g0 = { id: 'g', name: 'seen', color: 'blue' } as unknown as Group
    capture.seed({ group: [g0], domain: [], tagSnapshot: [], decisionRecord: [] })
    capture.diff({ group: [{ ...g0, name: 'mine' } as Group], domain: [], tagSnapshot: [], decisionRecord: [] }, journal, WS)
    const theirs = { ...g0, name: 'mine', color: 'red' } as Group
    capture.seed({ group: [theirs], domain: [], tagSnapshot: [], decisionRecord: [] })
    capture.diff({ group: [{ ...theirs, name: 'mine again' } as Group], domain: [], tagSnapshot: [], decisionRecord: [] }, journal, WS)
    expect((journal.pending(WS)[0] as { typed?: string[] }).typed).toEqual(['name'])
  })

  it('comment: a colleague’s flag the store shows after a reseed is not typed by the user’s next edit (F17)', () => {
    const capture = new DiagramCollectionCapture()
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const c0: Comment = {
      id: 'c', diagramId: 'd', type: 'question', text: 'seen', position: { x: 0, y: 0 }, author: 'me',
      createdAt: '2026-12-17T00:00:00Z', resolved: false, pinned: false, replies: [],
    }
    capture.seed({ comment: [c0], flow: [] })
    capture.diff({ comment: [{ ...c0, text: 'typed' }], flow: [] }, journal, WS)
    journal.markSent(WS, 'comment', ['c'], journal.revisionNow, { workspace: V1, carriers: [{ documentId: 'shard', heads: ['h1'] }] })
    // SENT: the store holds the durable value, the user's text and the colleague's flag.
    const theirs = { ...c0, text: 'typed', resolved: true }
    capture.seed({ comment: [theirs], flow: [] })
    capture.diff({ comment: [{ ...theirs, pinned: true }], flow: [] }, journal, WS)
    expect((journal.pending(WS)[0] as { typed?: string[] }).typed).toEqual(['text', 'pinned'])
  })

  it('group: same pattern through the small-collection capture', () => {
    const capture = new SmallCollectionCapture()
    const journal = new PendingEntityIntents()
    journal.trackConnection(() => true)
    const g0 = { id: 'g', name: 'seen', color: 'blue' } as unknown as Group
    capture.seed({ group: [g0], domain: [], tagSnapshot: [], decisionRecord: [] })
    const typed = { ...g0, name: 'typed' } as Group
    capture.diff({ group: [typed], domain: [], tagSnapshot: [], decisionRecord: [] }, journal, WS)
    capture.seed({ group: [{ ...g0, color: 'red' } as Group], domain: [], tagSnapshot: [], decisionRecord: [] })
    capture.diff({ group: [typed], domain: [], tagSnapshot: [], decisionRecord: [] }, journal, WS)
    journal.markSent(WS, 'group', ['g'], journal.revisionNow, { workspace: V1, carriers: [{ documentId: 'shard', heads: ['h9'] }] })
    // Proved never received: what the user typed is written, nothing else.
    journal.requeueSent(WS, V2, (workspace) => workspace === V1)
    const current = { group: new Map([['g', { ...g0, color: 'green' } as unknown as Record<string, unknown>]]), domain: new Map(), tagSnapshot: new Map(), decisionRecord: new Map() }
    const plan = planSmallCollectionIntentReplay({ intents: journal.pending(WS), current: current as never, deletedDecisionRecordIds: new Set() })
    expect(plan.replayUpserts.group).toEqual([{ ...g0, name: 'typed', color: 'green' }])
  })
})
