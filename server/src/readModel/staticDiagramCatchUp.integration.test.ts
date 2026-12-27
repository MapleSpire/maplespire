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
 * the static diagram catch-up — a PROMOTED workspace's DiagramDocs projected into
 * `ro_diagrams.data`, against a real PostgreSQL and real Automerge storage.
 *
 * The workspace is built the way production builds one: the org-demo seed
 * (`createSeedWorkspaceRoot`: three DiagramDocs with grid layouts the
 * registry does not carry), projected by the REAL ordinary projector
 * (`startReadModelProjector` — `syncDiagrams` writes the registry stub),
 * promoted by the REAL promotion (`promoteSummaryWorkspace`, apply), then
 * served by the REAL static projector. The defect, reproduced on a stack in
 * an internal measurement record: the rows keep the stub, so the
 * first-paint view has no layouts and the static cold build reads `differs`.
 *
 *  - exit (2)+(3): after the catch-up — through the queue, the coordinator and
 *    the projector's tail — every row carries its DiagramDoc, the views
 *    serve the layouts, and the cold build reads `equal`;
 *  - a document saved between the catch-up's read and its write is left to
 *    its own pass, and the row ends with the NEWER content;
 *  - the catch-up never captures a sparse draft's base;
 *  - not applicable, yielded and resumable runs move nothing they should not.
 *
 * Skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { coverWorkspace } from '../rbac/claimCoverage.js'
import { generateSeedModel } from '../orgSeed/generator.js'
import { createSeedWorkspaceRoot } from '../orgSeed/workspace.js'
import { ensureMaintenanceSchema } from '../maintenance/schema.js'
import { MaintenanceCoordinator } from '../maintenance/coordinator.js'
import { promoteSummaryWorkspace } from '../maintenance/promoteSummaryWorkspace.js'
import {
  createStaticDiagramCatchUpQueue,
  STATIC_DIAGRAM_CATCHUP_JOB,
  staticDiagramCatchUpDueWorkSeam,
} from '../maintenance/staticDiagramCatchUpQueue.js'
import { ensureReadModelSchema } from './schema.js'
import { startReadModelProjector } from './projectorService.js'
import { StaticDeltaProjector, type StaticDiagramCatchUpBatch } from './staticDeltaProjector.js'
import { runStaticColdBuild, type StaticColdBuildReport } from './staticColdBuild.js'
import {
  runStaticDiagramCatchUp,
  StaticDiagramCatchUpIncompleteError,
  type StaticDiagramCatchUpOptions,
} from './staticDiagramCatchUp.js'
import { toDiagramEditorMeta, toFirstPaintDiagramMeta } from './diagramMetaViews.js'
import { roDiagramMeta } from './queries.js'
import { roDiagramListPage } from './diagramList.js'
import { verifyWorkspaceIntegrity } from './projectionIntegrity.js'
import type { WorkspaceKey } from './projector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-catchup'

type Json = Record<string, unknown>

/** A direct line's routes, as each DiagramDoc holds them and as its row does. */
const ROUTE_FIELDS = { 'route:line': { fromAnchor: 2 }, 'route3d:line': { fromAnchor3d: 3 } }
const ROUTES = { line: { fromAnchor: 2, fromAnchor3d: 3 } }

