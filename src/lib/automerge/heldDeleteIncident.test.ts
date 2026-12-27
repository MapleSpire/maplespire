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
 * The lists of connections to a carried delete's object, as the
 * bridge reads them (each case below
 * is the scenario a deliberately broken bridge let through).
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Connection } from '../../types'
import type { SerializedEntityIntent } from './entityIntents'
import { incidentOfObjects, joinIncident, joinResidentIncident, provenIncident, provenIncidentMap, readSeenConnections, type IncidentAnswer } from './heldDeleteIncident'

const conn = (id: string, fromId: string, toId: string) => ({ id, fromId, toId, label: '' }) as unknown as Connection
const PAUL = conn('paul', 'z', 'x')
const MINE = conn('yx', 'y', 'x')
const OTHER = conn('zy', 'z', 'y')
const ids = (m: ReadonlyMap<string, unknown> | undefined) => [...(m?.keys() ?? [])].sort()
const answer = (absenceProvable: boolean, lists: Record<string, Connection[]>): IncidentAnswer =>
  ({ absenceProvable, incident: new Map(Object.entries(lists)) })

describe('joinIncident: the server list joined with what the tab holds', () => {
  it('a connection the tab moved off X leaves the list (else the re-apply deletes a connection that no longer touches X)', () => {
    const moved = conn('paul', 'z', 'w')
    expect(ids(joinIncident('x', new Map([['paul', PAUL], ['yx', MINE]]), [moved], new Set()))).toEqual(['yx'])
  })

  it('a connection the tab drew to X joins it; an unrelated overlay entry changes nothing', () => {
    expect(ids(joinIncident('x', new Map([['yx', MINE]]), [conn('new', 'q', 'x'), OTHER], new Set()))).toEqual(['new', 'yx'])
  })

  it('a connection the tab tombstoned is not one (else the row holds for nothing, forever)', () => {
    expect(ids(joinIncident('x', new Map([['paul', PAUL], ['yx', MINE]]), [], new Set(['yx'])))).toEqual(['paul'])
  })
})

describe('joinResidentIncident: the server list joined with the resident model', () => {
  it('a connection only the server holds is in the list (else a colleague’s connection not synced yet is orphaned)', () => {
    const joined = joinResidentIncident(new Map([['x', new Map([['paul', PAUL]])]]), new Map([['x', new Map([['yx', MINE]])]]))
    expect(ids(joined.get('x'))).toEqual(['paul', 'yx'])
  })

  it('a connection only the local model holds is in the list too (synced after the server answered)', () => {
    const joined = joinResidentIncident(new Map([['x', new Map()]]), new Map([['x', new Map([['yx', MINE]])]]))
    expect(ids(joined.get('x'))).toEqual(['yx'])
  })

  it('an object the server did not prove has no list, whatever the local model holds (deferred)', () => {
    const joined = joinResidentIncident(new Map(), new Map([['x', new Map([['yx', MINE]])]]))
    expect(joined.has('x')).toBe(false)
  })

  it('the local value wins by id', () => {
    const local = conn('paul', 'z', 'x')
    const joined = joinResidentIncident(new Map([['x', new Map([['paul', conn('paul', 'q', 'x')]])]]), new Map([['x', new Map([['paul', local]])]]))
    expect(joined.get('x')?.get('paul')).toBe(local)
  })
})

describe('provenIncident / provenIncidentMap: only a list the server proves whole', () => {
  it('without the absence proof there is no list (else a connection not projected yet is orphaned at the click)', () => {
    expect(provenIncident(answer(false, { x: [MINE] }), 'x')).toBeNull()
    expect(provenIncident(answer(true, { x: [MINE] }), 'x')).toEqual([MINE])
    expect(provenIncident(answer(true, {}), 'x')).toBeNull()
    expect(provenIncident(null, 'x')).toBeNull()
  })

  it('a pass that did not prove absence gives the replay no list at all (else X is applied with an unprojected connection orphaned)', () => {
    const fromServer = new Map([['x', new Map([['yx', MINE]])]])
    const join = vi.fn((_id: string, listed: ReadonlyMap<string, Connection>) => new Map(listed))
    expect(provenIncidentMap(['x'], fromServer, false, join).size).toBe(0)
    expect(join).not.toHaveBeenCalled()
    const proven = provenIncidentMap(['x', 'w'], fromServer, true, join)
    expect([...proven.keys()]).toEqual(['x'])
    expect(join).toHaveBeenCalledWith('x', fromServer.get('x'))
  })
})

describe('incidentOfObjects: the resident lists', () => {
  it('both ends count (else a connection TO X is invisible and the store cascade takes it)', () => {
    const lists = incidentOfObjects([PAUL, MINE, OTHER], ['x'])
    expect(ids(lists.get('x'))).toEqual(['paul', 'yx'])
    expect(ids(incidentOfObjects([OTHER], ['z']).get('z'))).toEqual(['zy'])
  })

  it('an asked object with no connection has an empty list, not none (known: nothing leads to it)', () => {
    expect(incidentOfObjects([OTHER], ['x']).get('x')?.size).toBe(0)
    expect(incidentOfObjects([PAUL], []).size).toBe(0)
  })
})

describe('readSeenConnections: what the author of each carried delete saw', () => {
  const carried = (id: string, carriedFrom: string) =>
    ({ workspaceKey: 'L', revision: 1, recordedAt: 1, kind: 'object', op: 'delete', id, carried: true, carriedFrom }) as unknown as SerializedEntityIntent
  const base = {
    intents: [carried('x', 'L/V1')],
    objectIds: new Set(['x']),
    target: { landscapeId: 'L', versionId: 'V2' },
    chunk: 500,
    deadlineMs: 3_000,
    stillCurrent: () => true,
  }

  afterEach(() => { vi.useRealTimers() })

  it('reads the origin version and names what it holds (else every seen connection holds the delete)', async () => {
    const fetchOrigin = vi.fn(async () => answer(true, { x: [MINE] }))
    const seen = await readSeenConnections({ ...base, fetchOrigin })
    expect(fetchOrigin).toHaveBeenCalledWith({ landscapeId: 'L', versionId: 'V1' }, ['x'])
    expect(seen).toEqual(new Map([['x', new Set(['yx'])]]))
  })

  it('an origin that never answers costs at most the deadline, and means none seen (else the replay lock hangs)', async () => {
    vi.useFakeTimers()
    const pending = readSeenConnections({ ...base, fetchOrigin: () => new Promise<IncidentAnswer>(() => undefined) })
    await vi.advanceTimersByTimeAsync(2_999)
    let settled = false
    void pending.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual(new Map())
  })

  it('a failed origin read means none seen', async () => {
    expect(await readSeenConnections({ ...base, fetchOrigin: async () => { throw new Error('down') } })).toEqual(new Map())
  })

  it('a session that moved on during the read is stale: nothing may be planned from it', async () => {
    let current = true
    const seen = await readSeenConnections({ ...base, stillCurrent: () => current, fetchOrigin: async () => { current = false; return answer(true, { x: [MINE] }) } })
    expect(seen).toBe('stale')
  })

  it('no object asked, or the target cannot be told: no origin read at all', async () => {
    const fetchOrigin = vi.fn(async () => answer(true, { x: [MINE] }))
    expect(await readSeenConnections({ ...base, objectIds: new Set(), fetchOrigin })).toEqual(new Map())
    expect(await readSeenConnections({ ...base, target: null, fetchOrigin })).toEqual(new Map())
    expect(fetchOrigin).not.toHaveBeenCalled()
  })
})
