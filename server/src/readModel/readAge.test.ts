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

/** Without a database: what is asked of it, and the two routes' wiring. */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { modelEntityBody } from './readAge.js'
import type { Queryable } from './types.js'

const KEY = { landscapeId: 'ls', versionId: 'v1' }

function recording(rows: Record<string, unknown>[]): { db: Queryable; asked: { text: string; params?: unknown[] }[] } {
  const asked: { text: string; params?: unknown[] }[] = []
  return {
    asked,
    db: {
      query: async (text: string, params?: unknown[]) => {
        asked.push({ text, params })
        return { rows: rows as never[], rowCount: rows.length }
      },
    },
  }
}

describe.each([['object', 'ro_objects'], ['connection', 'ro_connections']] as const)('GET /api/model/%s/:id', (kind, table) => {
  it.each([[undefined], [''], ['0'], ['true'], [['1']], [['1', '1']], [{ a: '1' }]])('age=%j is not asking: the query and the body of today', async (param) => {
    const { db, asked } = recording([{ data: { id: 'x' } }])
    expect(await modelEntityBody(db, KEY, kind, 'x', param)).toEqual({ [kind]: { id: 'x' } })
    expect(asked).toEqual([{
      text: `SELECT data FROM ${table} WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
      params: ['ls', 'v1', 'x'],
    }])
  })

  it('age=1: the row and its age in ONE statement, the workspace read is named', async () => {
    const { db, asked } = recording([{ data: { id: 'x' }, generation: '12', era: '1:2:3' }])
    expect(await modelEntityBody(db, KEY, kind, 'x', '1')).toEqual({
      [kind]: { id: 'x' }, age: { v: 1, landscapeId: 'ls', versionId: 'v1', era: '1:2:3', generation: 12 },
    })
    expect(asked).toHaveLength(1)
    expect(asked[0].text).toContain(table)
    expect(asked[0].text).toContain('read_model_projection_state')
  })

  it.each([
    ['no state row', { generation: null, era: null }],
    ['never projected', { generation: '0', era: '1:2:3' }],
    ['a generation a number cannot hold', { generation: '9007199254740993', era: '1:2:3' }],
    ['no era', { generation: '12', era: null }],
  ])('%s: neither era nor generation, never a zero', async (_name, state) => {
    const { db } = recording([{ data: { id: 'x' }, ...state }])
    expect(await modelEntityBody(db, KEY, kind, 'x', '1'))
      .toEqual({ [kind]: { id: 'x' }, age: { v: 1, landscapeId: 'ls', versionId: 'v1' } })
  })

  it('absent: no body, so the route answers its 404 without an age', async () => {
    expect(await modelEntityBody(recording([]).db, KEY, kind, 'x', '1')).toBeUndefined()
    expect(await modelEntityBody(recording([]).db, KEY, kind, 'x', undefined)).toBeUndefined()
  })

  // `index.ts` cannot be loaded by a test (see `workspaceRootRouteWiring.test.ts`).
  // The WHOLE body, not its lines: a line added around the right call would pass otherwise.
  it('the route reads the workspace it resolved, and transmits `age` and the 404', () => {
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    const marker = `app.get('/api/model/${kind}/:id'`
    expect(index.split(marker), 'void-run guard').toHaveLength(2)
    const route = index.split(marker)[1].split('\n  }))\n')[0]
    const statements = route.split('\n').slice(1).map((line) => line.trim()).filter((line) => !line.startsWith('//'))
    expect(statements).toEqual([
      'const key = await ensureWorkspace(req, res)',
      'if (!key) return',
      `const body = await modelEntityBody(pool, key, '${kind}', String(req.params.id), req.query.age)`,
      "if (!body) { res.status(404).json({ error: 'not found' }); return }",
      'res.json(body)',
    ])
  })
})
