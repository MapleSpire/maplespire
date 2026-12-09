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
 * the regime recommendation — fired at the OBSERVED sizes
 * (literals here, never derived from the constants under test), carrying its
 * citation, and never for a summary or an unmeasured workspace.
 */

import { describe, expect, it } from 'vitest'
import {
  OBJECTS_REMEDY_RESERVE,
  PROMOTION_THRESHOLDS,
  listWorkspaceRegimes,
  recommendRegime,
} from './regimeRecommendation.js'
import type { Queryable } from '../readModel/types.js'

describe('recommendRegime', () => {
  it('fires at 3 000 diagrams and not at 2 999', () => {
    expect(recommendRegime({ regime: 'ordinary', diagramCount: 2_999, objectCount: 0 })).toEqual({ kind: 'none' })
    const at = recommendRegime({ regime: 'ordinary', diagramCount: 3_000, objectCount: 0 })
    expect(at.kind).toBe('recommend-promotion')
    expect(at.kind === 'recommend-promotion' && at.reasons).toEqual([{
      metric: 'diagrams', count: 3_000, threshold: 3_000,
      observed: expect.stringContaining('48 463–57 183 ms'),
      source: 'scale measurement of the hydrating docScope walk (2026-08-12)',
    }])
  })

  it('fires at 12 000 objects and not at 11 999, with D57\'s reserve', () => {
    expect(recommendRegime({ regime: 'ordinary', diagramCount: 0, objectCount: 11_999 })).toEqual({ kind: 'none' })
    const at = recommendRegime({ regime: 'ordinary', diagramCount: 0, objectCount: 12_000 })
    expect(at.kind === 'recommend-promotion' && at.reasons).toEqual([{
      metric: 'objects', count: 12_000, threshold: 12_000,
      observed: expect.stringContaining('3 919–4 062 ms'),
      source: 'capacity bench on three native cells',
      reserve: OBJECTS_REMEDY_RESERVE,
    }])
    expect(OBJECTS_REMEDY_RESERVE).toContain('never measured on a takeover')
  })

  it('names both reasons when both thresholds are passed', () => {
    const both = recommendRegime({ regime: 'ordinary', diagramCount: 10_000, objectCount: 100_000 })
    expect(both.kind === 'recommend-promotion' && both.reasons.map((r) => r.metric)).toEqual(['diagrams', 'objects'])
  })

  it('never recommends for a summary workspace, whatever its size', () => {
    expect(recommendRegime({ regime: 'summary', diagramCount: 30_000, objectCount: 200_000 })).toEqual({ kind: 'already-summary' })
  })

  it('reads a workspace with no stats row as unmeasured, never as small', () => {
    expect(recommendRegime({ regime: 'ordinary', diagramCount: null, objectCount: null })).toEqual({ kind: 'unmeasured' })
    expect(recommendRegime({ regime: 'ordinary', diagramCount: 5_000, objectCount: null })).toEqual({ kind: 'unmeasured' })
  })

  it('cites a source for every threshold, and a cited path exists in the tree', async () => {
    const { existsSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    for (const threshold of Object.values(PROMOTION_THRESHOLDS)) {
      expect(threshold.source.trim().length, 'a threshold names its measurement').toBeGreaterThan(10)
      const first = threshold.source.split(' ')[0]!
      if (!first.includes('/')) continue // a described measurement, not a path
      expect(existsSync(resolve(import.meta.dirname, '../../..', first)), first).toBe(true)
    }
  })
})

describe('listWorkspaceRegimes', () => {
  function fakeDb(rows: Record<string, unknown>[]): Queryable & { sql: string[]; params: unknown[][] } {
    const sql: string[] = []
    const params: unknown[][] = []
    return {
      sql, params,
      query: async <R extends Record<string, unknown>>(text: string, values?: unknown[]) => {
        sql.push(text)
        params.push(values ?? [])
        return { rows: rows as R[], rowCount: rows.length }
      },
    }
  }
  const row = (over: Record<string, unknown>) => ({
    landscape_id: 'L', version_id: 'V', landscape_name: 'n', version_label: 'Main', org_id: 'o',
    static_source: null, diagram_count: '1', object_count: '1', connection_count: '0',
    stats_updated_at: new Date('2026-12-01T00:00:00Z'), ...over,
  })

  it('maps regimes and counts, puts recommendations first, and only reads', async () => {
    const db = fakeDb([
      row({ landscape_id: 'small', object_count: '20' }),
      row({ landscape_id: 'summary', static_source: 'promoted', object_count: '50000' }),
      row({ landscape_id: 'big', object_count: '13000', diagram_count: '10' }),
      row({ landscape_id: 'fresh', object_count: null, diagram_count: null, connection_count: null, stats_updated_at: null }),
    ])
    const result = await listWorkspaceRegimes(db, 10)
    expect(result.workspaces.map((w) => w.landscapeId)).toEqual(['big', 'small', 'summary', 'fresh'])
    expect(result.workspaces.map((w) => w.recommendation.kind)).toEqual(['recommend-promotion', 'none', 'already-summary', 'unmeasured'])
    expect(result.workspaces[2]).toMatchObject({ regime: 'summary', staticSource: 'promoted', objectCount: 50_000 })
    expect(result.workspaces[3]).toMatchObject({ objectCount: null, statsUpdatedAt: null })
    expect(result.workspaces[1].statsUpdatedAt).toBe('2026-12-01T00:00:00.000Z')
    expect(result.truncated).toBe(false)
    expect(db.sql).toHaveLength(1)
    expect(db.sql[0]).toMatch(/^\s*SELECT/)
    expect(db.sql[0]).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/)
    // Only live editable versions: drafts and preparing copies are not workspaces to promote.
    expect(db.sql[0]).toContain("v.kind = 'version'")
    expect(db.sql[0]).toContain("v.status = 'active'")
    expect(db.params[0]).toEqual([11])
  })

  it('says when the list was truncated', async () => {
    const db = fakeDb([row({ landscape_id: 'a' }), row({ landscape_id: 'b' }), row({ landscape_id: 'c' })])
    const result = await listWorkspaceRegimes(db, 2)
    expect(result.workspaces).toHaveLength(2)
    expect(result.truncated).toBe(true)
  })
})
