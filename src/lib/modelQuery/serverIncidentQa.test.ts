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

/** The `incident` parse, further cases. */

import { afterEach, describe, expect, it } from 'vitest'
import { fetchDurabilityWitness, __setServerFetchForTest } from './server'
import { __resetResolvedWorkspacesForTest, holdWorkspaceOn, rememberResolvedWorkspace } from '../automerge/workspaceBinding'

const RESOLVED = 'v-resolved-12'
const CURRENT_REF = { landscapeId: 'ls-main', versionId: 'current' }
const ROOT = 'automerge:booted-root'
const JOURNAL = { ref: CURRENT_REF, bootedRootUrl: ROOT }

const route = (incident: unknown) => async (url: string) => {
  const u = new URL(url, 'http://localhost')
  const versionId = u.searchParams.get('versionId')
  return new Response(JSON.stringify({
    landscapeId: u.searchParams.get('landscapeId'),
    versionId: versionId === 'current' ? RESOLVED : versionId,
    absenceProvable: true, objects: {}, connections: {}, incident,
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('fetchDurabilityWitness — incidentOf, further cases', () => {
  afterEach(() => {
    holdWorkspaceOn(null)
    __resetResolvedWorkspacesForTest()
  })
  const resolved = () => rememberResolvedWorkspace(CURRENT_REF, { landscapeId: 'ls-main', versionId: RESOLVED }, { from: 'root-fetch', rootUrl: ROOT })

  it('a connection with no toId makes the entry unknown', async () => {
    resolved()
    __setServerFetchForTest(route({ x: [{ id: 'paul', fromId: 'z' }] }))
    const result = await fetchDurabilityWitness(JOURNAL, [], [], [], ['x'])
    expect(result.incident.has('x')).toBe(false)
  })

  it('an id the server answers but nobody asked is not read', async () => {
    resolved()
    __setServerFetchForTest(route({ x: [], y: [] }))
    const result = await fetchDurabilityWitness(JOURNAL, [], [], [], ['x'])
    expect([...result.incident.keys()]).toEqual(['x'])
  })
})
