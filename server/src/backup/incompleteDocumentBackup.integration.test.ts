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

/** An accepted, still incomplete document goes through a backup and a
 * restore with its damaged bytes, its waiting changes and its incident, and
 * the lost change still applies afterwards. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as A from '@automerge/automerge'
import { Repo } from '@automerge/automerge-repo'
import { Pool } from 'pg'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { durableHeadsDecoder } from '../readModel/durableHeadsDecoder.js'
import { loadedShort } from '../readModel/incompleteDocumentGuards.js'
import { ensureReadModelSchema } from '../readModel/schema.js'
import { readStoredRows, surveyStoredDocument } from '../readModel/storedDocumentSurvey.js'
import { createDatabaseBackup, createTemporaryRestoreDatabase, DockerPgTools, NativePgTools, restoreAndVerifyDatabase } from './backupRestore.js'

const URL = process.env.BACKUP_RESTORE_TEST_DATABASE_URL
const CONTAINER = process.env.BACKUP_RESTORE_TEST_PG_CONTAINER
type Shard = { objects: Record<string, { name: string }>; text: string }

describe.skipIf(!URL)('an incomplete document through a backup and a restore', () => {
  afterAll(async () => { await durableHeadsDecoder.close() })

  it('keeps every row and the incident, and the lost change still applies', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const directory = await mkdtemp(join(tmpdir(), 'maplespire-incomplete-doc-'))
    const source = await createTemporaryRestoreDatabase(URL!)
    const target = await createTemporaryRestoreDatabase(URL!)
    const open = (url: string) => guardIdleClientErrors(new Pool({ connectionString: url, max: 2 }), 'incomplete-doc-backup')
    const before = open(source.url)
    const after = open(target.url)
    const repoOn = (db: Pool) => new Repo({ storage: new PostgresStorageAdapter({ db }), network: [], saveDebounceRate: 0 })
    try {
      await before.query(`
        CREATE TABLE automerge_document_workspace (document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL);
        CREATE TABLE landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE versions (id TEXT NOT NULL, landscape_id TEXT NOT NULL, root_url TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active', PRIMARY KEY (landscape_id, id))`)
      await ensureReadModelSchema(before)
      await before.query(`CREATE TABLE automerge_storage (key TEXT PRIMARY KEY, data BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
      const seed = repoOn(before)
      const shard = seed.create<Shard>({
        objects: { x: { name: 'x0' } },
        // Long enough that each later change keeps its own stored row.
        text: Array.from({ length: 400 }, (_, i) => `${i * 7919}`).join('-'),
      })
      await seed.flush()
      const edit = async (name: string) => {
        shard.change((d) => { d.objects[name] = { name } })
        await seed.flush()
        return A.getLastLocalChange(shard.doc() as A.Doc<Shard>)!
      }
      const lost = await edit('lost')
      await edit('waiting')
      await seed.shutdown()
      expect((await before.query('UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE data = $1', [Buffer.from(lost)])).rowCount).toBe(1)
      // A save sets the damaged row aside.
      const saving = repoOn(before)
      const live = await saving.find<Shard>(shard.url)
      live.change((d) => { d.objects.later = { name: 'later' } })
      await saving.flush()
      await saving.shutdown()
      await before.query(`INSERT INTO read_model_incomplete_documents (document_id, landscape_id, version_id, role, state, missing, accepted_at, accepted_by, accepted_digest)
        VALUES ($1, 'l', 'v', 'shard', 'accepted', $2, now(), 'operator', 'digest')`, [shard.documentId, [A.decodeChange(lost).hash]])
      const rows = async (db: Pool) => ({
        stored: (await db.query('SELECT key, md5(data) AS data, arrival_seq FROM automerge_storage ORDER BY key')).rows,
        incidents: (await db.query('SELECT document_id, state, missing, accepted_by, resolved_at FROM read_model_incomplete_documents')).rows,
      })
      const kept = await rows(before)
      expect(kept.stored.filter(({ key }) => key.split('/')[1] === 'unreadable')).toHaveLength(1)

      const pgTools = CONTAINER ? new DockerPgTools(CONTAINER) : new NativePgTools()
      await createDatabaseBackup({ databaseUrl: source.url, bundleDirectory: join(directory, 'bundle'), pgTools, assetDirectory: join(directory, 'none') })
      const verified = await restoreAndVerifyDatabase({
        sourceDatabaseUrl: source.url, targetDatabaseUrl: target.url, bundleDirectory: join(directory, 'bundle'), pgTools })
      expect(verified).toMatchObject({ outcome: 'passed' })
      expect(await rows(after)).toEqual(kept)

      loadedShort().clear()
      const restored = repoOn(after)
      const back = await restored.find<Shard>(shard.url)
      expect(loadedShort().has(shard.documentId)).toBe(true)
      expect(Object.keys(back.doc().objects)).not.toContain('waiting')
      back.update((doc) => A.applyChanges(doc, [lost])[0])
      await restored.flush()
      await restored.shutdown()
      expect(Object.keys(back.doc().objects).sort()).toEqual(['later', 'lost', 'waiting', 'x'])
      const { verdict } = await surveyStoredDocument(shard.documentId, await readStoredRows(after, shard.documentId))
      expect(verdict.kind).toBe('complete')
    } finally {
      await before.end()
      await after.end()
      await source.drop()
      await target.drop()
      await rm(directory, { recursive: true, force: true })
      vi.restoreAllMocks()
    }
  }, 240_000)
})
