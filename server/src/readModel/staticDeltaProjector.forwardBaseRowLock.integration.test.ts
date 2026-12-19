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
 * the retired-head merge-base fix, residual (iv) of an internal measurement record: the historical forward
 * now UPDATEs a retired segment's row (its candidate in the ledger
 * transaction, its base at the acknowledgement), under the projection mutex.
 * The baseline compaction's commit takes `FOR SHARE` on the segment rows it
 * folds, without that mutex. Played here with a bare transaction
 * holding `FOR SHARE` on the row, as that commit does: the forward WAITS —
 * observed as a `Lock` wait in `pg_stat_activity`, not inferred from time —
 * and once the share lock is released it completes with nothing lost.
 * What it does not show: the compaction's own code (uncommitted at the time
 * of writing), nor the cost of the wait to the workspace's other passes,
 * refused at the mutex ceiling and rerun.
 *
 * Real Automerge repo, the projector's own dispatch, real PostgreSQL;
 * skips without TEST_DATABASE_URL.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Repo, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { roObject } from './queries.js'

const CONNECTION = process.env.TEST_DATABASE_URL

type Entity = Record<string, unknown> & { id: string }
type Head = { objects?: Record<string, Entity>; writeHeadVersion: number; writeBatchIds: string[]; forwardedBatchIds?: string[] }
type Meta = Record<string, unknown> & { editsObjectShardUrls: string[]; editsObjectShardUrl: string; deletedObjectIds: string[] }
type Kind = 'object-overlay' | 'model-meta'

const OBJECT: Entity = { id: 'o1', name: 'Before', type: 'system', description: 'D0' }

describe.skipIf(!CONNECTION)('a forward blocked by a FOR SHARE on its segment row waits, then completes', () => {
  let database: IsolatedSchemaDb
  let repo: Repo
  let projector: StaticDeltaProjector
  let serial = 0
  let WS = { landscapeId: 'ls-fbrl-0', versionId: 'v1' }

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_forward_base_rowlock')
    await ensureReadModelSchema(database.pool)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version',
      status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB,
      PRIMARY KEY (landscape_id, id))`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT)`)
  })
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    serial += 1
    WS = { landscapeId: `ls-fbrl-${serial}`, versionId: 'v1' }
    repo = new Repo({ network: [] })
    projector = new StaticDeltaProjector(repo, database.pool)
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root')`,
      [WS.landscapeId, WS.versionId],
    )
    await database.pool.query(
      `INSERT INTO read_model_projection_state (landscape_id, version_id, write_fence)
       VALUES ($1, $2, 'lifecycle:promote:under-test')`,
      [WS.landscapeId, WS.versionId],
    )
    await markStaticReadModelWorkspace(database.pool, WS, 'test')
  })
  afterEach(async () => { await projector.stop() })

  const descriptorOf = (handle: DocHandle<unknown>, kind: Kind) => (
    { ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null }
  )
  const register = async (handle: DocHandle<Head> | DocHandle<Meta>, kind: Kind) => {
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: handle.documentId, kind: kind as 'object-overlay' }])
    const internal = projector as unknown as { descriptors: Map<string, Record<string, unknown>> }
    internal.descriptors.set(handle.documentId, descriptorOf(handle as DocHandle<unknown>, kind))
  }
  async function dispatch(handle: DocHandle<Head> | DocHandle<Meta>, kind: Kind): Promise<void> {
    await database.pool.query(
      `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE
         SET revision = read_model_static_document_queue.revision + 1`,
      [WS.landscapeId, WS.versionId, handle.documentId],
    )
    const internal = projector as unknown as {
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }
    await internal.project(descriptorOf(handle as DocHandle<unknown>, kind), handle as DocHandle<unknown>)
  }

  it('the forward waits on the share lock (a Lock wait, observed), and after its release carries the late write and advances the base', async () => {
    const retired = repo.create<Head>({ objects: { o1: { ...OBJECT } }, writeHeadVersion: 2, writeBatchIds: ['b-first'] })
    const current = repo.create<Head>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Meta>({
      groups: {}, editsObjectShardUrls: [retired.url], editsObjectShardUrl: retired.url, deletedObjectIds: [],
    })
    await register(meta, 'model-meta')
    await register(retired, 'object-overlay')
    await register(current, 'object-overlay')
    await dispatch(meta, 'model-meta')
    await dispatch(retired, 'object-overlay')
    meta.change((doc) => {
      doc.editsObjectShardUrls.push(current.url)
      doc.editsObjectShardUrl = current.url
    })
    await dispatch(meta, 'model-meta')
    await dispatch(current, 'object-overlay')
    retired.change((doc) => {
      doc.objects!.o1!.description = 'Paul'
      doc.writeBatchIds.push('b-paul-1')
    })

    // The compaction's commit, played bare: FOR SHARE on the retired row.
    const compaction = await database.pool.connect()
    let settled = false
    let pass: Promise<void> | undefined
    try {
      const compactionPid = (await compaction.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
      await compaction.query('BEGIN')
      const { rowCount } = await compaction.query(
        `SELECT 1 FROM read_model_overlay_segments
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3 FOR SHARE`,
        [WS.landscapeId, WS.versionId, retired.documentId],
      )
      expect(rowCount, 'control: the row exists and is share-locked').toBe(1)
      pass = dispatch(retired, 'object-overlay').finally(() => { settled = true })
      // Observed, not slept on: a backend blocked by THIS transaction (other
      // suites may share the database), waiting on a Lock for an UPDATE of
      // the segment row.
      const deadline = Date.now() + 15_000
      let waiting = 0
      while (Date.now() < deadline) {
        waiting = Number((await database.pool.query<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity
            WHERE $1 = ANY(pg_blocking_pids(pid)) AND wait_event_type = 'Lock'
              AND query ILIKE '%UPDATE read_model_overlay_segments%'`,
          [compactionPid],
        )).rows[0]!.n)
        if (waiting > 0 || settled) break
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      expect(settled, 'the forward did not get past the share lock').toBe(false)
      expect(waiting, 'a Lock wait on the segment row was observed').toBeGreaterThan(0)
      await compaction.query('COMMIT')
    } catch (error) {
      await compaction.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      compaction.release()
    }
    await pass
    // Nothing lost: the forward landed, its batch settled, the base advanced.
    expect(current.doc()!.objects!.o1).toMatchObject({ description: 'Paul' })
    await dispatch(current, 'object-overlay')
    expect(await roObject(database.pool, WS, 'o1')).toMatchObject({ description: 'Paul' })
    const ack = (await database.pool.query<{ status: string }>(
      `SELECT status FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2 AND batch_id = 'b-paul-1'`,
      [WS.landscapeId, WS.versionId],
    )).rows[0]?.status
    expect(ack).toBe('forwarded')
    const row = (await database.pool.query<{ base: Record<string, Entity> | null; owed: boolean }>(
      `SELECT segment.forward_base_snapshot AS base, queue.revision > queue.projected_revision AS owed
         FROM read_model_overlay_segments segment
         JOIN read_model_static_document_queue queue
           ON queue.landscape_id = segment.landscape_id AND queue.version_id = segment.version_id
          AND queue.document_id = segment.document_id
        WHERE segment.landscape_id = $1 AND segment.version_id = $2 AND segment.document_id = $3`,
      [WS.landscapeId, WS.versionId, retired.documentId],
    )).rows[0]
    expect(row?.owed, 'the pass was acknowledged').toBe(false)
    expect(row?.base?.o1).toMatchObject({ description: 'Paul' })
  })
})
