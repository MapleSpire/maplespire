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

/** Held delete: planner, row and journal cases the first battery left unpinned. */

import { describe, expect, it } from 'vitest'
import type { C4Object, Connection } from '../../types'
import { PendingEntityIntents, planEntityIntentReplay, type EntityIntentReplayInput, type SerializedEntityIntent } from './entityIntents'
import { heldDeleteOf, rowStatuses, type ReplicaView } from './epochOverrides'
import { rowsFromFindings } from './repointOverrides'

const WS = 'L/V2'
const obj = (id: string) => ({ id, name: id.toUpperCase(), type: 'system', description: '' }) as unknown as C4Object
const conn = (id: string, fromId: string, toId: string, label = '') => ({ id, fromId, toId, label, type: 'solid' }) as unknown as Connection
const del = (kind: 'object' | 'connection', id: string, revision: number, extra: Partial<SerializedEntityIntent> = {}): SerializedEntityIntent =>
  ({ workspaceKey: WS, revision, recordedAt: revision, kind, op: 'delete', id, carried: true, ...extra }) as SerializedEntityIntent

const paul = conn('paul', 'z', 'x', 'calls')
const mine = conn('yx', 'y', 'x')
const incidentOf = (...connections: Connection[]) => new Map([['x', new Map(connections.map((c) => [c.id, c]))]])

function plan(intents: SerializedEntityIntent[], extra: Partial<EntityIntentReplayInput>) {
  return planEntityIntentReplay({
    intents,
    currentObjects: new Map([['x', obj('x')], ['y', obj('y')], ['z', obj('z')]]),
    currentConnections: new Map([['paul', paul], ['yx', mine]]),
    objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
    deletedObjectIds: new Set(), deletedConnectionIds: new Set(),
    ...extra,
  })
}

describe('held delete: planner edges', () => {
  it('an object delete already landed holds nothing: its sibling connection delete still replays', () => {
    const p = plan([del('object', 'x', 5, { writtenInBatchId: 'b1' }), del('connection', 'yx', 4)], {
      objectBatchIds: new Set(['b1']), incidentConnections: incidentOf(paul, mine),
    })
    expect(p.overridden).toEqual([])
    expect(p.replayDeleteConnectionIds).toEqual(['yx'])
  })

  it('an object already gone from the new version is satisfied, not deferred, whatever its connections are', () => {
    const p = plan([del('object', 'x', 5)], {
      currentObjects: new Map([['y', obj('y')], ['z', obj('z')]]),
      deletedObjectIds: new Set(['x']),
    })
    expect(p.deferred).toBe(0)
    expect(p.satisfied).toEqual([{ kind: 'object', id: 'x', revision: 5 }])
  })

  it('boot-from-server: the cascade is recognised from the incident list when the window does not hold the connection', () => {
    const p = plan([del('object', 'x', 5), del('connection', 'yx', 4)], {
      currentConnections: new Map(), incidentConnections: incidentOf(paul, mine),
    })
    expect(p.overridden).toHaveLength(1)
    expect(p.replayDeleteConnectionIds, 'the cascade of the held delete waits with it').toEqual([])
    expect(p.satisfied).toEqual(expect.arrayContaining([{ kind: 'connection', id: 'yx', revision: 4 }]))
  })

  it('a carried connection delete off the window replays when NO object delete waits', () => {
    const p = plan([del('connection', 'ab', 4)], { currentConnections: new Map() })
    expect(p.replayDeleteConnectionIds).toEqual(['ab'])
    expect(p.deferred).toBe(0)
  })

  it('while X waits, a connection delete that is not carried, or whose ends are known elsewhere, still replays', () => {
    const ab = conn('ab', 'a', 'b')
    const p = plan([del('object', 'x', 5), del('connection', 'ab', 4), del('connection', 'cd', 3, { carried: undefined })], {
      currentConnections: new Map([['ab', ab]]),
    })
    expect(p.replayDeleteObjectIds).toEqual([])
    expect(p.replayDeleteConnectionIds.sort()).toEqual(['ab', 'cd'])
    expect(p.deferred).toBe(1)
  })

  it('two applied deletes sharing a seen connection delete it once', () => {
    const yx = conn('yx', 'y', 'x')
    const p = plan([del('object', 'x', 5), del('object', 'y', 6)], {
      incidentConnections: new Map([['x', new Map([['yx', yx]])], ['y', new Map([['yx', yx]])]]),
      seenConnections: new Map([['x', new Set(['yx'])], ['y', new Set(['yx'])]]),
    })
    expect(p.replayDeleteObjectIds.sort()).toEqual(['x', 'y'])
    expect(p.replayDeleteConnectionIds).toEqual(['yx'])
  })
})

describe('held delete: rows', () => {
  const finding = (connections: Array<{ id: string; fromId: string; toId: string }>) =>
    ({ kind: 'object' as const, id: 'x', revision: 5, fields: [], heldDelete: { connections, unseen: ['paul'] } })

  it('a connection re-creation whose end X is gone is never bundled with the held delete of X', () => {
    const [heldRow] = rowsFromFindings([finding([{ id: 'paul', fromId: 'z', toId: 'x' }])], WS)
    const [recreate] = rowsFromFindings([{ kind: 'connection', id: 'c', revision: 1, fields: [], deleted: { id: 'c', fromId: 'x', toId: 'z' } }], WS)
    const replica: ReplicaView = { entity: (c, id) => (c === 'objects' && id === 'z' ? { id } : undefined) }
    expect(rowStatuses([heldRow!, recreate!], replica).get(recreate!.id)).toEqual({ kind: 'endpoint-deleted' })
  })

  it('a stored row with malformed connections is read with the well-formed ones only', () => {
    const [heldRow] = rowsFromFindings([finding([{ id: 'paul', fromId: 'z', toId: 'x' }])], WS)
    const stored = { ...heldRow!, lateValue: { connections: [null, { id: 'a' }, { id: 'paul', fromId: 'z', toId: 'x' }], unseen: [1, 'paul'] } }
    expect(heldDeleteOf(stored)).toEqual({ connections: [{ id: 'paul', fromId: 'z', toId: 'x' }], unseen: ['paul'] })
  })

  it('two held findings that differ only in their connections are two rows', () => {
    const a = rowsFromFindings([finding([{ id: 'paul', fromId: 'z', toId: 'x' }])], WS, new Date(0))[0]!
    const b = rowsFromFindings([finding([{ id: 'paul', fromId: 'z', toId: 'x' }, { id: 'ann', fromId: 'w', toId: 'x' }])], WS, new Date(0))[0]!
    expect(a.id).not.toBe(b.id)
  })
})

describe('held delete: journal', () => {
  it('a carried delete that LANDED in V2 is carried from V2, not V1, by the next move', () => {
    const carriers = [{ documentId: 'meta', heads: ['h'] }]
    const journal = new PendingEntityIntents()
    journal.recordDelete('L', 'object', 'x')
    journal.markSent('L', 'object', ['x'], journal.revisionNow, { workspace: 'L/V1', carriers })
    journal.requeueSent('L', 'L/V2')
    expect(journal.pending('L')[0]).toMatchObject({ carriedFrom: 'L/V1' })
    journal.markSent('L', 'object', ['x'], journal.revisionNow, { workspace: 'L/V2', carriers })
    journal.requeueSent('L', 'L/V3')
    expect(journal.pending('L')[0]).toMatchObject({ carried: true, carriedFrom: 'L/V2' })
  })
})
