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
 * Marie deletes X while the default version moves
 * from V1 to V2. Her delete is carried into V2. Paul drew Z → X in V2 after
 * the copy. Before this rule the delete was applied anyway: the resident path took
 * Paul's connection with X, the boot-from-server path left it hanging from
 * nothing (« Unknown » in Model Connections and Dependencies). Now the delete
 * is HELD: a row, checked by default, naming the connections; re-applied it
 * deletes X and those connections together, discarded it keeps X.
 */

import { describe, expect, it } from 'vitest'
import type { C4Object, Connection } from '../../types'
import { PendingEntityIntents, carriedDeleteOrigins, planEntityIntentReplay, type EntityIntentReplayInput, type SerializedEntityIntent } from './entityIntents'
import { HELD_DELETE_REASON, heldDeleteOf, planReapply, rowStatuses, type ReplicaView } from './epochOverrides'
import { rowsFromFindings } from './repointOverrides'

const WS = 'L/V2'
const obj = (id: string) => ({ id, name: id.toUpperCase(), type: 'system', description: '' }) as unknown as C4Object
const conn = (id: string, fromId: string, toId: string, label = '') => ({ id, fromId, toId, label, type: 'solid' }) as unknown as Connection
const del = (kind: 'object' | 'connection', id: string, revision: number, carried = true): SerializedEntityIntent =>
  ({ workspaceKey: WS, revision, recordedAt: revision, kind, op: 'delete', id, ...(carried ? { carried: true } : {}) }) as SerializedEntityIntent

const paul = conn('paul', 'z', 'x', 'calls')
const mine = conn('yx', 'y', 'x')

function plan(intents: SerializedEntityIntent[], incident: Map<string, Map<string, Connection>> | undefined, extra: Partial<EntityIntentReplayInput> = {}) {
  return planEntityIntentReplay({
    intents,
    currentObjects: new Map([['x', obj('x')], ['y', obj('y')], ['z', obj('z')]]),
    currentConnections: new Map([['paul', paul], ['yx', mine]]),
    objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
    deletedObjectIds: new Set(), deletedConnectionIds: new Set(),
    ...(incident ? { incidentConnections: incident } : {}),
    ...extra,
  })
}

const incidentOf = (...connections: Connection[]) => new Map([['x', new Map(connections.map((c) => [c.id, c]))]])

