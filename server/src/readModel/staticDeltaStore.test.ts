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

import { describe, expect, it, vi } from 'vitest'
import { recordStaticMembershipSnapshot } from './staticDeltaStore.js'

const key = { landscapeId: 'land', versionId: 'version' }

describe('static delta store', () => {
  it('records removals from a baseline membership as tombstones', async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }))
    await recordStaticMembershipSnapshot(
      { query } as never,
      key,
      'diagram_object',
      'd1',
      9,
      [{ entityId: 'o1' }, { entityId: 'o2' }],
      [{ entityId: 'o2' }, { entityId: 'o3' }],
    )
    const rows = JSON.parse(query.mock.calls[0][1][0] as string) as Array<Record<string, unknown>>
    expect(rows).toEqual(expect.arrayContaining([
      { entityId: 'o1', auxiliaryId: '', tombstone: true },
      { entityId: 'o2', auxiliaryId: '', tombstone: false },
      { entityId: 'o3', auxiliaryId: '', tombstone: false },
    ]))
  })
})
