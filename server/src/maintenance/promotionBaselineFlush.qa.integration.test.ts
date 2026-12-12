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
 * the promotion's flush of its base documents before
 * the seed. The author's test edits an OBJECT base; flushing only those, and
 * reporting a duration of 0, both survived it. Here a CONNECTION base is
 * edited behind the Repo's debounce, on a storage whose saves take time.
 * And the shared maintenance loop's default log name (the reaper's).
 * Skips without TEST_DATABASE_URL, the last case excepted.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { Repo } from '@automerge/automerge-repo'

import { createEmptyRoot } from '../automergeServer.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { openBootstrapScope } from '../bootstrapScope.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { appendMetaUrl } from '../modelMetaUrls.js'
import { coverWorkspace } from '../rbac/claimCoverage.js'
import { digestOfIds } from '../readModel/contentDigest.js'
import { ensureReadModelSchema } from '../readModel/schema.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { promoteSummaryWorkspace } from './promoteSummaryWorkspace.js'
import { createStaticPlaneReaperQueue } from './staticPlaneReaperQueue.js'

const CONNECTION = process.env.TEST_DATABASE_URL

it('the static plane reaper keeps its own log name (the loop is shared with the compaction)', async () => {
  const lines: string[] = []
  const workspace = { landscapeId: 'l', versionId: 'v' }
  const queue = createStaticPlaneReaperQueue({
    queue: {
      maintainable: async () => [workspace], summaryWorkspaces: async () => [workspace], prune: async () => 0, enqueue: async () => true,
      claim: async () => [{ job: 'static_plane_reaper', ...workspace, slot: new Date(0), attempts: 1 }],
      complete: async () => undefined, release: async () => undefined,
    },
    mode: () => 'report',
    run: async () => ({ ran: true, outcome: 'x', summary: 'one line', retry: false }),
    log: (line) => { lines.push(line) },
  })
  await queue.tick()
  expect(lines).toEqual(['[static-plane-reaper-queue] one line'])
})

