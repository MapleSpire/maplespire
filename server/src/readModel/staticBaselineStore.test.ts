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
import { withStaticBaselineFallback } from './staticBaselineStore.js'
import type { Queryable } from './types.js'

/**
 * `withStaticBaselineFallback` on its own. Through the
 * projector its tombstone filter is not reachable (the effective state never
 * holds a tombstoned key, correctness lens NB-1), so the filter is pinned
 * here, on what it consults, with a recording fake that answers the SELECT.
 */
type Row = { entity_id: string; data: unknown }

/** `seedState`: what the workspace's static row answers to the "is the
 * table complete" question — `seeded` (the default), `unseeded`, or `absent`
 * (no static row). The SQL decides a sparse draft (base_version_id) and "no
 * base document of this collection" itself; the integration suites drive
 * those. The fake answers like the single statement: the seed state on
 * EVERY row, and one row with null ids when no baseline row matches. */
function fakeDb(rows: Row[], seedState: 'seeded' | 'unseeded' | 'absent' = 'seeded') {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params })
      const unseeded = seedState === 'absent' ? null : seedState === 'unseeded'
      const wanted = new Set(params[3] as string[])
      const matched = rows.filter((row) => wanted.has(row.entity_id)).map((row) => ({ ...row, unseeded }))
      return { rows: matched.length ? matched : [{ unseeded, entity_id: null, data: null }], rowCount: 0 }
    },
  } as unknown as Queryable
  return { db, calls }
}

const WS = { landscapeId: 'ls', versionId: 'v1' }
type Entity = { id: string; name?: string }

describe('withStaticBaselineFallback', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('restores an untombstoned id that has a baseline row, keyed by that id', async () => {
    const { db, calls } = fakeDb([{ entity_id: 'o1', data: { id: 'stale', name: 'Folded' } }])
    const out = await withStaticBaselineFallback<Entity>(db, WS, 'object', [{ id: 'u' }], ['o1', 'o2'], new Set())
    expect(out.upserts).toEqual([{ id: 'u' }, { id: 'o1', name: 'Folded' }])
    expect(out.deleteIds).toEqual(['o2'])
    // ONE statement answers the rows AND the seed state (one snapshot:
    // correctness lens B1), scoped to this collection's base documents.
    expect(calls).toHaveLength(1)
    expect(calls[0]!.params).toEqual(['ls', 'v1', 'object', ['o1', 'o2'], 'object-base'])
    expect(calls[0]!.sql).toContain('read_model_static_baseline_seeds')
    expect(calls[0]!.sql).toContain('read_model_static_baseline_entities')
  })

  it('Owner decision: UNSEEDED, an unresolved delete is KEPT (neither upserted nor deleted) and logged; a restore still happens', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { db } = fakeDb([{ entity_id: 'o1', data: { id: 'o1', name: 'Folded' } }], 'unseeded')
    const out = await withStaticBaselineFallback<Entity>(db, WS, 'object', [], ['o1', 'o2', 'o3'], new Set(['o3']))
    expect(out.upserts).toEqual([{ id: 'o1', name: 'Folded' }])
    expect(out.deleteIds).toEqual(['o3']) // the tombstone still rules
    expect(warn).toHaveBeenCalledTimes(1)
    const event = JSON.parse(String(warn.mock.calls[0]![0])) as Record<string, unknown>
    expect(event).toMatchObject({ event: 'read_model.static_baseline_unseeded_delete_kept', count: 1, entityIds: ['o2'] })
  })

  it('Owner decision: no static row (demoted meanwhile) — the delete stands, as before', async () => {
    const { db } = fakeDb([], 'absent')
    const out = await withStaticBaselineFallback<Entity>(db, WS, 'object', [], ['o2'], new Set())
    expect(out.deleteIds).toEqual(['o2'])
  })

  it('Owner decision: everything restored — nothing is kept, even unseeded, and nothing logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { db, calls } = fakeDb([{ entity_id: 'o1', data: { id: 'o1' } }], 'unseeded')
    const out = await withStaticBaselineFallback<Entity>(db, WS, 'object', [], ['o1'], new Set())
    expect(out).toEqual({ upserts: [{ id: 'o1' }], deleteIds: [] })
    expect(calls).toHaveLength(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it('Owner decision: a connection publish asks about CONNECTION base documents', async () => {
    const { db, calls } = fakeDb([], 'unseeded')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const out = await withStaticBaselineFallback<Entity>(db, WS, 'connection', [], ['c1'], new Set())
    expect(out.deleteIds).toEqual([])
    expect(calls[0]!.params[4]).toBe('connection-base')
  })

  it('a tombstoned id stays deleted even with a baseline row, and is not even looked up', async () => {
    const { db, calls } = fakeDb([
      { entity_id: 'o1', data: { id: 'o1', name: 'Folded' } },
      { entity_id: 'o2', data: { id: 'o2', name: 'Folded 2' } },
    ])
    const out = await withStaticBaselineFallback<Entity>(db, WS, 'object', [], ['o1', 'o2'], new Set(['o1']))
    expect(out.deleteIds).toEqual(['o1'])
    expect(out.upserts).toEqual([{ id: 'o2', name: 'Folded 2' }])
    expect(calls[0]!.params[3]).toEqual(['o2'])
  })

  it('issues no query when every delete is tombstoned, or there is none', async () => {
    const { db, calls } = fakeDb([{ entity_id: 'o1', data: { id: 'o1' } }])
    expect(await withStaticBaselineFallback<Entity>(db, WS, 'object', [], ['o1'], new Set(['o1'])))
      .toEqual({ upserts: [], deleteIds: ['o1'] })
    expect(await withStaticBaselineFallback<Entity>(db, WS, 'object', [], [], new Set()))
      .toEqual({ upserts: [], deleteIds: [] })
    expect(calls).toHaveLength(0)
  })

  it('a malformed row is treated as absent and logged, never upserted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { db } = fakeDb([
      { entity_id: 'a', data: ['not', 'an', 'object'] },
      { entity_id: 'b', data: 'text' },
      { entity_id: 'c', data: null },
      { entity_id: 'd', data: { id: 'd', name: 'Good' } },
    ])
    const out = await withStaticBaselineFallback<Entity>(db, WS, 'connection', [], ['a', 'b', 'c', 'd'], new Set())
    expect(out.upserts).toEqual([{ id: 'd', name: 'Good' }])
    expect(out.deleteIds).toEqual(['a', 'b', 'c'])
    expect(warn).toHaveBeenCalledTimes(3)
    expect(String(warn.mock.calls[0]![0])).toContain('read_model.static_baseline_row_malformed')
  })
})
