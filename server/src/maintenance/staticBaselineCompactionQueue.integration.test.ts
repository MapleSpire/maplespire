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

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from '../readModel/schema.js'
import { ensureMaintenanceSchema } from './schema.js'
import {
  createStaticBaselineCompactionQueue,
  staticBaselineCompactionDueWorkSeam,
  staticBaselineCompactionMode,
} from './staticBaselineCompactionQueue.js'

const CONNECTION = process.env.TEST_DATABASE_URL

it('STATIC_BASELINE_COMPACTION: report unless off or apply; anything else reads as report', () => {
  for (const [value, mode] of [[undefined, 'report'], ['', 'report'], [' OFF ', 'off'], ['off', 'off'], ['apply', 'apply'], [' Apply ', 'apply'], ['applied', 'report'], ['x', 'report']] as const) {
    expect(staticBaselineCompactionMode({ STATIC_BASELINE_COMPACTION: value }), String(value)).toBe(mode)
  }
})

describe.skipIf(!CONNECTION)('the static baseline compaction queue over real due-work rows', () => {
  let database: IsolatedSchemaDb
  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'compaction_queue')
    const { pool } = database
    await ensureReadModelSchema(pool)
    await pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT,
      kind TEXT DEFAULT 'version', status TEXT DEFAULT 'active', base_manifest JSONB, PRIMARY KEY (landscape_id, id))`)
    await ensureMaintenanceSchema(pool)
    for (const version of ['summary', 'ordinary', 'draft']) {
      await pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ('l', $1, 'automerge:' || $1)`, [version])
    }
    await pool.query(`INSERT INTO read_model_static_workspaces (landscape_id, version_id, source) VALUES ('l', 'summary', 'test')`)
    await pool.query(
      `INSERT INTO read_model_static_workspaces (landscape_id, version_id, source, base_version_id) VALUES ('l', 'draft', 'test', 'summary')`)
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  it('reports a summary workspace ONCE per slot: not an ordinary one, not a sparse draft, under its own job name and log name', async () => {
    const ran: string[] = []
    const lines: string[] = []
    const build = () => createStaticBaselineCompactionQueue({
      queue: staticBaselineCompactionDueWorkSeam(database.pool, 'cell-1'),
      mode: () => 'report',
      run: async (workspace) => {
        ran.push(workspace.versionId)
        return { ran: true, outcome: 'planned', summary: 'one line', retry: false }
      },
      log: (line) => { lines.push(line) },
    })
    expect(await build().tick()).toMatchObject({ ran: true, enqueued: 1, claimed: 1, completed: 1 })
    expect(await build().tick(), 'a restarted process finds the slot done').toMatchObject({ enqueued: 0, claimed: 0 })
    expect(ran).toEqual(['summary'])
    expect(lines.join('\n')).toContain('[static-baseline-compaction-queue]')
    const { rows } = await database.pool.query(`SELECT DISTINCT job_name FROM maintenance_due_work`)
    expect(rows).toEqual([{ job_name: 'static_baseline_compaction' }])
  })
})