describe('planner: a carried object delete with a connection the user never saw', () => {
  it('is HELD: not replayed, offered as a finding naming every connection to X, acknowledged', () => {
    const p = plan([del('object', 'x', 5), del('connection', 'yx', 4)], incidentOf(paul, mine))
    expect(p.replayDeleteObjectIds).toEqual([])
    expect(p.replayDeleteConnectionIds, 'the cascade of the held delete waits with it').toEqual([])
    expect(p.overridden).toEqual([{
      kind: 'object', id: 'x', revision: 5, fields: [],
      heldDelete: { connections: [{ id: 'paul', fromId: 'z', toId: 'x', label: 'calls' }, { id: 'yx', fromId: 'y', toId: 'x' }], unseen: ['paul'] },
    }])
    expect(p.satisfied).toEqual(expect.arrayContaining([
      { kind: 'object', id: 'x', revision: 5 }, { kind: 'connection', id: 'yx', revision: 4 },
    ]))
    expect(p.deferred).toBe(0)
  })

  it('without a new connection, the delete applies as before, with no row', () => {
    const p = plan([del('object', 'x', 5), del('connection', 'yx', 4)], incidentOf(mine))
    expect(p.replayDeleteObjectIds).toEqual(['x'])
    expect(p.replayDeleteConnectionIds).toEqual(['yx'])
    expect(p.overridden).toEqual([])
  })

  it('with no connection at all, the delete applies', () => {
    const p = plan([del('object', 'x', 5)], new Map([['x', new Map()]]))
    expect(p.replayDeleteObjectIds).toEqual(['x'])
    expect(p.overridden).toEqual([])
  })

  it('a connection already tombstoned there is no reason to hold', () => {
    const p = plan([del('object', 'x', 5)], incidentOf(paul), { deletedConnectionIds: new Set(['paul']) })
    expect(p.replayDeleteObjectIds).toEqual(['x'])
    expect(p.overridden).toEqual([])
  })

  it('connections UNKNOWN (no entry): deferred, journaled and counted, never applied blind', () => {
    for (const incident of [undefined, new Map([['other', new Map()]])]) {
      const p = plan([del('object', 'x', 5), del('connection', 'yx', 4)], incident)
      expect(p.replayDeleteObjectIds).toEqual([])
      expect(p.replayDeleteConnectionIds, 'its cascade is deferred with it').toEqual([])
      expect(p.overridden).toEqual([])
      expect(p.satisfied).toEqual([])
      expect(p.deferred).toBe(2)
    }
  })

  it('a delete that is NOT carried is not concerned: it applies whatever the connections', () => {
    const p = plan([del('object', 'x', 5, false)], undefined)
    expect(p.replayDeleteObjectIds).toEqual(['x'])
    expect(p.overridden).toEqual([])
    expect(p.deferred).toBe(0)
  })

  it('a carried delete already written in a landed batch is not held again', () => {
    const written = { ...del('object', 'x', 5), writtenInBatchId: 'b1' } as SerializedEntityIntent
    const p = plan([written], incidentOf(paul), { objectBatchIds: new Set(['b1']) })
    expect(p.overridden).toEqual([])
    expect(p.deferred).toBe(0)
  })

  it('a connection the version the delete was made in also holds was SEEN: no hold, and it goes with X', () => {
    // Boot-from-server: Marie deleted X from a diagram where Y → X was not
    // drawn, so her own cascade did not name it; V1 holds it all the same.
    const p = plan([del('object', 'x', 5)], incidentOf(mine), { seenConnections: new Map([['x', new Set(['yx'])]]) })
    expect(p.overridden).toEqual([])
    expect(p.replayDeleteObjectIds).toEqual(['x'])
    expect(p.replayDeleteConnectionIds, 'never left hanging from a deleted X (« Unknown »)').toEqual(['yx'])
  })

  it('seen in V1, but Paul\'s is not: held, the row lists both, only Paul\'s is unseen', () => {
    const p = plan([del('object', 'x', 5)], incidentOf(paul, mine), { seenConnections: new Map([['x', new Set(['yx'])]]) })
    expect(p.overridden[0]?.heldDelete).toEqual({
      connections: [{ id: 'paul', fromId: 'z', toId: 'x', label: 'calls' }, { id: 'yx', fromId: 'y', toId: 'x' }], unseen: ['paul'],
    })
    expect(p.replayDeleteConnectionIds).toEqual([])
  })

  it('the row lists the connections in id order, whatever order they arrived in', () => {
    const a = plan([del('object', 'x', 5)], incidentOf(mine, paul)).overridden[0]?.heldDelete
    const b = plan([del('object', 'x', 5)], incidentOf(paul, mine)).overridden[0]?.heldDelete
    expect(a).toEqual(b)
    expect(a?.connections.map((c) => c.id)).toEqual(['paul', 'yx'])
  })

  it('an own connection delete whose ends are unknown waits while an object delete waits (it may be its cascade)', () => {
    const p = plan([del('object', 'x', 5), del('connection', 'gone', 4)], undefined, { currentConnections: new Map([['paul', paul]]) })
    expect(p.replayDeleteConnectionIds).toEqual([])
    expect(p.deferred).toBe(2)
  })

  it('an unrelated connection delete is not swept into the hold', () => {
    const other = conn('ab', 'a', 'b')
    const p = plan([del('object', 'x', 5), del('connection', 'ab', 4)], incidentOf(paul), {
      currentConnections: new Map([['paul', paul], ['ab', other]]),
    })
    expect(p.replayDeleteConnectionIds).toEqual(['ab'])
    expect(p.overridden).toHaveLength(1)
  })
})

describe('journal: a carried record remembers the version it was made in', () => {
  it('requeueSent stamps carriedFrom, kept across a second move, dropped once it lands', () => {
    const journal = new PendingEntityIntents()
    journal.recordDelete('L', 'object', 'x')
    journal.markSent('L', 'object', ['x'], journal.revisionNow, { workspace: 'L/V1', carriers: [{ documentId: 'meta', heads: ['h'] }] })
    expect(journal.requeueSent('L', 'L/V2')).toEqual(['object:x'])
    expect(journal.pending('L')[0]).toMatchObject({ carried: true, carriedFrom: 'L/V1' })
    // A second move: still the version the user deleted X in.
    journal.requeueSent('L', 'L/V3', () => false, 'L/V2')
    expect(journal.pending('L')[0]).toMatchObject({ carried: true, carriedFrom: 'L/V1' })
  })
})