describe.skipIf(!CONNECTION)('a promoted workspace\'s DiagramDocs projected into ro_diagrams.data (Postgres)', () => {
  let database: IsolatedSchemaDb
  let storage: PostgresStorageAdapter
  let repo: Repo
  let run = 0

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'staticDiagramCatchUp:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_diagram_catchup')
    await ensureReadModelSchema(database.pool)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT DEFAULT 'version', status TEXT DEFAULT 'active',
      base_manifest JSONB, PRIMARY KEY (landscape_id, id))`)
    await database.pool.query(`CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS workspace_claim_coverage (
      landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      covered BOOLEAN NOT NULL, protocol INTEGER NOT NULL,
      invalidations BIGINT NOT NULL DEFAULT 0,
      covered_at TIMESTAMPTZ, invalidated_at TIMESTAMPTZ, invalidated_reason TEXT,
      PRIMARY KEY (landscape_id, version_id))`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS scopes (
      kind TEXT NOT NULL, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    await ensureMaintenanceSchema(database.pool)
    storage = new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true })
    repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
  }, 120_000)

  afterAll(async () => {
    await repo?.shutdown().catch(() => undefined)
    await database?.teardown()
  })

  const find = async <T>(url: string): Promise<DocHandle<T>> => {
    const handle = await repo.find<T>(url as AutomergeUrl)
    await handle.whenReady()
    return handle
  }

  /** A FRESH ordinary org-demo workspace, projected by the ordinary projector,
   * promoted, its static projector loaded and settled. */
  async function promotedWorkspace(): Promise<{
    key: WorkspaceKey
    projector: StaticDeltaProjector
    settle: () => Promise<void>
    docUrls: Map<string, string>
  }> {
    run += 1
    const key = { landscapeId: `ls-catchup-${run}`, versionId: 'v1' }
    const { rootUrl, createdDocumentIds } = await createSeedWorkspaceRoot(repo, generateSeedModel(ORG))
    for (const id of createdDocumentIds) {
      const handle = await find<Json>(`automerge:${id}`)
      if ('layouts' in handle.doc()!) handle.change((d) => { Object.assign(d, ROUTE_FIELDS) })
    }
    await database.pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`,
      [key.landscapeId, key.versionId, rootUrl])
    await database.pool.query(
      `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id)
       SELECT unnest($1::text[]), $2, $3 ON CONFLICT (document_id) DO NOTHING`,
      [createdDocumentIds, key.landscapeId, key.versionId],
    )
    await coverWorkspace(database.pool, key, '0')
    const stopOrdinary = await startReadModelProjector(repo, rootUrl, database.pool, key)
    let ordinaryStopped = false
    try {
      const instance = (await database.pool.query<{ id: string | null }>(
        `SELECT projector_instance_id AS id FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2`,
        [key.landscapeId, key.versionId])).rows[0]?.id ?? null
      let now = 1_700_000_000_000
      // The ordinary projector settles after its attach (the registry sync,
      // the DiagramDoc flow probe): `read-model-not-caught-up` and `witness-moved` are transient,
      // retried as the operator route's callers retry it.
      let promotion: Awaited<ReturnType<typeof promoteSummaryWorkspace>>
      for (let attempt = 0; ; attempt += 1) {
        promotion = await promoteSummaryWorkspace({
          db: database.pool, repo, residency: null, storage, workspace: key, apply: true,
          connectedPeers: () => 0, expectedProjectorInstanceId: instance,
          clock: () => now, sleep: async (ms) => { now += ms },
          hooks: { releaseOrdinaryProjector: () => { ordinaryStopped = true; stopOrdinary() } },
        })
        const transient = promotion.blockers.length > 0
          && promotion.blockers.every((blocker) => blocker.code === 'read-model-not-caught-up' || blocker.code === 'witness-moved')
        if (!transient || attempt >= 60) break
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      expect(promotion.blockers, 'control: the workspace was promotable').toEqual([])
      expect(promotion.applied, 'control: the promotion applied').not.toBeNull()
    } finally {
      if (!ordinaryStopped) stopOrdinary()
    }
    const projector = new StaticDeltaProjector(repo, database.pool)
    const internal = projector as unknown as {
      reloadDescriptors(): Promise<void>
      project(descriptor: Json, handle: DocHandle<unknown>): Promise<void>
    }
    await internal.reloadDescriptors()
    /** Every document whose saved revision is ahead of its projection,
     * projected (ModelMeta first), until none is. */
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
        const meta = await database.pool.query<{ document_id: string }>(
          `SELECT document_id FROM read_model_static_documents
            WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`, [key.landscapeId, key.versionId])
        if (!rows.some((row) => row.kind === 'model-meta') && meta.rows[0]) {
          rows.unshift({ document_id: meta.rows[0].document_id, kind: 'model-meta', entity_id: null })
        }
        for (const row of rows) {
          const handle = await find<unknown>(`automerge:${row.document_id}`)
          await internal.project({ ...key, documentId: row.document_id, kind: row.kind, entityId: row.entity_id, orgId: null }, handle)
        }
      }
      throw new Error('the static projector did not settle in 8 rounds')
    }
    await settle()
    const docUrls = new Map((await database.pool.query<{ id: string; url: string }>(
      `SELECT id, data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 ORDER BY id`,
      [key.landscapeId, key.versionId])).rows.map((row) => [row.id, row.url]))
    return { key, projector, settle, docUrls }
  }

  const docOf = async (url: string): Promise<Json> => JSON.parse(JSON.stringify((await find<Json>(url)).doc()))

  const coldBuild = (key: WorkspaceKey): Promise<StaticColdBuildReport> =>
    runStaticColdBuild({ db: database.pool, storage, workspace: key })

  const describeDiffs = (report: StaticColdBuildReport) => JSON.stringify(
    { outcome: report.outcome, reason: report.reason, diffs: report.diffs, defects: report.defects.slice(0, 5) }, null, 1)

  const generationOf = async (key: WorkspaceKey): Promise<number> => Number((await database.pool.query<{ g: string }>(
    `SELECT projected_generation::text AS g FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId])).rows[0]?.g)

  const catchUp = (
    key: WorkspaceKey,
    projector: StaticDeltaProjector,
    extra: Partial<StaticDiagramCatchUpOptions> = {},
  ) => runStaticDiagramCatchUp({
    db: database.pool, storage, workspace: key,
    apply: (workspace, entries, progress) => projector.catchUpDiagramDocs(workspace, entries, progress),
    ...extra,
  })

  it('exit (2)+(3): through the queue, every DiagramDoc reaches ro_diagrams.data, the views serve it, and the cold build reads equal', async () => {
    const { key, projector, docUrls } = await promotedWorkspace()
    try {
      expect(docUrls.size, 'control: the seed has diagrams').toBe(3)
      // THE DEFECT, before: the row is the registry stub.
      for (const [id, url] of docUrls) {
        const doc = await docOf(url)
        expect(Object.keys(doc.layouts as Json).length, `control: ${id}'s DiagramDoc has layouts`).toBeGreaterThan(0)
        const row = (await roDiagramMeta(database.pool, key, id))!
        expect(row.layouts, `${id}: the promoted row has no layouts yet`).toBeUndefined()
      }
      const before = await coldBuild(key)
      expect(before.outcome, describeDiffs(before)).toBe('differs')
      // The summary row keeps what `ro_diagrams.data` holds besides placements,
      // members, comments, flows and checkpoints: a diagram's routes too, so both
      // tables lack them until the catch-up.
      expect(before.diffs.map((diff) => [diff.table, diff.liveOnly])).toEqual([['ro_diagrams', 3], ['ro_diagram_summaries', 3]])

      // The catch-up, the way production runs it.
      const coordinator = new MaintenanceCoordinator(database.pool)
      const queue = createStaticDiagramCatchUpQueue({
        queue: staticDiagramCatchUpDueWorkSeam(database.pool, 'cell-test'),
        killSwitch: () => true,
        run: async (workspace) => {
          const outcome = await coordinator.run(STATIC_DIAGRAM_CATCHUP_JOB, () => catchUp(workspace, projector), { workspace })
          if (outcome.status !== 'completed') return { ran: false, reason: outcome.status }
          return { ran: true, outcome: outcome.value.outcome, summary: outcome.value.outcome }
        },
        log: () => undefined,
      })
      // Every workspace this suite promoted is owed; this one is claimed among
      // them (one per window), so tick until its own row is done.
      let units: Array<{ landscapeId: string; outcome?: string }> = []
      for (let tick = 0; tick < 3 * run && !units.some((unit) => unit.landscapeId === key.landscapeId); tick += 1) {
        units = (await queue.tick()).units
      }
      expect(units.find((unit) => unit.landscapeId === key.landscapeId)?.outcome).toBe('completed')

      for (const [id, url] of docUrls) {
        const doc = await docOf(url)
        const row = (await roDiagramMeta(database.pool, key, id))!
        expect(row.layouts, `${id}: layouts`).toEqual(doc.layouts)
        const firstPaint = toFirstPaintDiagramMeta(row)
        expect([row.lowerRouting, firstPaint.lowerRouting], `${id}: its routes, in one map`).toEqual([ROUTES, ROUTES])
        expect(Object.keys(row).filter((field) => field.startsWith('route'))).toEqual([])
        expect(firstPaint.layouts, `${id}: the first-paint view`).toEqual(doc.layouts)
        const editor = toDiagramEditorMeta(row)
        expect([editor.comments, editor.flows, editor.checkpoints], `${id}: the editor view`)
          .toEqual([doc.comments, doc.flows, doc.checkpoints])
      }
      // The list of diagrams answers without every route of each.
      const listed = await roDiagramListPage(database.pool, key, { limit: 50 })
      expect(listed.items).toHaveLength(docUrls.size)
      for (const item of listed.items) expect(item).not.toHaveProperty('lowerRouting')
      const after = await coldBuild(key)
      expect(after.outcome, describeDiffs(after)).toBe('equal')
      expect(after.rowsOutOfStep).toBe(0)
      expect((await verifyWorkspaceIntegrity(database.pool, key)).outcome).toBe('verified')
      const recorded = await database.pool.query<{ done: boolean; seen: string }>(
        `SELECT completed_at IS NOT NULL AS done, diagrams_seen::text AS seen FROM read_model_static_diagram_catchups
          WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
      expect(recorded.rows).toEqual([{ done: true, seen: '3' }])
      // No longer owed: a later tick does not enqueue it again.
      const owed = await staticDiagramCatchUpDueWorkSeam(database.pool, 'cell-test').owedWorkspaces()
      expect(owed.map((workspace) => workspace.landscapeId)).not.toContain(key.landscapeId)

      // A re-run of a completed catch-up does nothing; a forced re-run (row
      // removed) writes nothing either — every merge is a no-op — and takes
      // no generation.
      expect((await catchUp(key, projector)).outcome).toBe('already-complete')
      await database.pool.query(`DELETE FROM read_model_static_diagram_catchups WHERE landscape_id = $1 AND version_id = $2`,
        [key.landscapeId, key.versionId])
      const generation = await generationOf(key)
      const again = await catchUp(key, projector)
      expect([again.outcome, again.written, again.unchanged]).toEqual(['completed', 0, 3])
      expect(await generationOf(key)).toBe(generation)
    } finally {
      await projector.stop()
    }
  }, 180_000)

  it('a DiagramDoc saved between the catch-up\'s read and its write is left to its own pass, and the row ends NEWER', async () => {
    const { key, projector, settle, docUrls } = await promotedWorkspace()
    try {
      const [movedId, movedUrl] = [...docUrls][0]!
      const handle = await find<Json>(movedUrl)
      const internal = projector as unknown as { project(descriptor: Json, handle: DocHandle<unknown>): Promise<void> }
      const report = await catchUp(key, projector, {
        onPageRead: async () => {
          // After the catch-up read the stored document (and its revision):
          // a user edit lands, is saved (the storage CTE bumps the queue) and
          // its own pass PROJECTS it before the catch-up writes.
          handle.change((doc) => {
            doc.name = 'Renamed after the catch-up read'
            ;(doc.layouts as Record<string, Json>)['added-after-read'] = { position: { x: 1, y: 2 }, size: { width: 3, height: 4 } }
          })
          await repo.flush([handle.documentId])
          await internal.project({ ...key, documentId: handle.documentId, kind: 'diagram', entityId: movedId, orgId: null }, handle)
        },
      })
      expect(report.outcome).toBe('completed')
      expect([report.moved, report.written]).toEqual([1, 2])
      // The catch-up's OLDER copy did not overwrite the pass's newer row.
      const row = (await roDiagramMeta(database.pool, key, movedId))!
      expect(row.name).toBe('Renamed after the catch-up read')
      expect(Object.keys(row.layouts as Json)).toContain('added-after-read')
      await settle()
      const build = await coldBuild(key)
      expect(build.outcome, describeDiffs(build)).toBe('equal')
    } finally {
      await projector.stop()
    }
  }, 180_000)

  it('a row repointed at another document, or a diagram the registry retired, is not written', async () => {
    const { key, projector, docUrls } = await promotedWorkspace()
    try {
      const [repointedId] = [...docUrls][1]!
      const [retiredId] = [...docUrls][2]!
      // The verdict a DiagramDoc pass takes (`diagramDocVerdict`): a head's
      // tombstone for the id, its row not yet removed, is `retired`.
      await database.pool.query(
        `INSERT INTO read_model_static_membership_deltas (
           landscape_id, version_id, membership_kind, owner_id, entity_id, tombstone, generation
         ) VALUES ($1, $2, 'registry_shard_diagram', 'some-head', $3, true, 1)`,
        [key.landscapeId, key.versionId, retiredId],
      )
      const report = await catchUp(key, projector, {
        onPageRead: async () => {
          await database.pool.query(
            `UPDATE ro_diagrams SET data = jsonb_set(data, '{docUrl}', '"automerge:2pM5Wk3ffqP4UHXd9Ds3aGzBe5w4"')
              WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
            [key.landscapeId, key.versionId, repointedId],
          )
        },
      })
      expect([report.outcome, report.notLive, report.written]).toEqual(['completed', 2, 1])
      expect((await roDiagramMeta(database.pool, key, repointedId))!.layouts).toBeUndefined()
      expect((await roDiagramMeta(database.pool, key, retiredId))!.layouts).toBeUndefined()
    } finally {
      await projector.stop()
    }
  }, 180_000)

  it('never captures a sparse draft\'s base: the draft forks the caught-up row', async () => {
    const { key, projector, docUrls } = await promotedWorkspace()
    try {
      await database.pool.query(
        `INSERT INTO versions (landscape_id, id, root_url, parent_version_id, kind, status, base_manifest)
         VALUES ($1, 'draft-1', 'automerge:none', $2, 'draft', 'active', '{"mode":"sparse-static"}'::jsonb)`,
        [key.landscapeId, key.versionId],
      )
      const report = await catchUp(key, projector)
      expect(report.written, 'control: the catch-up wrote').toBe(3)
      const captured = await database.pool.query(
        `SELECT entity_id FROM draft_sparse_base_entities WHERE landscape_id = $1 AND draft_version_id = 'draft-1'`,
        [key.landscapeId])
      expect(captured.rows).toEqual([])
      // Control: a DiagramDoc's own pass DOES capture (the draft's base is the
      // row before that edit — now the caught-up one, with its layouts).
      const [id, url] = [...docUrls][0]!
      const before = (await roDiagramMeta(database.pool, key, id))!
      const handle = await find<Json>(url)
      handle.change((doc) => { doc.name = 'Edited after the draft' })
      await repo.flush([handle.documentId])
      const internal = projector as unknown as { project(descriptor: Json, handle: DocHandle<unknown>): Promise<void> }
      await internal.project({ ...key, documentId: handle.documentId, kind: 'diagram', entityId: id, orgId: null }, handle)
      const base = await database.pool.query<{ data: Json }>(
        `SELECT data FROM draft_sparse_base_entities WHERE landscape_id = $1 AND draft_version_id = 'draft-1' AND entity_id = $2`,
        [key.landscapeId, id])
      expect(base.rows[0]?.data.layouts).toEqual(before.layouts)
    } finally {
      await projector.stop()
    }
  }, 180_000)

  it('yields — cursor unmoved, nothing written — when the projector has not attached the workspace, then resumes page by page', async () => {
    const { key, projector } = await promotedWorkspace()
    const detached = new StaticDeltaProjector(repo, database.pool)
    try {
      const yielded = await catchUp(key, detached)
      expect([yielded.outcome, yielded.reason, yielded.written]).toEqual(['yielded', 'workspace-not-attached', 0])
      // With the readiness the wiring passes, the yield costs no storage read.
      let read = false
      let loads = 0
      const counting: typeof storage = Object.assign(Object.create(Object.getPrototypeOf(storage)) as typeof storage, storage, {
        loadRange: (prefix: string[]) => { loads += 1; return storage.loadRange(prefix) },
        load: (key: string[]) => { loads += 1; return storage.load(key) },
      })
      const early = await catchUp(key, detached, {
        storage: counting,
        ready: () => detached.catchUpReadiness(key),
        onPageRead: () => { read = true },
      })
      expect([early.outcome, early.reason, read, loads]).toEqual(['yielded', 'workspace-not-attached', false, 0])
      expect(projector.catchUpReadiness(key), 'control: the attached projector is ready').toBeNull()
      // A projector stopping WHILE the page is read: the run yields between
      // storage reads, before the page is applied.
      let asked = 0
      const midway = await catchUp(key, projector, {
        ready: () => (asked++ === 0 ? null : 'stopped'),
        onPageRead: () => { read = true },
      })
      expect([midway.outcome, midway.reason, read]).toEqual(['yielded', 'stopped', false])
      const cursor = async () => (await database.pool.query<{ after: string | null }>(
        `SELECT after_diagram_id AS after FROM read_model_static_diagram_catchups WHERE landscape_id = $1 AND version_id = $2`,
        [key.landscapeId, key.versionId])).rows[0]?.after ?? null
      expect(await cursor()).toBeNull()

      // One page per batch; the second page's write fails: the first page's
      // cursor is durable, the second's is not, and a re-run finishes the rest.
      let pages = 0
      const failing = await catchUp(key, projector, {
        pageSize: 1,
        apply: async (workspace, entries, progress): Promise<StaticDiagramCatchUpBatch> => {
          pages += 1
          if (pages === 2) throw new Error('injected: the second page fails')
          return projector.catchUpDiagramDocs(workspace, entries, progress)
        },
      }).catch((error: Error) => error)
      expect(failing).toBeInstanceOf(Error)
      const firstId = (await database.pool.query<{ id: string }>(
        `SELECT id FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 ORDER BY id LIMIT 1`,
        [key.landscapeId, key.versionId])).rows[0]!.id
      expect(await cursor()).toBe(firstId)
      // A membership budget below one diagram's members: one row per page.
      const resumed = await catchUp(key, projector, { memberBudget: 1 })
      expect([resumed.outcome, resumed.pages, resumed.written]).toEqual(['completed', 2, 2])
      expect((await coldBuild(key)).outcome).toBe('equal')

      // The budget counts the DOCUMENTS' arrays too: rows whose stub arrays are
      // empty (stale registry entries) still page one by one.
      await database.pool.query(`DELETE FROM read_model_static_diagram_catchups WHERE landscape_id = $1 AND version_id = $2`,
        [key.landscapeId, key.versionId])
      await database.pool.query(
        `UPDATE ro_diagrams SET data = data || '{"objectIds": [], "connectionIds": [], "groupIds": []}'::jsonb
          WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
      const stale = await catchUp(key, projector, { memberBudget: 1 })
      expect([stale.outcome, stale.pages, stale.written]).toEqual(['completed', 3, 3])
    } finally {
      await detached.stop()
      await projector.stop()
    }
  }, 180_000)

  it('a stored DiagramDoc whose read FAILS is retried and blocks completion, never the rows after it; an ABSENT one is counted and passed', async () => {
    const { key, projector, docUrls } = await promotedWorkspace()
    try {
      const ids = [...docUrls.keys()]
      const failingDocument = docUrls.get(ids[1]!)!.replace(/^automerge:/, '')
      // A read that does not come back in time for ONE stored document (a slow
      // pool, a timeout): the reader gives up on it (`doc: null`).
      const slow = (async () => { await new Promise((resolve) => setTimeout(resolve, 1_500)); return [] }) as never
      const failing: typeof storage = Object.assign(Object.create(Object.getPrototypeOf(storage)) as typeof storage, storage, {
        loadRange: (prefix: string[]) => (prefix[0] === failingDocument ? slow() : storage.loadRange(prefix)),
        load: (key: string[]) => (key[0] === failingDocument ? slow() : storage.load(key)),
      })
      // ABSENT (no content chunk at all): the third row names a document that
      // was never stored.
      await database.pool.query(
        `UPDATE ro_diagrams SET data = jsonb_set(data, '{docUrl}', '"automerge:2pM5Wk3ffqP4UHXd9Ds3aGzBe5w4"')
          WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
        [key.landscapeId, key.versionId, ids[2]])
      const state = async () => (await database.pool.query<{ after: string | null; done: boolean; failed: string[] }>(
        `SELECT after_diagram_id AS after, completed_at IS NOT NULL AS done, failed_diagram_ids AS failed
           FROM read_model_static_diagram_catchups WHERE landscape_id = $1 AND version_id = $2`,
        [key.landscapeId, key.versionId])).rows
      for (const round of [1, 2]) {
        const stopped = await catchUp(key, projector, { storage: failing, resolveTimeoutMs: 300 }).catch((error: Error) => error)
        expect(stopped, `round ${round}`).toBeInstanceOf(StaticDiagramCatchUpIncompleteError)
        expect((stopped as StaticDiagramCatchUpIncompleteError).failedDiagramIds).toEqual([ids[1]])
        // The failed row is recorded, the scan went PAST it, nothing is complete.
        expect(await state(), `round ${round}`).toEqual([{ after: ids[2], done: false, failed: [ids[1]] }])
      }
      expect((await roDiagramMeta(database.pool, key, ids[0]!))!.layouts, 'the row before it was written').toBeDefined()
      expect((await roDiagramMeta(database.pool, key, ids[1]!))!.layouts, 'its own row was not passed').toBeUndefined()
      const owed = await staticDiagramCatchUpDueWorkSeam(database.pool, 'cell-test').owedWorkspaces()
      expect(owed.map((workspace) => workspace.landscapeId), 'still owed').toContain(key.landscapeId)

      // Readable again: only the failed row is retried, and the run completes.
      const resumed = await catchUp(key, projector, { resolveTimeoutMs: 500 })
      expect([resumed.outcome, resumed.written, resumed.failedReads]).toEqual(['completed', 1, 0])
      expect(await state()).toEqual([{ after: ids[2], done: true, failed: [] }])
      expect((await roDiagramMeta(database.pool, key, ids[1]!))!.layouts).toEqual((await docOf(docUrls.get(ids[1]!)!)).layouts)
    } finally {
      await projector.stop()
    }
  }, 180_000)

  it('a DiagramDoc saved but not yet projected is left to its own pass: a sparse draft never captures a post-fork edit as its base', async () => {
    const { key, projector, docUrls } = await promotedWorkspace()
    try {
      await database.pool.query(
        `INSERT INTO versions (landscape_id, id, root_url, parent_version_id, kind, status, base_manifest)
         VALUES ($1, 'draft-owed', 'automerge:none', $2, 'draft', 'active', '{"mode":"sparse-static"}'::jsonb)`,
        [key.landscapeId, key.versionId],
      )
      const [id, url] = [...docUrls][0]!
      // The parent edits X AFTER the draft forked; the save lands, its pass
      // has not run yet. Through ANOTHER repo on the same storage, so no change
      // event reaches a listener the projector may hold on the live handle
      // (one did: its pass then ran first, measured, and the case was not tested).
      const editor = new Repo({ storage, network: [], saveDebounceRate: 0 })
      const handle = await editor.find<Json>(url as AutomergeUrl)
      await handle.whenReady()
      handle.change((doc) => { doc.name = 'Edited after the fork' })
      await editor.flush([handle.documentId])
      const report = await catchUp(key, projector)
      expect([report.moved, report.written], JSON.stringify(report)).toEqual([1, 2])
      const internal = projector as unknown as { project(descriptor: Json, handle: DocHandle<unknown>): Promise<void> }
      await internal.project({ ...key, documentId: handle.documentId, kind: 'diagram', entityId: id, orgId: null }, handle)
      const base = await database.pool.query<{ data: Json }>(
        `SELECT data FROM draft_sparse_base_entities WHERE landscape_id = $1 AND draft_version_id = 'draft-owed' AND entity_id = $2`,
        [key.landscapeId, id])
      expect(base.rows[0]?.data.name, 'the base is the row as it was at the fork').not.toBe('Edited after the fork')
      expect((await roDiagramMeta(database.pool, key, id))!.name, 'control: the edit reached the row').toBe('Edited after the fork')
      await editor.shutdown().catch(() => undefined)
    } finally {
      await projector.stop()
    }
  }, 180_000)

  it('is not applicable to a workspace that is not promoted, and the record goes with the static row', async () => {
    const { key, projector } = await promotedWorkspace()
    try {
      const ordinary = await catchUp({ landscapeId: 'ls-never-promoted', versionId: 'v1' }, projector)
      expect(ordinary.outcome).toBe('not-applicable')
      expect((await catchUp(key, projector)).outcome).toBe('completed')
      // A demotion deletes the static row: the record cascades, so a
      // re-promotion owes a new pass.
      await database.pool.query(`DELETE FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2`,
        [key.landscapeId, key.versionId])
      const left = await database.pool.query(`SELECT 1 FROM read_model_static_diagram_catchups WHERE landscape_id = $1 AND version_id = $2`,
        [key.landscapeId, key.versionId])
      expect(left.rows).toEqual([])
    } finally {
      await projector.stop()
    }
  }, 180_000)
})
