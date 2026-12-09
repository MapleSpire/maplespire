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
 * the large-workspace read-model work — the boot cleanup of the static projection queue.
 *
 * `ensureReadModelSchema` runs at EVERY boot and deletes the queue rows of the
 * documents whose kind the static projector is not meant to consume from the
 * queue. Its kind list was a literal copy of the storage adapter's enqueue
 * list as it stood in e2002b10; the adapter later learned `registry-shard`
 * (#41) and `registry-inbox`, the copy did not, and every restart
 * erased the projection owed to a summary workspace's registry head and inboxes
 * — a diagram created just before a restart stayed out of `ro_diagrams` until
 * some later write to the same head re-enqueued it.
 *
 * The oracle is a REAL row through the REAL adapter save, then the REAL boot
 * step, then the row. The kind lists below are written out by hand on purpose:
 * importing the constant the fix shares would make this test agree with
 * whatever the constant says.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { generateAutomergeUrl } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace } from './staticWorkspace.js'
import { PostgresStorageAdapter, READ_MODEL_QUEUE_DOCUMENT_KINDS } from '../automergeStorage.js'

const CONNECTION = process.env.TEST_DATABASE_URL

const LANDSCAPE = 'ls-queue-boot'
const VERSION = 'v1'
const KEY = { landscapeId: LANDSCAPE, versionId: VERSION }

/** Every kind a save on a summary workspace owes a projection pass to. */
const PROJECTED_KINDS = [
  'model-meta', 'object-overlay', 'connection-overlay', 'diagram', 'registry-shard', 'registry-inbox',
] as const

/** Kinds nothing writes after promotion (immutable baseline): the rows the
 * cleanup was written to remove, and still must. */
const UNPROJECTED_KINDS = ['object-base', 'connection-base', 'registry', 'model-legacy'] as const

const newDocumentId = (): string => generateAutomergeUrl().slice('automerge:'.length)

describe.skipIf(!CONNECTION)('G4-16o — the boot cleanup keeps the projection a restart still owes', () => {
  let database: IsolatedSchemaDb

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_queue_boot_cleanup')
    await ensureReadModelSchema(database.pool)
    // The stubs the adapter's save writes through (see the #41 review suite).
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version',
      status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB,
      PRIMARY KEY (landscape_id, id))`)
    await database.pool.query(`CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root')
       ON CONFLICT DO NOTHING`,
      [LANDSCAPE, VERSION],
    )
  })
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    for (const table of [
      'read_model_static_document_queue', 'read_model_static_documents', 'read_model_static_workspaces',
    ]) {
      await database.pool.query(`DELETE FROM ${table} WHERE landscape_id = $1 AND version_id = $2`, [LANDSCAPE, VERSION])
    }
    await database.pool.query('DELETE FROM automerge_document_workspace WHERE landscape_id = $1', [LANDSCAPE])
  })

  async function owed(documentId: string): Promise<boolean> {
    const { rows } = await database.pool.query<{ owed: boolean }>(
      `SELECT revision > projected_revision AS owed FROM read_model_static_document_queue
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [LANDSCAPE, VERSION, documentId],
    )
    return rows[0]?.owed ?? false
  }

  async function queued(documentId: string): Promise<boolean> {
    const { rows } = await database.pool.query(
      `SELECT 1 FROM read_model_static_document_queue
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [LANDSCAPE, VERSION, documentId],
    )
    return rows.length > 0
  }

  it('a save of every projected kind is still owed after the boot step — registry head and inbox included', async () => {
    const documents = PROJECTED_KINDS.map((kind) => ({ documentId: newDocumentId(), kind }))
    await markStaticReadModelWorkspace(database.pool, KEY, 'test', documents)
    const adapter = new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true })
    for (const { documentId } of documents) {
      await adapter.save([documentId, 'incremental', 'chunk-1'], new Uint8Array([1, 2, 3]))
    }
    // The premise: the adapter enqueued each one. Without it, "survives the
    // boot" would hold vacuously.
    for (const { documentId, kind } of documents) {
      expect({ kind, owed: await owed(documentId) }).toEqual({ kind, owed: true })
    }

    await ensureReadModelSchema(database.pool) // the restart

    for (const { documentId, kind } of documents) {
      expect({ kind, owed: await owed(documentId) }).toEqual({ kind, owed: true })
    }
  })

  it('a rotated head or an inbox enrolled WITHOUT a save (enrolInStaticQueue shape) survives the boot step', async () => {
    // The projector's own enrolments write the row directly, with no chunk
    // save behind them: a restart is the case they exist for.
    const head = newDocumentId()
    const inbox = newDocumentId()
    await markStaticReadModelWorkspace(database.pool, KEY, 'test', [
      { documentId: head, kind: 'registry-shard' }, { documentId: inbox, kind: 'registry-inbox' },
    ])
    for (const documentId of [head, inbox]) {
      await database.pool.query(
        `INSERT INTO read_model_static_document_queue (
           landscape_id, version_id, document_id, revision, projected_revision, enqueued_at
         ) VALUES ($1, $2, $3, 1, 0, now())`,
        [LANDSCAPE, VERSION, documentId],
      )
    }

    await ensureReadModelSchema(database.pool)

    expect(await owed(head)).toBe(true)
    expect(await owed(inbox)).toBe(true)
  })

  it('still removes what it was written to remove: rows of an immutable-baseline kind', async () => {
    // Control: the cleanup is not deleted to make the test above pass.
    const baseline = UNPROJECTED_KINDS.map((kind) => ({ documentId: newDocumentId(), kind }))
    const kept = { documentId: newDocumentId(), kind: 'diagram' }
    await markStaticReadModelWorkspace(database.pool, KEY, 'test', [...baseline, kept])
    for (const { documentId } of [...baseline, kept]) {
      await database.pool.query(
        `INSERT INTO read_model_static_document_queue (
           landscape_id, version_id, document_id, revision, projected_revision, enqueued_at
         ) VALUES ($1, $2, $3, 1, 0, now())`,
        [LANDSCAPE, VERSION, documentId],
      )
    }

    await ensureReadModelSchema(database.pool)

    for (const { documentId, kind } of baseline) {
      expect({ kind, queued: await queued(documentId) }).toEqual({ kind, queued: false })
    }
    expect(await queued(kept.documentId)).toBe(true)
  })

  it('the shared constant is exactly the projected kinds — the adapter and the boot step read the same list', () => {
    // A kind added to the constant without a projector branch, or one removed
    // from it, changes BOTH the enqueue and the boot cleanup; this pins the
    // set against the hand-written list above so the change is deliberate.
    expect([...READ_MODEL_QUEUE_DOCUMENT_KINDS].sort()).toEqual([...PROJECTED_KINDS].sort())
  })
})
