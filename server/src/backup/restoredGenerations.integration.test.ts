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
 * What a REAL backup and restore (`pg_dump`/`pg_restore`, through
 * `createDatabaseBackup` and `restoreAndVerifyDatabase`) does to the counters a
 * browser's offline copy is compared with, on both planes.
 *
 * The browser half is `src/lib/offline/offlineCopyAfterRestore.test.ts`, whose
 * simulated server assumes exactly what is asserted here.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import {
  createDatabaseBackup,
  createTemporaryRestoreDatabase,
  DockerPgTools,
  NativePgTools,
  restoreAndVerifyDatabase,
} from './backupRestore.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { appendReadModelChange, readHistoryMark, roReadModelChanges } from '../readModel/changeFeed.js'
import { beginReadModelProjection, completeReadModelProjection } from '../readModel/health.js'
import { ensureReadModelSchema } from '../readModel/schema.js'
import { markStaticReadModelWorkspace } from '../readModel/staticWorkspace.js'
import { runTeardownSteps } from '../runtime/teardownSteps.js'

const TEST_DATABASE_URL = process.env.BACKUP_RESTORE_TEST_DATABASE_URL
const TEST_CONTAINER = process.env.BACKUP_RESTORE_TEST_PG_CONTAINER

const ORDINARY = { landscapeId: 'ws-ordinary', versionId: 'main' }
const SUMMARY = { landscapeId: 'ws-summary', versionId: 'main' }

describe.skipIf(!TEST_DATABASE_URL)('generations across a real restore', () => {
  let source: Awaited<ReturnType<typeof createTemporaryRestoreDatabase>>
  let target: Awaited<ReturnType<typeof createTemporaryRestoreDatabase>>
  let sourcePool: Pool
  let targetPool: Pool
  let directory: string

  async function advanceTo(pool: Pool, key: typeof ORDINARY, generation: number): Promise<void> {
    for (;;) {
      const token = await beginReadModelProjection(pool, key, null, 'object_shard')
      await appendReadModelChange(pool, key, token, { kind: 'objects', upsertIds: [`o${token.generation}`], deleteIds: [] })
      await completeReadModelProjection(pool, key, token)
      if (token.generation >= generation) return
    }
  }

  /** The event row of one generation, its date at full (microsecond) precision. */
  async function event(pool: Pool, key: typeof ORDINARY, generation: number): Promise<string | null> {
    const { rows } = await pool.query<{ at: string }>(
      `SELECT (extract(epoch FROM created_at) * 1000000)::bigint::text AS at FROM read_model_change_events
        WHERE landscape_id = $1 AND version_id = $2 AND generation = $3`,
      [key.landscapeId, key.versionId, generation],
    )
    return rows[0]?.at ?? null
  }

  beforeAll(async () => {
    source = await createTemporaryRestoreDatabase(TEST_DATABASE_URL!)
    target = await createTemporaryRestoreDatabase(TEST_DATABASE_URL!)
    sourcePool = guardIdleClientErrors(new Pool({ connectionString: source.url, max: 2 }), 'restoredGenerations:source')
    const tools = TEST_CONTAINER ? new DockerPgTools(TEST_CONTAINER) : new NativePgTools()
    directory = await mkdtemp(join(tmpdir(), 'maplespire-restored-generations-'))
    await sourcePool.query(`
      CREATE TABLE automerge_storage (key TEXT PRIMARY KEY, data BYTEA NOT NULL);
      CREATE TABLE automerge_document_workspace (
        document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL
      );
      CREATE TABLE landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE versions (
        id TEXT NOT NULL, landscape_id TEXT NOT NULL, root_url TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
        PRIMARY KEY (landscape_id, id)
      );
    `)
    await ensureReadModelSchema(sourcePool)
    await markStaticReadModelWorkspace(sourcePool, SUMMARY, 'restored-generations-fixture', [{ documentId: 'doc-meta', kind: 'model-meta' }])
    for (const key of [ORDINARY, SUMMARY]) await advanceTo(sourcePool, key, 50)
    const bundle = join(directory, 'bundle')
    await createDatabaseBackup({
      databaseUrl: source.url, bundleDirectory: bundle, pgTools: tools, assetDirectory: join(directory, 'no-assets'),
    })
    // Work after the backup: what the restore undoes.
    for (const key of [ORDINARY, SUMMARY]) await advanceTo(sourcePool, key, 90)
    await restoreAndVerifyDatabase({
      sourceDatabaseUrl: source.url, targetDatabaseUrl: target.url, bundleDirectory: bundle, pgTools: tools,
    })
    targetPool = guardIdleClientErrors(new Pool({ connectionString: target.url, max: 2 }), 'restoredGenerations:target')
  }, 240_000)

  afterAll(async () => {
    await runTeardownSteps([
      { name: 'target', run: async () => { await targetPool?.end(); await target?.drop() } },
      { name: 'source', run: async () => { await sourcePool?.end(); await source?.drop() } },
      { name: 'directory', run: () => rm(directory, { recursive: true, force: true }) },
    ], { stepTimeoutMs: 90_000, label: 'restored-generations teardown' })
  }, 240_000)

  it.each([['ordinary', ORDINARY], ['summary', SUMMARY]])(
    'moves the generation back, keeps the past events, and reuses the numbers (%s workspace)',
    async (_plane, key) => {
      // Before the restore, a copy could be at 90.
      expect((await roReadModelChanges(sourcePool, key, { afterGeneration: 90 })).projectionGeneration).toBe(90)

      // Restored: behind that copy, and the feed answers it an empty page.
      expect(await roReadModelChanges(targetPool, key, { afterGeneration: 90 })).toMatchObject({
        projectionGeneration: 50, events: [], hasMore: false, resetRequired: false,
      })

      // What the mark adds to that same answer.
      const atBackup = await readHistoryMark(sourcePool, key, 50)
      const afterBackup = await readHistoryMark(sourcePool, key, 90)
      const asked = async (mark: string | null) => {
        expect(mark).not.toBeNull()
        return (await roReadModelChanges(targetPool, key, { afterGeneration: 90, mark })).sameHistory
      }
      expect(await asked(afterBackup)).toBe(false)
      expect(await asked(atBackup)).toBe(true)

      // The shared past keeps its identity, to the microsecond.
      const shared = await event(sourcePool, key, 50)
      expect(shared).not.toBeNull()
      expect(await event(targetPool, key, 50)).toBe(shared)

      // Past 90 again: the feed serves that copy an increment, with no reset,
      // over a history that is not its own.
      await advanceTo(targetPool, key, 92)
      const page = await roReadModelChanges(targetPool, key, { afterGeneration: 90 })
      expect(page).toMatchObject({ projectionGeneration: 92, nextGeneration: 92, resetRequired: false })
      expect(page.events.map((one) => one.generation)).toEqual([91, 92])

      // The number 90 is reused; the event under it is another one.
      const reused = await event(targetPool, key, 90)
      expect(reused).not.toBeNull()
      expect(reused).not.toBe(await event(sourcePool, key, 90))
      expect(await asked(afterBackup)).toBe(false)
      expect(await asked(atBackup)).toBe(true)
    },
  )
})
