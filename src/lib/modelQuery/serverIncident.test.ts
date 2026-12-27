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
 * The witness's `incident` answer — the connections leading to
 * the object of a carried delete. Read whole or not at all: an entry missing,
 * malformed, or for an id not asked is UNKNOWN, and the delete then waits.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { fetchDurabilityWitness, __setServerFetchForTest } from './server'
import { __resetResolvedWorkspacesForTest, holdWorkspaceOn, rememberResolvedWorkspace } from '../automerge/workspaceBinding'

const RESOLVED = 'v-resolved-12'
const CURRENT_REF = { landscapeId: 'ls-main', versionId: 'current' }
const ROOT = 'automerge:booted-root'
const JOURNAL = { ref: CURRENT_REF, bootedRootUrl: ROOT }

function route(incident: unknown, seen: Array<RequestInit | undefined> = []) {
  return async (url: string, init?: RequestInit) => {
    seen.push(init)
    const u = new URL(url, 'http://localhost')
    const versionId = u.searchParams.get('versionId')
    return new Response(JSON.stringify({
      landscapeId: u.searchParams.get('landscapeId'),
      versionId: versionId === 'current' ? RESOLVED : versionId,
      absenceProvable: true, objects: {}, connections: {},
      ...(incident === undefined ? {} : { incident }),
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

describe('fetchDurabilityWitness — incidentOf', () => {
  afterEach(() => {
    holdWorkspaceOn(null)
    __resetResolvedWorkspacesForTest()
  })
  const resolved = () => rememberResolvedWorkspace(CURRENT_REF, { landscapeId: 'ls-main', versionId: RESOLVED }, { from: 'root-fetch', rootUrl: ROOT })

  it('asks for the objects in the same POST, and reads each asked entry', async () => {
    resolved()
    const seen: Array<RequestInit | undefined> = []
    __setServerFetchForTest(route({ x: [{ id: 'paul', fromId: 'z', toId: 'x' }], lonely: [] }, seen))
    const result = await fetchDurabilityWitness(JOURNAL, [], [], [], ['x', 'lonely'])
    expect(JSON.parse(String(seen[0]?.body)).incidentOf).toEqual(['x', 'lonely'])
    expect(result.incident.get('x')).toEqual([{ id: 'paul', fromId: 'z', toId: 'x' }])
    expect(result.incident.get('lonely'), 'empty is KNOWN: no connection').toEqual([])
  })

  it('nothing asked: the field is not sent', async () => {
    resolved()
    const seen: Array<RequestInit | undefined> = []
    __setServerFetchForTest(route(undefined, seen))
    const result = await fetchDurabilityWitness(JOURNAL, ['a'], [])
    expect(JSON.parse(String(seen[0]?.body))).not.toHaveProperty('incidentOf')
    expect(result.incident.size).toBe(0)
  })

  it.each([
    ['an older server (no field)', undefined],
    ['an entry that is not a list', { x: 'nope' }],
    ['one malformed connection in the list', { x: [{ id: 'paul', fromId: 'z', toId: 'x' }, { id: 'bad' }] }],
    ['an entry under another id only', { y: [] }],
    ['a list instead of a record', [[]]],
  ])('%s: the entry is unknown', async (_case, incident) => {
    resolved()
    __setServerFetchForTest(route(incident))
    const result = await fetchDurabilityWitness(JOURNAL, [], [], [], ['x'])
    expect(result.incident.has('x')).toBe(false)
  })

  it('an asked id named like a prototype key is read as an own key only', async () => {
    resolved()
    __setServerFetchForTest(route({}))
    const result = await fetchDurabilityWitness(JOURNAL, [], [], [], ['constructor', '__proto__'])
    expect(result.incident.size).toBe(0)
  })
})