describe('which version tells what the author of a carried delete saw', () => {
  const carried = (id: string, carriedFrom?: string) =>
    ({ ...del('object', id, 5), ...(carriedFrom ? { carriedFrom } : {}) }) as SerializedEntityIntent

  it('groups carried object deletes by the version they were made in', () => {
    const origins = carriedDeleteOrigins([carried('x', 'L/V1'), carried('w', 'L/V1'), carried('v', 'L/V0')], new Set(['x', 'w', 'v']), { landscapeId: 'L', versionId: 'V2' })
    expect([...origins].map(([o, ids]) => [`${o.landscapeId}/${o.versionId}`, ids])).toEqual([['L/V1', ['x', 'w']], ['L/V0', ['v']]])
  })

  it('a record requeued by a reaped segment names the version replayed into: no origin, so Paul\'s connection is never "seen"', () => {
    const origins = carriedDeleteOrigins([carried('x', 'L/V2')], new Set(['x']), { landscapeId: 'L', versionId: 'V2' })
    expect(origins.size).toBe(0)
    // ... and with no origin, nothing is seen: the delete is held, not applied.
    const p = plan([del('object', 'x', 5)], incidentOf(paul), { seenConnections: new Map() })
    expect(p.replayDeleteObjectIds).toEqual([])
    expect(p.replayDeleteConnectionIds).toEqual([])
    expect(p.overridden[0]?.heldDelete?.unseen).toEqual(['paul'])
  })

  it('a tab on the alias `current`, or one that cannot name its version: no origin is trusted', () => {
    const intents = [carried('x', 'L/V2'), carried('w', 'L/V1')]
    expect(carriedDeleteOrigins(intents, new Set(['x', 'w']), { landscapeId: 'L', versionId: 'current' }).size).toBe(0)
    expect(carriedDeleteOrigins(intents, new Set(['x', 'w']), null).size).toBe(0)
  })

  it('no origin, a malformed one, or an object not asked about: left out', () => {
    const origins = carriedDeleteOrigins([carried('x'), carried('y', 'junk'), carried('z', 'L/V1/extra'), carried('q', 'L/V1')], new Set(['x', 'y', 'z']), { landscapeId: 'L', versionId: 'V2' })
    expect(origins.size).toBe(0)
  })
})

describe('row: what the review offers, and what re-applying does', () => {
  const finding = {
    kind: 'object' as const, id: 'x', revision: 5, fields: [],
    heldDelete: { connections: [{ id: 'paul', fromId: 'z', toId: 'x', label: 'calls' }, { id: 'yx', fromId: 'y', toId: 'x' }], unseen: ['paul'] },
  }
  const [row] = rowsFromFindings([finding], WS, new Date('2026-12-20T00:00:00Z'))
  const replica = (present: string[]): ReplicaView => ({ entity: (c, id) => (c === 'objects' && present.includes(id) ? { id } : undefined) })

  it('one whole-object row, reason delete-held, carrying the connections', () => {
    expect(row).toMatchObject({ path: ['objects', 'x'], reason: HELD_DELETE_REASON, lateValue: finding.heldDelete, currentValueAtForward: null, entityId: 'x' })
    expect(heldDeleteOf(row!)).toEqual(finding.heldDelete)
  })

  it('is ready while X exists; gone since, there is nothing left to delete', () => {
    expect(rowStatuses([row!], replica(['x'])).get(row!.id)).toEqual({ kind: 'ready' })
    expect(rowStatuses([row!], replica([])).get(row!.id)).toEqual({ kind: 'changed-since', now: null })
  })

  it('re-applied: X is deleted with every connection named, nothing re-created', () => {
    const p = planReapply([row!], new Set([row!.id]), replica(['x']), 'b')
    expect(p.deletes).toEqual([{ id: 'x', connectionIds: ['paul', 'yx'] }])
    expect(p.recreate).toEqual([])
    expect(p.reapplied).toEqual([row!.id])
  })

  it('unchecked (discarded): nothing is deleted, X stays', () => {
    const p = planReapply([row!], new Set(), replica(['x']), 'b')
    expect(p.deletes).toEqual([])
    expect(p.dismissed).toEqual([row!.id])
  })

  it('a held delete is never taken for a re-creation another row needs', () => {
    const connectionRow = rowsFromFindings([{ kind: 'connection', id: 'c', revision: 1, fields: [{ field: 'label', mine: 'a', theirs: 'b' }] }], WS)[0]!
    const statuses = rowStatuses([row!, connectionRow], { entity: (c, id) => (c === 'objects' && id === 'x') || (c === 'connections' && id === 'c') ? { id, fromId: 'x', toId: 'z', label: 'b' } : undefined })
    expect(statuses.get(connectionRow.id)?.kind).not.toBe('needs')
  })
})
