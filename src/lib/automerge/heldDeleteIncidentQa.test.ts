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

/** The origin read is chunked (the server bounds an id list to 500). */

import { describe, expect, it, vi } from 'vitest'
import type { Connection } from '../../types'
import type { SerializedEntityIntent } from './entityIntents'
import { readSeenConnections, type IncidentAnswer } from './heldDeleteIncident'

const carried = (id: string) =>
  ({ workspaceKey: 'L', revision: 1, recordedAt: 1, kind: 'object', op: 'delete', id, carried: true, carriedFrom: 'L/V1' }) as unknown as SerializedEntityIntent

describe('readSeenConnections: chunking', () => {
  it('asks the origin at most `chunk` objects per call, and reads every chunk', async () => {
    const fetchOrigin = vi.fn(async (_origin: unknown, objectIds: string[]): Promise<IncidentAnswer> =>
      ({ absenceProvable: true, incident: new Map(objectIds.map((id) => [id, [{ id: `c-${id}`, fromId: 'q', toId: id } as unknown as Connection]])) }))
    const seen = await readSeenConnections({
      intents: ['a', 'b', 'c'].map(carried),
      objectIds: new Set(['a', 'b', 'c']),
      target: { landscapeId: 'L', versionId: 'V2' },
      chunk: 2,
      deadlineMs: 3_000,
      stillCurrent: () => true,
      fetchOrigin,
    })
    expect(fetchOrigin.mock.calls.map(([, objectIds]) => objectIds.length)).toEqual([2, 1])
    expect(seen === 'stale' ? [] : [...seen.keys()].sort()).toEqual(['a', 'b', 'c'])
  })
})
