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

// the default-version carry work QA lens probes (findings F1, F2, F3), written by the executing QA lens
// against the frozen tree, where every one was RED; each asserts what the default-version carry rule
// Q1-A requires of a carried patch whose entity the new version lacks.

import { describe, expect, it } from 'vitest'
import type { C4Object } from '../../types'
import {
  PendingEntityIntents,
  planCarriedUpsert,
  planDiagramCollectionIntentReplay,
  planEntityIntentReplay,
  planSmallCollectionIntentReplay,
  type EntityIntentKind,
  type SerializedEntityIntent,
} from './entityIntents'
import { planDiagramStubReplay } from './diagramStubCapture'

const WS = 'L/current'
const V1 = 'L/V1'
const V2 = 'L/V2'

/** One typed edit of `kind:id`, SENT to V1, then the tab follows V2. */
function carried(kind: EntityIntentKind, id: string, seen: Record<string, unknown> | undefined, typed: Record<string, unknown>): SerializedEntityIntent[] {
  const j = new PendingEntityIntents()
  j.trackConnection(() => true)
  const r = j.recordUpsert(WS, kind as 'object', id, typed as never, seen as never)
  j.noteTyped(WS, kind, id, seen)
  j.markSent(WS, kind, [id], r, { workspace: V1, carriers: [{ documentId: 'shard', heads: ['h1'] }] })
  expect(j.requeueSent(WS, V2)).toHaveLength(1)
  return j.pending(WS)
}

const lost = (plan: { overridden: unknown[]; satisfied: Array<{ id: string }> }, id: string) =>
  plan.overridden.length === 0 && plan.satisfied.some((s) => s.id === id)

describe('QA F1: a carried PATCH of an entity the new version deleted (no tombstone family) is offered, not acknowledged silently', () => {
  it('group', () => {
    const intents = carried('group', 'g', { id: 'g', name: 'seen' }, { id: 'g', name: 'typed' })
    const plan = planSmallCollectionIntentReplay({
      intents,
      current: { group: new Map(), domain: new Map(), tagSnapshot: new Map(), decisionRecord: new Map() },
      deletedDecisionRecordIds: new Set(),
    })
    expect(lost(plan, 'g'), 'the typed name is acknowledged with no row').toBe(false)
  })

  it('domain', () => {
    const intents = carried('domain', 'd', { id: 'd', name: 'seen' }, { id: 'd', name: 'typed' })
    const plan = planSmallCollectionIntentReplay({
      intents,
      current: { group: new Map(), domain: new Map(), tagSnapshot: new Map(), decisionRecord: new Map() },
      deletedDecisionRecordIds: new Set(),
    })
    expect(lost(plan, 'd')).toBe(false)
  })

  it('comment (open diagram)', () => {
    const intents = carried('comment', 'c', { id: 'c', diagramId: 'D', text: 'seen' }, { id: 'c', diagramId: 'D', text: 'typed' })
    const plan = planDiagramCollectionIntentReplay({ intents, activeDiagramId: 'D', current: { comment: new Map(), flow: new Map() } })
    expect(lost(plan, 'c')).toBe(false)
  })

  it('flow (open diagram)', () => {
    const intents = carried('flow', 'f', { id: 'f', diagramId: 'D', name: 'seen', steps: [] }, { id: 'f', diagramId: 'D', name: 'typed', steps: [] })
    const plan = planDiagramCollectionIntentReplay({ intents, activeDiagramId: 'D', current: { comment: new Map(), flow: new Map() } })
    expect(lost(plan, 'f')).toBe(false)
  })

  it('diagram stub, complete registry, absent without a tombstone', () => {
    const intents = carried('diagram', 'D', { id: 'D', name: 'seen', type: 'context' }, { id: 'D', name: 'typed', type: 'context' })
    const plan = planDiagramStubReplay({ intents, currentMetaStubs: new Map(), metasComplete: true })
    expect(lost(plan, 'D')).toBe(false)
  })

  it('object, absence proved by reliable witnesses (tombstone compacted)', () => {
    const seen = { id: 'o', type: 'system', name: 'seen', description: '' }
    const intents = carried('object', 'o', seen, { ...seen, name: 'typed' })
    const plan = planEntityIntentReplay({
      intents, currentObjects: new Map(), currentConnections: new Map(), deletedObjectIds: new Set(), deletedConnectionIds: new Set(),
      objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(), witnessesReliable: true, deletionWins: true,
    })
    expect(lost(plan, 'o')).toBe(false)
  })
})

describe('QA F3: a carried PATCH of an off-window object, the witness unable to prove absence', () => {
  it('is kept journaled (deferred), never acknowledged without a row', () => {
    const seen = { id: 'o', type: 'system', name: 'seen', description: '' }
    const intents = carried('object', 'o', seen, { ...seen, name: 'typed' })
    // BFS: the object is not in the window, the server witness failed or its
    // projection lags (`absenceProvable: false`): absence proves nothing.
    const plan = planEntityIntentReplay({
      intents, currentObjects: new Map(), currentConnections: new Map(), deletedObjectIds: new Set(), deletedConnectionIds: new Set(),
      objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(), witnessesReliable: false, deletionWins: true,
    })
    expect(plan.satisfied.map(({ id }) => id), 'acknowledged: the journal forgets the typed name').not.toContain('o')
  })
})

describe('QA F2:a carried creation, edited before its confirmation, that the new version tombstoned', () => {
  it('the rename is offered (deletedUnder), not dropped', () => {
    const j = new PendingEntityIntents()
    j.trackConnection(() => true)
    const created = { id: 'o', type: 'system', name: 'new', description: '' } as unknown as C4Object
    const r1 = j.recordUpsert(WS, 'object', 'o', created, undefined)
    j.noteTyped(WS, 'object', 'o', undefined)
    j.markSent(WS, 'object', ['o'], r1, { workspace: V1, carriers: [{ documentId: 'shard', heads: ['h1'] }] })
    // Renamed before the creation was confirmed: baseline + createIfAbsent.
    const renamed = { ...created, name: 'Payments' } as C4Object
    const r2 = j.recordUpsert(WS, 'object', 'o', renamed, created)
    j.noteTyped(WS, 'object', 'o', created)
    j.markSent(WS, 'object', ['o'], r2, { workspace: V1, carriers: [{ documentId: 'shard', heads: ['h2'] }] })
    j.requeueSent(WS, V2)
    const plan = planEntityIntentReplay({
      intents: j.pending(WS), currentObjects: new Map(), currentConnections: new Map(), deletedObjectIds: new Set(['o']),
      deletedConnectionIds: new Set(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
    })
    expect(plan.replayObjects, 'a later delete wins').toEqual([])
    expect(lost(plan, 'o'), 'the typed creation is acknowledged with no row').toBe(false)
  })

  it('planCarriedUpsert, a pure creation under a tombstone', () => {
    const d = planCarriedUpsert({
      snapshot: { id: 'o', name: 'typed' }, baseline: undefined, current: undefined, tombstoned: true, createIfAbsent: false, typed: ['id', 'name'],
    })
    expect(d).toMatchObject({ write: false, deletedUnder: true })
  })
})
