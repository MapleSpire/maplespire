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
 * the summary version copy — the asynchronous copy of a summary workspace against a real
 * PostgreSQL and real Automerge storage, on a performance-seeded summary
 * workspace edited by the REAL static projector:
 *
 *  - exit (1): the request answers `preparing` and the copy is published by
 *    the job; nothing serves it in between;
 *  - exit (2)/(4): edits of every kind made on the source AFTER the request
 *    (overlay rename, tombstone, a new diagram through the registry head, a
 *    DiagramDoc edit), a DiagramDoc of the source DELETED from storage after
 *    the request, none of it in the copy; the copy's rows equal the source's at
 *    the request (docUrls aside: they are the copy's), its seal equals the
 *    source's seal at the request, the static cold build of the copy reads
 *    `equal`, and the copy names no document of its source;
 *  - DiagramDocs forked on first open, with their whole history;
 *  - a run interrupted at every phase, then resumed, publishes once;
 *  - a deleted copy leaves no ledger row.
 *
 * Skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'
import * as A from '@automerge/automerge'
import { generateAutomergeUrl, Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { readMetaUrl } from '../modelMetaUrls.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE, type PerformanceTagSnapshot } from '../performanceSeed/types.js'
import type { PerformanceWorkspaceResult } from '../performanceSeed/workspace.js'
import { createSeededWorkspaceRoot } from '../testing/seededWorkspace.js'
import { materializePerformanceReadModel, performanceWorkspaceTransportDocuments } from '../performanceSeed/readModel.js'
import { diagramStoredState } from './diagramStoredState.js'
import { ensureReadModelSchema } from './schema.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { runStaticColdBuild, STATIC_COLD_BUILD_TABLES } from './staticColdBuild.js'
import type { WorkspaceKey } from './projector.js'
import { ensureMaintenanceSchema } from '../maintenance/schema.js'
import { ensureVersionCopyStorageTrigger } from './versionCopySchema.js'
import {
  ensureVersionCopyDiagram,
  markVersionCopyFailed,
  requestVersionCopy,
  runVersionCopy,
  versionCopyPending,
  type VersionCopyPhase,
} from './versionCopy.js'
import { staticReadModelQueryWorkspaceIfPresent } from './staticWorkspace.js'
import { appendReadModelChange, roReadModelChanges } from './changeFeed.js'
import { beginReadModelProjection, completeReadModelProjection } from './health.js'
import { roObjectCachePage } from './objectExplorer.js'
import { fsckWorkspace } from '../maintenance/workspaceFsck.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-version-copy'
const LANDSCAPE = 'ls-version-copy'

const tags = (): PerformanceTagSnapshot[] => Array.from({ length: 6 }, (_, index) => ({
  tagId: `tag-${index}`, value: `Tag ${index}`, color: '#336699',
  groupId: `group-${index % 2}`, groupName: `Group ${index % 2}`, catalogRevision: 1,
}))

type Json = Record<string, unknown>

/** The comparable content of a table for one workspace: every column but the
 * workspace's own, timestamps, and a JSON column's `docUrl` (the copy's
 * DiagramDocs have the copy's ids — that difference is the point). */
async function tableContent(db: pg.Pool, table: string, key: WorkspaceKey): Promise<string[]> {
  const { rows: columns } = await db.query<{ name: string; type: string }>(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    [table],
  )
  const list = columns
    .filter((column) => !['landscape_id', 'version_id'].includes(column.name) && !column.type.startsWith('timestamp'))
    .map((column) => column.type === 'jsonb' ? `("${column.name}" - 'docUrl') AS "${column.name}"` : `"${column.name}"`)
  // Generated (spot_*) columns are content too; any column is compared.
  const { rows } = await db.query<{ row: string }>(
    `SELECT row_to_json(side)::text AS row FROM (SELECT ${list.join(', ')} FROM ${table}
      WHERE landscape_id = $1 AND version_id = $2) side ORDER BY 1`,
    [key.landscapeId, key.versionId],
  )
  return rows.map((row) => row.row)
}

describe.skipIf(!CONNECTION)('the asynchronous copy of a summary workspace (Postgres)', () => {
  let database: IsolatedSchemaDb
  let storage: PostgresStorageAdapter
  let plan: PerformanceSeedPlan
  let seeded: PerformanceWorkspaceResult
  let run = 0
  let source: WorkspaceKey

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'versionCopy:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'version_copy')
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT 'v', root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
      base_manifest JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await database.pool.query(`CREATE INDEX IF NOT EXISTS idx_automerge_storage_doc_updated
      ON automerge_storage ((split_part(key, '/', 1)), updated_at)`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL,
      version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS scopes (
      kind TEXT NOT NULL, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    await ensureReadModelSchema(database.pool)
    await ensureVersionCopyStorageTrigger(database.pool)
    await ensureMaintenanceSchema(database.pool)
    storage = new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true })
    plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE,
      tags: tags(),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 9,
    })
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    run += 1
    source = { landscapeId: LANDSCAPE, versionId: `source-${run}` }
    seeded = await createSeededWorkspaceRoot(storage, plan, { modelShardSize: 200, registryShardSize: 4 })
    await database.pool.query(`INSERT INTO versions (id, landscape_id, root_url) VALUES ($1, $2, $3)`,
      [source.versionId, source.landscapeId, seeded.rootUrl])
    await materializePerformanceReadModel({
      db: database.pool, key: source, orgId: ORG, plan,
      diagramDocumentUrls: seeded.diagramDocumentUrls,
      staticDocumentUrls: performanceWorkspaceTransportDocuments(seeded),
    })
  }, 120_000)

  async function liveProjector(key: WorkspaceKey) {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const projector = new StaticDeltaProjector(repo, database.pool)
    const internal = projector as unknown as {
      reloadDescriptors(): Promise<void>
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }
    await internal.reloadDescriptors()
    const find = async <T>(url: string) => {
      const handle = await repo.find<T>(url as AutomergeUrl)
      await handle.whenReady()
      return handle
    }
    const settle = async () => {
      for (let round = 0; round < 8; round += 1) {
        await repo.flush()
        const { rows } = await database.pool.query<{ document_id: string; kind: string; entity_id: string | null }>(
          `SELECT queue.document_id, document.kind, document.entity_id
             FROM read_model_static_document_queue queue
             JOIN read_model_static_documents document
               ON document.landscape_id = queue.landscape_id AND document.version_id = queue.version_id
              AND document.document_id = queue.document_id
            WHERE queue.landscape_id = $1 AND queue.version_id = $2 AND queue.revision > queue.projected_revision
            ORDER BY CASE document.kind WHEN 'model-meta' THEN 0 WHEN 'object-overlay' THEN 1
                     WHEN 'connection-overlay' THEN 2 WHEN 'registry-shard' THEN 3 ELSE 4 END, queue.document_id`,
          [key.landscapeId, key.versionId],
        )
        if (!rows.length) return
        const metaRow = await database.pool.query<{ document_id: string }>(
          `SELECT document_id FROM read_model_static_documents
            WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`,
          [key.landscapeId, key.versionId],
        )
        if (!rows.some((row) => row.kind === 'model-meta') && metaRow.rows[0]) {
          rows.unshift({ document_id: metaRow.rows[0].document_id, kind: 'model-meta', entity_id: null })
        }
        for (const row of rows) {
          const handle = await find<unknown>(`automerge:${row.document_id}`)
          await internal.project({
            ...key, documentId: row.document_id, kind: row.kind, entityId: row.entity_id, orgId: ORG,
          }, handle)
        }
      }
      throw new Error('the static projector did not settle in 8 rounds')
    }
    const stop = async () => {
      await projector.stop()
      await repo.shutdown().catch(() => undefined)
    }
    return { repo, projector, find, settle, stop }
  }

  const snapshotTables = async (key: WorkspaceKey) => {
    const out: Record<string, string[]> = {}
    for (const table of STATIC_COLD_BUILD_TABLES) out[table] = await tableContent(database.pool, table, key)
    return out
  }

  const request = (mode: 'version' | 'draft' = 'version') => requestVersionCopy(database.pool, {
    landscapeId: LANDSCAPE, sourceVersionId: source.versionId, label: 'Copy', mode,
  })

  const job = (key: WorkspaceKey, onPhase?: (phase: VersionCopyPhase) => void | Promise<void>) =>
    runVersionCopy({ db: database.pool, storage, workspace: key, onPhase })

  it('no offline copy can predate the publication at generation 1, and none is called outdated after it', async () => {
    const requested = await request()
    const copy: WorkspaceKey = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    // A new version every time: no browser holds a copy under this key.
    expect((await request())!.versionId).not.toBe(copy.versionId)
    // `/api/model/cache/*` resolves its workspace here first, so nothing can be
    // downloaded before; the answer below it proves nothing either.
    await expect(staticReadModelQueryWorkspaceIfPresent(database.pool, copy)).rejects.toThrow(/preparing/)
    expect(await roReadModelChanges(database.pool, copy, { afterGeneration: 5, mark: '5:1700000000000000' }))
      .toMatchObject({ projectionGeneration: 0, sameHistory: null })

    expect((await job(copy)).outcome).toBe('published')
    // Downloaded now, the copy has no mark: generation 1 has no event.
    const first = await roObjectCachePage(database.pool, copy, { limit: 1 })
    expect(first).toMatchObject({ projectionGeneration: 1, mark: null })
    // Then its first change gives it one, which stays valid.
    for (const generation of [2, 3]) {
      const token = await beginReadModelProjection(database.pool, copy, ORG, 'object_shard')
      expect(token.generation).toBe(generation)
      await appendReadModelChange(database.pool, copy, token, { kind: 'objects', upsertIds: ['o'], deleteIds: [] })
      await completeReadModelProjection(database.pool, copy, token)
    }
    const { mark } = await roReadModelChanges(database.pool, copy, { afterGeneration: 1, limit: 1 })
    expect(mark).toMatch(/^2:/)
    // The job run again publishes nothing, so it does not go back to 1.
    expect((await job(copy)).outcome).not.toBe('published')
    expect(await roReadModelChanges(database.pool, copy, { afterGeneration: 2, mark }))
      .toMatchObject({ projectionGeneration: 3, sameHistory: true, resetRequired: false })
  }, 120_000)

  it('exit (1)-(4): preparing at once, published later, equal to the source AT THE REQUEST despite edits and a deleted DiagramDoc after it', async () => {
    const sourceAtRequest = await snapshotTables(source)
    const sourceSeal = (await database.pool.query<{ digest: unknown }>(
      `SELECT content_digest AS digest FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2`,
      [source.landscapeId, source.versionId])).rows[0]?.digest
    const requested = await request()
    expect(requested).not.toBeNull()
    expect(requested!.status).toBe('preparing')
    expect(requested!.pinnedDocuments).toBeGreaterThan(plan.diagramCount)
    const copy: WorkspaceKey = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    expect((await database.pool.query(`SELECT status FROM versions WHERE id = $1`, [copy.versionId])).rows[0]).toEqual({ status: 'preparing' })
    // Nothing serves a copy in preparation.
    expect(await versionCopyPending(database.pool, copy)).toBe('preparing')
    await expect(staticReadModelQueryWorkspaceIfPresent(database.pool, copy)).rejects.toThrow(/preparing/)

    // fsck does not check a copy being built, and says so.
    const fsckRepo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const preparing = await fsckWorkspace(database.pool, fsckRepo, copy, requested!.rootUrl, { resolveTimeoutMs: 500 })
      expect(preparing.status).toBe('incomplete')
    } finally {
      await fsckRepo.shutdown().catch(() => undefined)
    }

    // PAUL EDITS THE SOURCE after the request — every kind, projected.
    const live = await liveProjector(source)
    let editedDiagramId!: string
    let deletedDocId!: string
    try {
      const root = await live.find<Json>(seeded.rootUrl)
      const meta = await live.find<Json>(String(root.doc()!.modelMetaUrl))
      const objectHead = await live.find<{ objects: Record<string, Json> }>(readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!)
      const registryHead = await live.find<{ diagrams: Record<string, Json> }>(String(root.doc()!.registryWriteUrl))
      const renamed = plan.objectAt(3)
      objectHead.change((doc) => {
        doc.objects[renamed.id] = JSON.parse(JSON.stringify({ ...renamed, name: 'Renamed AFTER the request' }))
        doc.objects['after-request-1'] = { id: 'after-request-1', type: 'app', name: 'Created after the request' }
      })
      meta.change((doc) => { ;(doc.deletedObjectIds as string[]).push(plan.objectAt(11).id) })
      const newDoc = live.repo.create<Json>({
        name: 'After the request', type: 'context', description: '', objectIds: [], connectionIds: [], groupIds: [],
        layouts: {}, comments: [], flows: {}, checkpoints: [],
      })
      registryHead.change((doc) => {
        doc.diagrams['after-request-diagram'] = {
          id: 'after-request-diagram', name: 'After the request', type: 'context', docUrl: newDoc.url,
          objectIds: [], connectionIds: [], groupIds: [],
        }
      })
      editedDiagramId = plan.diagramAt(2).id
      const editedUrl = String((await database.pool.query<{ url: string }>(
        `SELECT data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
        [source.landscapeId, source.versionId, editedDiagramId])).rows[0]?.url)
      const editedDoc = await live.find<Json>(editedUrl)
      editedDoc.change((doc) => { doc.name = 'DiagramDoc renamed AFTER the request' })
      await live.settle()
      // Control: the edits reached the source.
      expect((await database.pool.query(`SELECT name FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
        [source.landscapeId, source.versionId, renamed.id])).rows[0]).toEqual({ name: 'Renamed AFTER the request' })
      // And a DiagramDoc of the source vanishes from storage entirely (its
      // source deleted, a GC): the trigger keeps its pinned chunks.
      deletedDocId = String(seeded.diagramDocumentUrls[5]).replace('automerge:', '')
      const { rowCount } = await database.pool.query(`DELETE FROM automerge_storage WHERE split_part(key, '/', 1) = $1`, [deletedDocId])
      expect(rowCount).toBeGreaterThan(0)
    } finally {
      await live.stop()
    }
    expect(Number((await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_version_copy_chunks WHERE landscape_id = $1 AND version_id = $2`,
      [copy.landscapeId, copy.versionId])).rows[0]?.n)).toBeGreaterThan(0)

    const report = await job(copy)
    expect(report.outcome).toBe('published')
    // the copy's static baseline is seeded from ITS base
    // documents after the publication's mark — the base values, not Paul's
    // overlay rename made after the request.
    expect(report.baselineSeed).toMatchObject({ outcome: 'seeded', entities: { object: plan.scale.objects } })
    expect((await database.pool.query(
      `SELECT data->>'name' AS name FROM read_model_static_baseline_entities
        WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
      [copy.landscapeId, copy.versionId, plan.objectAt(3).id])).rows[0]).toEqual({ name: plan.objectAt(3).name })
    expect(report.documents.lazy).toBe(plan.diagramCount)
    expect((await database.pool.query(`SELECT status FROM versions WHERE id = $1`, [copy.versionId])).rows[0]).toEqual({ status: 'active' })
    expect(await versionCopyPending(database.pool, copy)).toBeNull()

    // fsck: the published copy is a summary workspace in its own right, with
    // EXACTLY its source's findings. The performance fixture keeps its base
    // shards out of the ModelMeta (`toPerformanceControlMeta`); until the registry-head migration
    // both read `document-orphaned` once per base shard. fsck now holds an
    // allow-listed `*-base` row of a static workspace, so both are clean;
    // every lazy DiagramDoc is present.
    const fsckAfter = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const published = await fsckWorkspace(database.pool, fsckAfter, copy, requested!.rootUrl, { resolveTimeoutMs: 5_000 })
      const sourceFsck = await fsckWorkspace(database.pool, fsckAfter, source, seeded.rootUrl, { resolveTimeoutMs: 5_000 })
      const baseShards = new Set((await database.pool.query<{ document_id: string }>(
        `SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2
            AND kind IN ('object-base', 'connection-base', 'decision-record-base')`,
        [copy.landscapeId, copy.versionId])).rows.map((row) => row.document_id))
      const summary = JSON.stringify({ findings: published.findings.slice(0, 5), skipped: published.checksSkipped })
      expect(baseShards.size, 'anti-void: the copy allow-lists its base shards').toBeGreaterThan(0)
      expect(published.findings, summary).toEqual([])
      expect(sourceFsck.findings.filter((finding) => finding.check === 'document-orphaned')).toEqual([])
      expect(published.checksRun).toContain('document-present')
    } finally {
      await fsckAfter.shutdown().catch(() => undefined)
    }

    // The copy's rows are the source's AT THE REQUEST, table for table.
    const copyRows = await snapshotTables(copy)
    for (const table of STATIC_COLD_BUILD_TABLES) {
      expect(copyRows[table], table).toEqual(sourceAtRequest[table])
    }
    // Its seal equals the source's seal at the request (the id sets; the
    // generation is the copy's own).
    const copySeal = (await database.pool.query<{ digest: Record<string, { n: number; x: string }> }>(
      `SELECT content_digest AS digest FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2`,
      [copy.landscapeId, copy.versionId])).rows[0]?.digest
    const strip = (digest: unknown) => Object.fromEntries(Object.entries((digest ?? {}) as Record<string, { n: number; x: string }>)
      .map(([kind, value]) => [kind, { n: value.n, x: value.x }]))
    expect(Object.keys(strip(copySeal)).sort()).toEqual(['connection', 'diagram', 'group', 'object'])
    if (sourceSeal) expect(strip(copySeal)).toEqual(strip(sourceSeal))
    expect(report.digests.object!.n).toBe(TEST_PERFORMANCE_SEED_SCALE.objects)

    // No document of the copy names its source's: every URL in ro_diagrams
    // and in the copy's root, ModelMeta and registries is the copy's.
    const sourceIds = new Set((await database.pool.query<{ document_id: string }>(
      `SELECT document_id FROM automerge_document_workspace WHERE version_id = $1`, [source.versionId])).rows.map((row) => row.document_id))
    const copyDocUrls = (await database.pool.query<{ url: string }>(
      `SELECT data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2`,
      [copy.landscapeId, copy.versionId])).rows.map((row) => row.url.replace('automerge:', ''))
    expect(copyDocUrls.filter((id) => sourceIds.has(id))).toEqual([])
    const copyAllow = (await database.pool.query<{ document_id: string }>(
      `SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2`,
      [copy.landscapeId, copy.versionId])).rows.map((row) => row.document_id)
    expect(copyAllow.filter((id) => sourceIds.has(id))).toEqual([])
    const claimedByCopy = new Set((await database.pool.query<{ document_id: string }>(
      `SELECT document_id FROM automerge_document_workspace WHERE version_id = $1`, [copy.versionId])).rows.map((row) => row.document_id))
    expect(copyAllow.filter((id) => !claimedByCopy.has(id))).toEqual([])

    // The static cold build of the copy reads `equal`,
    // its lazy DiagramDocs read as their pinned chunks — the DELETED one too.
    const witness = await runStaticColdBuild({ db: database.pool, storage, workspace: copy })
    expect(witness.outcome, JSON.stringify({ reason: witness.reason, diffs: witness.diffs, defects: witness.defects.slice(0, 3) })).toBe('equal')
    expect(witness.documents.diagramDocsUnreadable).toBe(0)
    // Control: the SOURCE's own witness does see the DiagramDoc it lost —
    // the copy did not read through to the source's storage.
    expect((await runStaticColdBuild({ db: database.pool, storage, workspace: source, seal: false, record: false }))
      .documents.diagramDocsUnreadable).toBe(1)

    // FORK ON FIRST OPEN: the edited DiagramDoc opens in the copy as it was
    // at the request, with its history (its heads are the source's at T0).
    const editedCopyUrl = String((await database.pool.query<{ url: string }>(
      `SELECT data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
      [copy.landscapeId, copy.versionId, editedDiagramId])).rows[0]?.url)
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      expect(await ensureVersionCopyDiagram(repo, database.pool, copy, editedCopyUrl)).toBe(true)
      expect(await ensureVersionCopyDiagram(repo, database.pool, copy, editedCopyUrl)).toBe(false)
      const forked = await repo.find<Json>(editedCopyUrl as AutomergeUrl)
      await forked.whenReady()
      expect(forked.doc()!.name).toBe(plan.diagramAt(2).name)
      expect(A.getHistory(forked.doc()!).length).toBeGreaterThan(0)
      // This copy lost one change of it. The canvas is told, and the
      // incident names the copy and its own document.
      const copyDocId = forked.documentId
      const edit = async (note: string) => {
        forked.change((d) => { d.lossProbe = note })
        await repo.flush([copyDocId])
        return Buffer.from(A.getLastLocalChange(forked.doc() as A.Doc<unknown>)!)
      }
      const lost = await edit('one')
      await edit('two')
      const cut = await database.pool.query(
        'UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE data = $1', [lost])
      expect(cut.rowCount).toBe(1)
      const other = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [], saveDebounceRate: 0 })
      try {
        const short = await other.find<Json>(editedCopyUrl as AutomergeUrl)
        const told = () => diagramStoredState(database.pool, copy, editedDiagramId, copyDocId, other, 0)
        expect(await told()).toEqual({ incomplete: true })
        expect((await database.pool.query('SELECT version_id, document_id, role, state FROM read_model_incomplete_documents')).rows)
          .toEqual([{ version_id: copy.versionId, document_id: copyDocId, role: 'diagram', state: 'observed' }])
        short.update((doc) => A.applyChanges(doc as A.Doc<Json>, [lost])[0])
        await other.flush([copyDocId])
        expect(await told()).toEqual({ incomplete: false })
      } finally {
        await other.shutdown()
      }
      // Its storage is its own now; its pins are released.
      expect(Number((await database.pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM automerge_storage WHERE split_part(key, '/', 1) = $1`,
        [editedCopyUrl.replace('automerge:', '')])).rows[0]?.n)).toBeGreaterThan(0)
      const deletedCopyId = (await database.pool.query<{ copy_document_id: string }>(
        `SELECT copy_document_id FROM read_model_version_copy_documents WHERE version_id = $1 AND source_document_id = $2`,
        [copy.versionId, deletedDocId])).rows[0]!.copy_document_id
      // The DiagramDoc whose source vanished opens from the kept chunks.
      expect(await ensureVersionCopyDiagram(repo, database.pool, copy, `automerge:${deletedCopyId}`)).toBe(true)
      const revived = await repo.find<Json>(`automerge:${deletedCopyId}` as AutomergeUrl)
      await revived.whenReady()
      expect(revived.doc()!.name).toBe(plan.diagramAt(5).name)
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
    // The forks' saves are projected by the copy's own static projector
    // (owed revisions, as for any DiagramDoc save), after which the cold build
    // still reads `equal` across the forks.
    const copyProjector = await liveProjector(copy)
    try {
      await copyProjector.settle()
    } finally {
      await copyProjector.stop()
    }
    const afterForks = await runStaticColdBuild({ db: database.pool, storage, workspace: copy })
    expect(afterForks.outcome, String(afterForks.reason) + JSON.stringify(afterForks.diffs)).toBe('equal')
  }, 240_000)

  it('a run interrupted after each phase resumes and publishes ONCE (kill -9 shape: nothing but the ledger survives)', async () => {
    const requested = await request('draft')
    const copy: WorkspaceKey = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    const phases: VersionCopyPhase[] = ['planned', 'base-copied', 'cloned', 'rows-built']
    for (const stopAt of phases) {
      await expect(job(copy, (phase) => { if (phase === stopAt) throw new Error(`killed at ${phase}`) }))
        .rejects.toThrow(`killed at ${stopAt}`)
      expect(await versionCopyPending(database.pool, copy)).toBe('preparing')
    }
    const report = await job(copy)
    expect(report.outcome).toBe('published')
    expect(report.attempt).toBe(phases.length + 1)
    expect((await database.pool.query(`SELECT kind, status FROM versions WHERE id = $1`, [copy.versionId])).rows[0])
      .toEqual({ kind: 'draft', status: 'active' })
    // One document per id: the retries re-used the minted ids.
    const { rows } = await database.pool.query<{ n: string; distinct_ids: string }>(
      `SELECT count(*)::text AS n, count(DISTINCT copy_document_id)::text AS distinct_ids
         FROM read_model_version_copy_documents WHERE version_id = $1 AND copy_document_id IS NOT NULL`, [copy.versionId])
    expect(rows[0]!.n).toBe(rows[0]!.distinct_ids)
    expect((await runStaticColdBuild({ db: database.pool, storage, workspace: copy })).outcome).toBe('equal')
    // A run after publication does nothing.
    expect((await job(copy)).outcome).toBe('not-applicable')
  }, 240_000)

  it('a superseded attempt cannot write: its next transaction is refused', async () => {
    const requested = await request()
    const copy: WorkspaceKey = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    await expect(job(copy, async (phase) => {
      if (phase === 'planned') {
        // Another cell takes the row and starts attempt 2.
        await database.pool.query(`UPDATE read_model_version_copies SET attempt = attempt + 1 WHERE version_id = $1`, [copy.versionId])
      }
    })).rejects.toThrow(/superseded/)
    expect(Number((await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_version_copy_documents WHERE version_id = $1 AND state = 'written'`,
      [copy.versionId])).rows[0]?.n)).toBe(0)
  }, 120_000)

  it('a source that is not a summary workspace of its own is not copied here (null: the caller keeps its path)', async () => {
    await database.pool.query(`INSERT INTO versions (id, landscape_id, root_url) VALUES ('ordinary', $1, 'automerge:x')`, [LANDSCAPE])
    expect(await requestVersionCopy(database.pool, {
      landscapeId: LANDSCAPE, sourceVersionId: 'ordinary', label: 'x', mode: 'version',
    })).toBeNull()
    expect(Number((await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM versions WHERE parent_version_id = 'ordinary'`)).rows[0]?.n)).toBe(0)
  })

  it('deleting a copy (its version row) leaves no ledger row, pin or kept chunk', async () => {
    const requested = await request()
    const copy: WorkspaceKey = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    await database.pool.query(`DELETE FROM read_model_version_copies WHERE landscape_id = $1 AND version_id = $2`,
      [copy.landscapeId, copy.versionId])
    for (const table of ['read_model_version_copy_documents', 'read_model_version_copy_pins', 'read_model_version_copy_chunks']) {
      expect(Number((await database.pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${table} WHERE version_id = $1`, [copy.versionId])).rows[0]?.n), table).toBe(0)
    }
    // And the job, for a copy that no longer exists, does nothing.
    expect((await job(copy)).outcome).toBe('not-applicable')
  }, 120_000)
  // ── Review round 1 ─────────

  const lost = async (copy: WorkspaceKey) => Number((await database.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM read_model_version_copy_pins pin
      WHERE pin.landscape_id = $1 AND pin.version_id = $2
        AND NOT EXISTS (SELECT 1 FROM automerge_storage s WHERE s.key = pin.key)
        AND NOT EXISTS (SELECT 1 FROM read_model_version_copy_chunks k
                         WHERE k.landscape_id = pin.landscape_id AND k.version_id = pin.version_id AND k.key = pin.key)`,
    [copy.landscapeId, copy.versionId])).rows[0]?.n)
  const metaDocumentId = async () => {
    const meta = (await database.pool.query<{ document_id: string }>(
      `SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`,
      [source.landscapeId, source.versionId])).rows[0]!.document_id
    return meta
  }

  it('THE CUT RACE: a compaction whose delete RAN before the cut and COMMITS during it serializes the cut, which is re-taken whole (lenses round 1 and 2, B)', async () => {
    const metaId = await metaDocumentId()
    const before = (await database.pool.query<{ key: string; data: Buffer }>(
      `SELECT key, data FROM automerge_storage WHERE split_part(key, '/', 1) = $1 AND split_part(key, '/', 2) IN ('snapshot', 'incremental')`,
      [metaId])).rows
    // A compaction on another connection: the same bytes under a new key, the
    // old keys deleted — EXECUTED, not committed, when the request starts.
    const compaction = await database.pool.connect()
    let committedAt = 0
    try {
      await compaction.query('BEGIN')
      for (const [index, row] of before.entries()) {
        await compaction.query(`INSERT INTO automerge_storage (key, data) VALUES ($1, $2)`, [`${metaId}/snapshot/compacted-${index}`, row.data])
      }
      await compaction.query(`DELETE FROM automerge_storage WHERE key = ANY($1::text[])`, [before.map((row) => row.key)])
      const commit = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 500))
        await compaction.query('COMMIT')
        committedAt = Date.now()
      })()
      const requested = await request()
      await commit
      expect(requested).not.toBeNull()
      // The request could not finish before the compaction committed: the cut
      // waited on the chunk it locks, then re-took a snapshot that has the
      // compacted chunk.
      expect(committedAt).toBeGreaterThan(0)
      const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
      expect(await lost(copy)).toBe(0)
      const pinnedMeta = (await database.pool.query<{ key: string }>(
        `SELECT key FROM read_model_version_copy_pins WHERE version_id = $1 AND source_document_id = $2`, [copy.versionId, metaId])).rows
      expect(pinnedMeta.map((row) => row.key).every((key) => key.includes('/snapshot/compacted-'))).toBe(true)
      expect((await job(copy)).outcome).toBe('published')
      expect((await runStaticColdBuild({ db: database.pool, storage, workspace: copy })).outcome).toBe('equal')
    } finally {
      compaction.release()
    }
  }, 240_000)

  it('a delete that comes AFTER the cut locked its chunks waits for the cut, and the chunk is kept (control of the lock)', async () => {
    const diagramId = String(seeded.diagramDocumentUrls[2]).replace('automerge:', '')
    let deletion: Promise<unknown> | null = null
    let deletedWhileCutOpen: boolean | null = null
    const requested = await requestVersionCopy(database.pool, {
      landscapeId: LANDSCAPE, sourceVersionId: source.versionId, label: 'Locked', mode: 'version',
      onCut: async (cut) => {
        if (cut !== 1) return
        let done = false
        deletion = database.pool.query(`DELETE FROM automerge_storage WHERE split_part(key, '/', 1) = $1`, [diagramId])
          .then(() => { done = true })
        await new Promise((resolve) => setTimeout(resolve, 300))
        deletedWhileCutOpen = done
      },
    })
    await deletion
    expect(deletedWhileCutOpen, 'the delete must wait for the cut').toBe(false)
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    expect(requested!.cuts).toBe(1)
    expect(await lost(copy)).toBe(0)
    expect(Number((await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_version_copy_chunks WHERE version_id = $1 AND split_part(key, '/', 1) = $2`,
      [copy.versionId, diagramId])).rows[0]?.n)).toBeGreaterThan(0)
  }, 120_000)

  it('marking a PUBLISHED copy failed (a late hand-back) changes nothing: its lazy pins stay (round 2, I1)', async () => {
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    expect((await job(copy)).outcome).toBe('published')
    const pins = async () => Number((await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_version_copy_pins WHERE version_id = $1`, [copy.versionId])).rows[0]?.n)
    const before = await pins()
    expect(before).toBeGreaterThan(0)
    expect(await markVersionCopyFailed(database.pool, copy, 'late')).toBe(false)
    expect(await pins()).toBe(before)
    expect(await versionCopyPending(database.pool, copy)).toBeNull()
  }, 240_000)

  it('a run of a copy whose request is still CUTTING is deferred, and the queue does not list it until the cut is old (round 2, M6/M7)', async () => {
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    await database.pool.query(`UPDATE read_model_version_copies SET phase = 'cutting' WHERE version_id = $1`, [copy.versionId])
    expect((await job(copy)).outcome).toBe('deferred')
    const { versionCopyDueWorkSeam } = await import('../maintenance/versionCopyQueue.js')
    const seam = versionCopyDueWorkSeam(database.pool, 'cell', async () => true)
    expect((await seam.owedCopies()).some((workspace) => workspace.versionId === copy.versionId)).toBe(false)
    await database.pool.query(`UPDATE read_model_version_copies SET requested_at = now() - interval '11 minutes' WHERE version_id = $1`, [copy.versionId])
    expect((await seam.owedCopies()).some((workspace) => workspace.versionId === copy.versionId)).toBe(true)
    expect((await job(copy)).outcome).toBe('published')
  }, 240_000)

  for (const kind of ['object-base', 'model-meta', 'diagram'] as const) {
    it(`a lost pinned chunk is a DEFECT, never a partial document — ${kind} (durability I1, mutants M10/M14)`, async () => {
      const requested = await request()
      const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
      const { rows } = await database.pool.query<{ key: string }>(
        `SELECT pin.key FROM read_model_version_copy_pins pin
           JOIN read_model_version_copy_documents document
             ON document.landscape_id = pin.landscape_id AND document.version_id = pin.version_id
            AND document.source_document_id = pin.source_document_id
          WHERE pin.landscape_id = $1 AND pin.version_id = $2 AND document.kind = $3 LIMIT 1`,
        [copy.landscapeId, copy.versionId, kind])
      expect(rows[0]).toBeTruthy()
      // Lost: gone from storage AND not kept (the trigger bypassed).
      await database.pool.query(`ALTER TABLE automerge_storage DISABLE TRIGGER trg_read_model_version_copy_keep_pinned_chunk`)
      try {
        await database.pool.query(`DELETE FROM automerge_storage WHERE key = $1`, [rows[0]!.key])
      } finally {
        await database.pool.query(`ALTER TABLE automerge_storage ENABLE TRIGGER trg_read_model_version_copy_keep_pinned_chunk`)
      }
      const failure = await job(copy).then(() => null, (error: unknown) => error)
      expect(String(failure)).toMatch(/lost|pinned chunk/)
      expect((failure as Error).name).toMatch(/VersionCopyDefectError|VersionCopyLostChunkError/)
      expect((await database.pool.query(`SELECT status FROM versions WHERE id = $1`, [copy.versionId])).rows[0])
        .toEqual({ status: 'preparing' })
    }, 240_000)
  }

  it('a copy of a COPY carries its source\'s unopened DiagramDocs — even one whose original source chunks are gone (correctness B1)', async () => {
    const first = await request()
    const copy1 = { landscapeId: LANDSCAPE, versionId: first!.versionId }
    expect((await job(copy1)).outcome).toBe('published')
    // The ORIGINAL source loses one DiagramDoc entirely: copy 1 keeps its bytes.
    const gone = String(seeded.diagramDocumentUrls[3]).replace('automerge:', '')
    await database.pool.query(`DELETE FROM automerge_storage WHERE split_part(key, '/', 1) = $1`, [gone])
    const second = await requestVersionCopy(database.pool, {
      landscapeId: LANDSCAPE, sourceVersionId: copy1.versionId, label: 'Copy of the copy', mode: 'version',
    })
    expect(second).not.toBeNull()
    const copy2 = { landscapeId: LANDSCAPE, versionId: second!.versionId }
    expect(await lost(copy2)).toBe(0)
    const report = await job(copy2)
    expect(report.outcome).toBe('published')
    expect(report.documents.lazy).toBe(plan.diagramCount)
    const witness = await runStaticColdBuild({ db: database.pool, storage, workspace: copy2 })
    expect(witness.outcome).toBe('equal')
    expect(witness.documents.diagramDocsUnreadable).toBe(0)
    // Copy 2's rows are copy 1's (docUrls aside).
    for (const table of STATIC_COLD_BUILD_TABLES) {
      expect(await tableContent(database.pool, table, copy2), table).toEqual(await tableContent(database.pool, table, copy1))
    }
    // The DiagramDoc whose original is gone opens in copy 2, with its content.
    const copy1Id = (await database.pool.query<{ copy_document_id: string }>(
      `SELECT copy_document_id FROM read_model_version_copy_documents WHERE version_id = $1 AND source_document_id = $2`,
      [copy1.versionId, gone])).rows[0]!.copy_document_id
    const copy2Id = (await database.pool.query<{ copy_document_id: string }>(
      `SELECT copy_document_id FROM read_model_version_copy_documents WHERE version_id = $1 AND source_document_id = $2`,
      [copy2.versionId, copy1Id])).rows[0]!.copy_document_id
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      expect(await ensureVersionCopyDiagram(repo, database.pool, copy2, `automerge:${copy2Id}`)).toBe(true)
      const handle = await repo.find<Json>(`automerge:${copy2Id}` as AutomergeUrl)
      await handle.whenReady()
      expect(handle.doc()!.name).toBe(plan.diagramAt(3).name)
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }, 600_000)

  it('a registry entry whose DiagramDoc the source had NOT stored at the request is a lazy document with no pin, forked from its registry row (correctness I2)', async () => {
    // The source's registry head names a DiagramDoc id nothing ever stored or claimed.
    const aheadUrl = generateAutomergeUrl()
    const writer = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const root = await writer.find<Json>(seeded.rootUrl as AutomergeUrl)
      await root.whenReady()
      const head = await writer.find<{ diagrams: Record<string, Json> }>(String(root.doc()!.registryWriteUrl) as AutomergeUrl)
      await head.whenReady()
      head.change((doc) => {
        doc.diagrams['ahead-of-its-document'] = {
          id: 'ahead-of-its-document', name: 'Ahead of its document', type: 'context',
          docUrl: aheadUrl, objectIds: [], connectionIds: [], groupIds: [],
        }
      })
      await writer.flush()
    } finally {
      await writer.shutdown().catch(() => undefined)
    }
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    const report = await job(copy)
    expect(report.outcome).toBe('published')
    expect(report.documents.latePinned).toBe(1)
    const url = String((await database.pool.query<{ url: string }>(
      `SELECT data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = 'ahead-of-its-document'`,
      [copy.landscapeId, copy.versionId])).rows[0]?.url)
    expect(url).not.toBe(aheadUrl)
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      expect(await ensureVersionCopyDiagram(repo, database.pool, copy, url)).toBe(true)
      const handle = await repo.find<Json>(url as AutomergeUrl)
      await handle.whenReady()
      expect(handle.doc()!.name).toBe('Ahead of its document')
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }, 240_000)

  it('a shard the ModelMeta names that the source CLAIMS but has not allow-listed yet is copied as what the ModelMeta makes it (correctness I1)', async () => {
    // A new object overlay segment, stored and claimed, named by the
    // ModelMeta, not yet in the allow-list (the projector one pass behind).
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    let newSegmentId!: string
    try {
      const created = repo.create<Json>({ objects: { 'claimed-only-object': { id: 'claimed-only-object', type: 'app', name: 'From a claimed segment' } }, writeHeadVersion: 1, writeBatchIds: [] })
      await created.whenReady()
      await repo.flush([created.documentId])
      newSegmentId = String(created.documentId)
      await database.pool.query(`INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)`,
        [newSegmentId, source.landscapeId, source.versionId])
      const root = await repo.find<Json>(seeded.rootUrl as AutomergeUrl)
      await root.whenReady()
      const meta = await repo.find<Json>(String(root.doc()!.modelMetaUrl) as AutomergeUrl)
      await meta.whenReady()
      meta.change((doc) => { ;(doc.editsObjectShardUrls as string[]).unshift(created.url) })
      await repo.flush()
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    const report = await job(copy)
    expect(report.outcome).toBe('published')
    expect((await database.pool.query(`SELECT name FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'claimed-only-object'`,
      [copy.landscapeId, copy.versionId])).rows[0]).toEqual({ name: 'From a claimed segment' })
    expect((await database.pool.query(`SELECT kind FROM read_model_version_copy_documents WHERE version_id = $1 AND source_document_id = $2`,
      [copy.versionId, newSegmentId])).rows[0]).toEqual({ kind: 'object-overlay' })
  }, 240_000)

  it('a URL outside the copy in a cloned document fails the copy as a DEFECT (mutant M13)', async () => {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const root = await repo.find<Json>(seeded.rootUrl as AutomergeUrl)
      await root.whenReady()
      const meta = await repo.find<Json>(String(root.doc()!.modelMetaUrl) as AutomergeUrl)
      await meta.whenReady()
      meta.change((doc) => { doc.someForeignPointer = 'automerge:4NQvJ8oUfNnmyb9vBUyRrGBqJbYF' })
      await repo.flush()
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
    const requested = await request()
    await expect(job({ landscapeId: LANDSCAPE, versionId: requested!.versionId })).rejects.toThrow(/outside the copy/)
  }, 240_000)

  it('the copy carries no epoch hint and no inbox of its source (mutants M2, M3)', async () => {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const root = await repo.find<Json>(seeded.rootUrl as AutomergeUrl)
      await root.whenReady()
      const meta = await repo.find<Json>(String(root.doc()!.modelMetaUrl) as AutomergeUrl)
      await meta.whenReady()
      // An inbox of the source (a client's, allow-listed): carried, it would
      // name a document outside the copy.
      const inbox = repo.create<Json>({ diagrams: {} })
      await inbox.whenReady()
      await repo.flush([inbox.documentId])
      await database.pool.query(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind)
        VALUES ($1, $2, $3, 'registry-inbox')`, [source.landscapeId, source.versionId, String(inbox.documentId)])
      meta.change((doc) => { doc.modelEpoch = 7; doc.registryInboxUrls = [inbox.url] })
      await repo.flush()
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    expect((await job(copy)).outcome).toBe('published')
    const reader = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const root = await reader.find<Json>(requested!.rootUrl as AutomergeUrl)
      await root.whenReady()
      const meta = await reader.find<Json>(String(root.doc()!.modelMetaUrl) as AutomergeUrl)
      await meta.whenReady()
      expect(meta.doc()!.modelEpoch).toBeUndefined()
      expect(meta.doc()!.registryInboxUrls).toEqual([])
      expect(meta.doc()!.staticBaseline).toBe(true)
    } finally {
      await reader.shutdown().catch(() => undefined)
    }
  }, 240_000)

  // the summary-workspace work (architect lens): a superseded ModelMeta-epoch document is a
  // late-write source of the SOURCE workspace only. The copy has no epoch
  // rows and no forwarder; a clone would be dead storage.
  it('a superseded epoch document of the source (model-epoch-source) is not cloned into the copy', async () => {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    let sourceDocumentId: string
    try {
      const old = repo.create<Json>({ objects: { e: { id: 'e', name: 'E' } } })
      await old.whenReady()
      await repo.flush([old.documentId])
      sourceDocumentId = String(old.documentId)
      await database.pool.query(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind)
        VALUES ($1, $2, $3, 'model-epoch-source')`, [source.landscapeId, source.versionId, sourceDocumentId])
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    expect((await job(copy)).outcome).toBe('published')
    const { rows: planned } = await database.pool.query<{ copy_document_id: string | null }>(
      `SELECT copy_document_id FROM read_model_version_copy_documents
        WHERE landscape_id = $1 AND version_id = $2 AND source_document_id = $3`,
      [copy.landscapeId, copy.versionId, sourceDocumentId])
    expect(planned.length, 'anti-void: the ledger saw the source document').toBe(1)
    expect(planned[0]!.copy_document_id, 'not cloned').toBeNull()
    const { rows: listed } = await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-epoch-source'`,
      [copy.landscapeId, copy.versionId])
    expect(listed[0]!.n).toBe('0')
  }, 240_000)

  // a base the static baseline
  // compaction replaced is cut as `claimed` — copied only where the cut's
  // ModelMeta still names it.
  async function supersededBase(name: string, namedByMeta: boolean): Promise<string> {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const old = repo.create<Json>({ objects: { [name]: { id: name, type: 'app', name: `From ${name}` } } })
      await old.whenReady()
      await repo.flush([old.documentId])
      await database.pool.query(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind)
        VALUES ($1, $2, $3, 'superseded-object-base')`, [source.landscapeId, source.versionId, String(old.documentId)])
      if (namedByMeta) {
        const root = await repo.find<Json>(seeded.rootUrl as AutomergeUrl)
        await root.whenReady()
        const meta = await repo.find<Json>(String(root.doc()!.modelMetaUrl) as AutomergeUrl)
        await meta.whenReady()
        meta.change((doc) => {
          if (!Array.isArray(doc.objectShardUrls)) doc.objectShardUrls = []
          ;(doc.objectShardUrls as string[]).push(old.url)
        })
        await repo.flush()
      }
      return String(old.documentId)
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }

  it('a superseded base the ModelMeta no longer names is not cloned into the copy (N7)', async () => {
    const sourceDocumentId = await supersededBase('superseded-unnamed', false)
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    expect((await job(copy)).outcome).toBe('published')
    const { rows: planned } = await database.pool.query<{ kind: string; copy_document_id: string | null }>(
      `SELECT kind, copy_document_id FROM read_model_version_copy_documents
        WHERE landscape_id = $1 AND version_id = $2 AND source_document_id = $3`,
      [copy.landscapeId, copy.versionId, sourceDocumentId])
    expect(planned, 'cut as claimed, not cloned').toEqual([{ kind: 'claimed', copy_document_id: null }])
    expect((await database.pool.query(`SELECT 1 FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'superseded-unnamed'`,
      [copy.landscapeId, copy.versionId])).rows).toEqual([])
  }, 240_000)

  it('a superseded base the cut\'s ModelMeta still NAMES is copied as a base, and its entity served (N7, the fold window)', async () => {
    const sourceDocumentId = await supersededBase('superseded-named', true)
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    expect((await job(copy)).outcome).toBe('published')
    expect((await database.pool.query(`SELECT kind FROM read_model_version_copy_documents WHERE version_id = $1 AND source_document_id = $2`,
      [copy.versionId, sourceDocumentId])).rows).toEqual([{ kind: 'object-base' }])
    expect((await database.pool.query(`SELECT name FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'superseded-named'`,
      [copy.landscapeId, copy.versionId])).rows).toEqual([{ name: 'From superseded-named' }])
  }, 240_000)

  it('nothing serves or witnesses a copy in preparation: static projector, cold-build queue, cold build (mutants M8, M9)', async () => {
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    const live = await liveProjector(source)
    await live.stop()
    expect((await database.pool.query(`SELECT 1 FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2`,
      [copy.landscapeId, copy.versionId])).rows).toEqual([])
    const { staticColdBuildDueWorkSeam } = await import('../maintenance/staticColdBuildQueue.js')
    const listed = await staticColdBuildDueWorkSeam(database.pool, 'cell').summaryWorkspaces()
    expect(listed.some((workspace) => workspace.versionId === copy.versionId)).toBe(false)
    expect(listed.some((workspace) => workspace.versionId === source.versionId)).toBe(true)
    expect((await runStaticColdBuild({ db: database.pool, storage, workspace: copy })).outcome).toBe('not-applicable')
  }, 120_000)

  it('the rows phase of a run never starts while another session holds the copy\'s rows lock (locks I2)', async () => {
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    const holder = await database.pool.connect()
    try {
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`version-copy-rows:${copy.landscapeId}:${copy.versionId}`])
      await expect(job(copy)).rejects.toThrow(/rows lock/)
      // Nothing of the rows phase ran: no ro_* row for the copy.
      expect((await database.pool.query(`SELECT 1 FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 LIMIT 1`,
        [copy.landscapeId, copy.versionId])).rows).toEqual([])
    } finally {
      await holder.query('SELECT pg_advisory_unlock_all()')
      holder.release()
    }
    expect((await job(copy)).outcome).toBe('published')
  }, 240_000)

  it('the fork on first open is DURABLE before its pins go, under the production save debounce (mutant M5)', async () => {
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    expect((await job(copy)).outcome).toBe('published')
    const url = String((await database.pool.query<{ url: string }>(
      `SELECT data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 ORDER BY id LIMIT 1`,
      [copy.landscapeId, copy.versionId])).rows[0]?.url)
    const repo = new Repo({ storage, network: [], saveDebounceRate: 60_000 })
    try {
      expect(await ensureVersionCopyDiagram(repo, database.pool, copy, url)).toBe(true)
      // Before any debounce could fire: the bytes are in storage, the pins gone.
      expect(Number((await database.pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM automerge_storage WHERE split_part(key, '/', 1) = $1`,
        [url.replace('automerge:', '')])).rows[0]?.n)).toBeGreaterThan(0)
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }, 240_000)

  it('a completed due-work row of a copy still preparing is REOPENED by the tick; a ledger whose version is gone is swept (locks I1, durability I2)', async () => {
    const { versionCopyDueWorkSeam } = await import('../maintenance/versionCopyQueue.js')
    const requested = await request()
    const copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    await database.pool.query(`UPDATE maintenance_due_work SET completed_at = now() WHERE job_name = 'version_copy' AND version_id = $1`, [copy.versionId])
    const { resetVersionCopyOrphanSweepForTest } = await import('../maintenance/versionCopyQueue.js')
    resetVersionCopyOrphanSweepForTest()
    const seam = versionCopyDueWorkSeam(database.pool, 'cell', async () => true)
    const owed = await seam.owedCopies()
    expect(owed.some((workspace) => workspace.versionId === copy.versionId)).toBe(true)
    expect(await seam.enqueue(copy)).toBe(true)
    expect((await database.pool.query(`SELECT completed_at FROM maintenance_due_work WHERE job_name = 'version_copy' AND version_id = $1`,
      [copy.versionId])).rows[0]).toEqual({ completed_at: null })
    // Its version vanishes another way than deleteVersion (a landscape deleted).
    await database.pool.query(`INSERT INTO read_model_version_copy_chunks (landscape_id, version_id, key, data) VALUES ($1, $2, 'x/snapshot/y', '\\x00')`,
      [copy.landscapeId, copy.versionId])
    await database.pool.query(`DELETE FROM versions WHERE id = $1`, [copy.versionId])
    resetVersionCopyOrphanSweepForTest()
    await seam.owedCopies()
    for (const table of ['read_model_version_copies', 'read_model_version_copy_pins', 'read_model_version_copy_chunks']) {
      expect(Number((await database.pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE version_id = $1`,
        [copy.versionId])).rows[0]?.n), table).toBe(0)
    }
  }, 120_000)
})