describe.skipIf(!CONNECTION)('promotion: the base documents are flushed before the static baseline seed (QA)', () => {
  let database: IsolatedSchemaDb
  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'promotionFlushQa:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'promotion_flush_qa')
    await ensureReadModelSchema(database.pool)
    await database.pool.query('CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq')
    for (const ddl of [
      `versions (landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT,
         kind TEXT DEFAULT 'version', status TEXT DEFAULT 'active', base_manifest JSONB, PRIMARY KEY (landscape_id, id))`,
      `automerge_storage (key TEXT PRIMARY KEY, data BYTEA NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`,
      `automerge_document_workspace (document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
         registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `workspace_claim_coverage (landscape_id TEXT NOT NULL, version_id TEXT NOT NULL, covered BOOLEAN NOT NULL,
         protocol INTEGER NOT NULL, invalidations BIGINT NOT NULL DEFAULT 0, covered_at TIMESTAMPTZ,
         invalidated_at TIMESTAMPTZ, invalidated_reason TEXT, PRIMARY KEY (landscape_id, version_id))`,
    ]) await database.pool.query(`CREATE TABLE IF NOT EXISTS ${ddl}`)
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  it('a CONNECTION base write still in memory is in the baseline, and the flush reports the time it held the quiesce', async () => {
    const { pool } = database
    const key = { landscapeId: 'L', versionId: 'V' }
    const where = [key.landscapeId, key.versionId]
    const storage = new PostgresStorageAdapter({ db: pool })
    const object = { id: 'o-1', type: 'system', name: 'O' }
    const connection = { id: 'c-1', fromId: 'o-1', toId: 'o-1', label: 'Before' }

    const writer = new Repo({ storage, network: [], saveDebounceRate: 0 })
    let rootUrl: string
    let connectionUrl: string
    try {
      const created = await createEmptyRoot(
        writer, openBootstrapScope(key, { kind: 'unfenced', reason: 'no-forker' }), { starterDiagram: true })
      rootUrl = created.rootUrl
      const root = (await findReadyDocument<{ modelMetaUrl?: string; shardUrls?: string[] }>(writer, created.rootUrl)).doc()!
      const meta = await findReadyDocument<Record<string, unknown>>(writer, root.modelMetaUrl!)
      const objects = writer.create({ objects: { 'o-1': object } })
      const connections = writer.create({ connections: { 'c-1': connection } })
      connectionUrl = connections.url
      meta.change((doc) => {
        appendMetaUrl(doc, 'objectShardUrls', objects.url)
        appendMetaUrl(doc, 'connectionShardUrls', connections.url)
      })
      await writer.flush()
      await pool.query('INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)', [...where, rootUrl])
      await pool.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) SELECT id, $1, $2 FROM unnest($3::text[]) id`,
        [...where, [...created.documentIds, objects.documentId, connections.documentId]])
      const registry = (await findReadyDocument<{ diagrams: Record<string, { docUrl: string }> }>(writer, root.shardUrls![0]!)).doc()!
      const [diagramId, diagram] = Object.entries(registry.diagrams)[0]!
      await pool.query('INSERT INTO ro_diagrams (landscape_id, version_id, id, data) VALUES ($1, $2, $3, $4::jsonb)',
        [...where, diagramId, JSON.stringify({ id: diagramId, docUrl: diagram.docUrl })])
      await pool.query('INSERT INTO ro_objects (landscape_id, version_id, id, data) VALUES ($1, $2, $3, $4::jsonb)',
        [...where, 'o-1', JSON.stringify(object)])
      await pool.query('INSERT INTO ro_connections (landscape_id, version_id, id, data, from_id, to_id) VALUES ($1, $2, $3, $4::jsonb, $5, $5)',
        [...where, 'c-1', JSON.stringify(connection), 'o-1'])
      await coverWorkspace(pool, key, '0')
      await pool.query(
        `INSERT INTO read_model_projection_state (landscape_id, version_id, observed_generation, projected_generation,
           projector_attached, projector_instance_id, last_projected_at, last_projection_kind, content_digest)
         VALUES ($1, $2, 1, 1, true, 'qa', now(), 'cold_build', $3::jsonb)`,
        [...where, JSON.stringify({
          object: { ...digestOfIds(['o-1']), g: 1 }, connection: { ...digestOfIds(['c-1']), g: 1 },
          group: { ...digestOfIds([]), g: 1 }, diagram: { ...digestOfIds([diagramId]), g: 1 },
        })])
    } finally {
      await writer.shutdown()
    }

    const connectionId = connectionUrl.slice('automerge:'.length)
    let delayed = 0
    const slowStorage = new Proxy(storage, {
      get(target, prop) {
        const value = Reflect.get(target, prop)
        if (typeof value !== 'function') return value
        if (prop !== 'save' && prop !== 'saveBatch') return value.bind(target)
        return async (...args: unknown[]) => {
          if (JSON.stringify(args[0]).includes(connectionId)) {
            delayed += 1
            await new Promise((resolve) => setTimeout(resolve, 60))
          }
          return value.apply(target, args)
        }
      },
    })
    const repo = new Repo({ storage: slowStorage, network: [], saveDebounceRate: 3_600_000 })
    let now = 1_700_000_000_000
    try {
      const report = await promoteSummaryWorkspace({
        db: pool, repo, storage, workspace: key, apply: true, residency: null, connectedPeers: () => 0,
        expectedProjectorInstanceId: 'qa', clock: () => now, sleep: async (ms) => { now += ms },
        hooks: {
          onStep: async (step) => {
            if (step !== 'static-committed') return
            const live = await findReadyDocument<{ connections: Record<string, { label: string }> }>(repo, connectionUrl)
            live.change((doc) => { doc.connections['c-1']!.label = 'First' })
            await new Promise((resolve) => setTimeout(resolve, 150)) // the throttle's leading edge, if any
            delayed = 0
            live.change((doc) => { doc.connections['c-1']!.label = 'Last word' })
          },
        },
      })
      expect(report.blockers).toEqual([])
      expect(report.applied!.baselineSeed).toMatchObject({ outcome: 'seeded' })
      expect(delayed, 'anti-void: the flush had the connection base to save').toBeGreaterThan(0)
      expect(report.applied!.baselineFlushMs).toBeGreaterThanOrEqual(50)
    } finally {
      await repo.shutdown()
    }
    const { rows } = await pool.query(
      `SELECT data->>'label' AS label FROM read_model_static_baseline_entities
        WHERE landscape_id = $1 AND version_id = $2 AND collection = 'connection' AND entity_id = 'c-1'`, where)
    expect(rows).toEqual([{ label: 'Last word' }])
  }, 60_000)
})
