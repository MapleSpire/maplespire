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
 * The server-side DSL import, end to end, against a real PostgreSQL
 * and real Automerge storage:
 *
 *  - the REAL pipeline worker (parse, map, ELK layout) on the PRET fixture
 *    (20 diagrams, 5 flows);
 *  - the REAL writer, in a SUMMARY workspace (performance-seeded, projected by
 *    the real static projector) and in an ORDINARY one (`createEmptyRoot`,
 *    projected by the real `ProjectorFleet`);
 *  - the job finishes `applied` only once the presence witness sees every
 *    planned row in `ro_*` — the views Dependencies, Model Connections and
 *    Model Objects read;
 *  - every document the import names is claimed for the workspace;
 *  - a run that stops mid-write (the process dies: its lease lapses or the
 *    restarted cell releases its own claims) is finished by the next run,
 *    from the SAME frozen plan, without a second copy of anything, and the
 *    stale run, woken up, publishes nothing more and records nothing.
 *
 * `../db.js` is mocked to the isolated pool (the storage adapter imports
 * `withDbRetry` from it). Skips without TEST_DATABASE_URL.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE, type PerformanceTagSnapshot } from '../performanceSeed/types.js'
import type { WorkspaceKey } from '../readModel/projector.js'
import type { ImportPlan } from './plan.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-model-import'
const PRET = readFileSync(fileURLToPath(new URL('../../../src/lib/structurizr/fixtures/pret.dsl', import.meta.url)), 'utf8')

type Json = Record<string, unknown>

const tags = (): PerformanceTagSnapshot[] => Array.from({ length: 4 }, (_, index) => ({
  tagId: `tag-${index}`, value: `Tag ${index}`, color: '#336699',
  groupId: `group-${index % 2}`, groupName: `Group ${index % 2}`, catalogRevision: 1,
}))

describe.skipIf(!CONNECTION)('server-side DSL import (Postgres)', () => {
  let database: IsolatedSchemaDb
  let pool: pg.Pool
  let storage: InstanceType<typeof import('../automergeStorage.js').PostgresStorageAdapter>
  let jobs: typeof import('./jobs.js')
  let queueModule: typeof import('./importQueue.js')
  let writer: typeof import('./writeImport.js')
  let docScope: typeof import('../rbac/docScope.js')
  let projectorModule: typeof import('../readModel/staticDeltaProjector.js')
  let restoreRegistration: () => void = () => {}
  const cleanups: Array<() => Promise<void> | void> = []
  let run = 0

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'modelImport:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'model_import')
    pool = database.pool
    vi.doMock('../db.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../db.js')>()), pool }))
    vi.resetModules()
    await pool.query(`CREATE TABLE IF NOT EXISTS landscapes (
      id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT 'l', default_version_id TEXT, org_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await pool.query(`CREATE TABLE IF NOT EXISTS versions (
      id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT 'v', root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
      base_manifest JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await pool.query(`CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq`)
    await pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_automerge_storage_doc_updated
      ON automerge_storage ((split_part(key, '/', 1)), updated_at)`)
    await pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL,
      version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await pool.query(`CREATE TABLE IF NOT EXISTS scopes (
      kind TEXT NOT NULL, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    await (await import('../readModel/schema.js')).ensureReadModelSchema(pool)
    await (await import('../maintenance/schema.js')).ensureMaintenanceSchema(pool)
    jobs = await import('./jobs.js')
    await jobs.ensureModelImportSchema(pool)
    const storageModule = await import('../automergeStorage.js')
    storage = new storageModule.PostgresStorageAdapter({ db: pool, trackStaticReadModel: true })
    queueModule = await import('./importQueue.js')
    writer = await import('./writeImport.js')
    docScope = await import('../rbac/docScope.js')
    projectorModule = await import('../readModel/staticDeltaProjector.js')
    // The claim seam, as the production index answers it: first owner wins,
    // a claim with no versions row is refused.
    restoreRegistration = docScope.setWorkspaceDocumentsRegistrationForTest(async ({ landscapeId, versionId, documentIds }) => {
      const version = await pool.query('SELECT 1 FROM versions WHERE id = $1 AND landscape_id = $2', [versionId, landscapeId])
      if (!version.rowCount) return { claimed: [], alreadyOurs: [], foreign: [], missingVersion: true }
      const claimed: string[] = []
      const alreadyOurs: string[] = []
      const foreign: string[] = []
      for (const documentId of documentIds) {
        const inserted = await pool.query(
          `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)
           ON CONFLICT (document_id) DO NOTHING`,
          [documentId, landscapeId, versionId],
        )
        if (inserted.rowCount) { claimed.push(documentId); continue }
        const owner = await pool.query<{ version_id: string }>('SELECT version_id FROM automerge_document_workspace WHERE document_id = $1', [documentId])
        if (owner.rows[0]?.version_id === versionId) alreadyOurs.push(documentId)
        else foreign.push(documentId)
      }
      return { claimed, alreadyOurs, foreign, missingVersion: false }
    })
  }, 120_000)

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!()
  })

  afterAll(async () => {
    restoreRegistration()
    await database?.teardown()
    vi.doUnmock('../db.js')
    vi.resetModules()
  })

  const newRepo = () => {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    cleanups.push(() => repo.shutdown().catch(() => undefined))
    return repo
  }
  const find = async <T>(repo: Repo, url: string) => {
    const handle = await repo.find<T>(url as AutomergeUrl)
    await handle.whenReady()
    return handle
  }

  /** A SUMMARY workspace (performance seed, materialised read model) and a
   * `settle` that drives the real static projector over the owed revisions. */
  async function summaryWorkspace() {
    run += 1
    const key: WorkspaceKey = { landscapeId: `ls-imp-summary-${run}`, versionId: `v-imp-summary-${run}` }
    const plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE, tags: tags(),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 11 + run,
    })
    const workspace = await import('../performanceSeed/workspace.js')
    const readModel = await import('../performanceSeed/readModel.js')
    const seeded = await workspace.createPerformanceWorkspaceRoot(storage, plan, { modelShardSize: 200, registryShardSize: 4 })
    await pool.query('INSERT INTO landscapes (id, default_version_id, org_id) VALUES ($1, $2, $3)', [key.landscapeId, key.versionId, ORG])
    await pool.query('INSERT INTO versions (id, landscape_id, root_url) VALUES ($1, $2, $3)', [key.versionId, key.landscapeId, seeded.rootUrl])
    await readModel.materializePerformanceReadModel({
      db: pool, key, orgId: ORG, plan,
      diagramDocumentUrls: seeded.diagramDocumentUrls,
      staticDocumentUrls: readModel.performanceWorkspaceTransportDocuments(seeded),
    })
    const repo = newRepo()
    const projector = new projectorModule.StaticDeltaProjector(repo, pool)
    cleanups.push(() => projector.stop())
    const internal = projector as unknown as {
      reloadDescriptors(): Promise<void>
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }
    const settle = async () => {
      for (let round = 0; round < 12; round += 1) {
        await repo.flush()
        await internal.reloadDescriptors()
        const { rows } = await pool.query<{ document_id: string; kind: string; entity_id: string | null }>(
          `SELECT queue.document_id, document.kind, document.entity_id
             FROM read_model_static_document_queue queue
             JOIN read_model_static_documents document
               ON document.landscape_id = queue.landscape_id AND document.version_id = queue.version_id
              AND document.document_id = queue.document_id
            WHERE queue.landscape_id = $1 AND queue.version_id = $2 AND queue.revision > queue.projected_revision
            ORDER BY CASE document.kind WHEN 'model-meta' THEN 0 WHEN 'object-overlay' THEN 1
                     WHEN 'connection-overlay' THEN 2 WHEN 'registry-inbox' THEN 3 WHEN 'registry-shard' THEN 4 ELSE 5 END,
                     queue.document_id`,
          [key.landscapeId, key.versionId],
        )
        if (!rows.length) return
        const metaRow = await pool.query<{ document_id: string }>(
          `SELECT document_id FROM read_model_static_documents
            WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`,
          [key.landscapeId, key.versionId],
        )
        if (!rows.some((row) => row.kind === 'model-meta') && metaRow.rows[0]) {
          rows.unshift({ document_id: metaRow.rows[0].document_id, kind: 'model-meta', entity_id: null })
        }
        for (const row of rows) {
          const handle = await find<unknown>(repo, `automerge:${row.document_id}`)
          await internal.project({ ...key, documentId: row.document_id, kind: row.kind, entityId: row.entity_id, orgId: ORG }, handle)
        }
      }
      throw new Error('the static projector did not settle in 12 rounds')
    }
    return { key, repo, rootUrl: seeded.rootUrl, settle }
  }

  /** An ORDINARY sharded workspace (`createEmptyRoot`, as a new landscape
   * gets) with the real `ProjectorFleet` resident on it. */
  async function ordinaryWorkspace() {
    run += 1
    const key: WorkspaceKey = { landscapeId: `ls-imp-ordinary-${run}`, versionId: `v-imp-ordinary-${run}` }
    const { createEmptyRoot } = await import('../automergeServer.js')
    const { openBootstrapScope } = await import('../bootstrapScope.js')
    const { ProjectorFleet } = await import('../readModel/projectorService.js')
    const repo = newRepo()
    const { rootUrl, documentIds } = await createEmptyRoot(
      repo, openBootstrapScope(key, { kind: 'unfenced', reason: 'no-forker' }), { starterDiagram: true })
    await repo.flush()
    await pool.query('INSERT INTO landscapes (id, default_version_id, org_id) VALUES ($1, $2, $3)', [key.landscapeId, key.versionId, ORG])
    await pool.query('INSERT INTO versions (id, landscape_id, root_url) VALUES ($1, $2, $3)', [key.versionId, key.landscapeId, rootUrl])
    expect(await docScope.notifyWorkspaceDocumentsCreated({ ...key, rootUrl, documentIds })).toBe(true)
    const fleet = new ProjectorFleet(repo, async () => rootUrl, { fallbackRootUrl: rootUrl, db: pool, maxProjectors: 4 })
    cleanups.push(() => fleet.stopAll())
    // NOT attached here: the queue attaches it (`ensureOrdinaryProjection`).
    // An earlier version of this test attached it itself and so could not
    // fail when nothing did — we found an import resumed with no
    // reader waiting its whole bound for rows nobody projected.
    return {
      key, repo, rootUrl,
      settle: async () => { await new Promise((resolve) => setTimeout(resolve, 100)) },
      ensure: async (workspace: WorkspaceKey) => { await fleet.ensure(workspace) },
    }
  }

  type Workspace = Awaited<ReturnType<typeof summaryWorkspace>> & { ensure?: (workspace: WorkspaceKey) => Promise<void> }

  function queueFor(ws: Workspace, opts: {
    cellId?: string
    leaseMs?: number
    renewMs?: number
    write?: Parameters<typeof queueModule.createModelImportQueue>[0]['write']
    warn?: (line: string) => void
  } = {}) {
    return queueModule.createModelImportQueue({
      store: jobs.modelImportPgStore(pool, opts.cellId ?? 'cell-imp', opts.leaseMs ?? 60_000),
      db: pool,
      repo: () => ws.repo,
      // Only this test's workspace: jobs left by another test are not ours.
      owns: (workspace) => workspace.versionId === ws.key.versionId,
      killSwitch: () => true,
      cellId: opts.cellId ?? 'cell-imp',
      sleep: ws.settle,
      ensureOrdinaryProjection: ws.ensure,
      projectionPollMs: 0,
      projectionWaitMs: 60_000,
      retryMs: 0,
      renewMs: opts.renewMs,
      write: opts.write,
      log: () => {},
      warn: opts.warn ?? (() => {}),
    })
  }

  const enqueue = async (key: WorkspaceKey, clientRequestId = 'request-0001') => {
    const outcome = await jobs.enqueueModelImport(pool, { workspace: key, requestedBy: 'user-imp', clientRequestId, source: PRET })
    expect(outcome.kind).toBe('created')
    return outcome.job.id
  }

  const planOf = async (id: string) =>
    (await pool.query<{ plan: ImportPlan }>('SELECT plan FROM model_import_jobs WHERE id = $1', [id])).rows[0]!.plan

  const countIn = async (table: string, column: string, key: WorkspaceKey, ids: string[]) => Number((await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM ${table} WHERE landscape_id = $1 AND version_id = $2 AND ${column} = ANY($3::text[])`,
    [key.landscapeId, key.versionId, ids])).rows[0]!.n)

  /** Every document the workspace's root and ModelMeta name is claimed for
   * it — the write-order invariant, read from the published state. */
  async function unclaimedNamedDocuments(ws: Workspace): Promise<string[]> {
    const named = await namedDocuments(ws)
    const { rows } = await pool.query<{ document_id: string }>(
      'SELECT document_id FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])',
      [ws.key.landscapeId, ws.key.versionId, [...named]])
    const claimed = new Set(rows.map((row) => row.document_id))
    return [...named].filter((id) => !claimed.has(id))
  }

  /** The documents the published state names: root, ModelMeta (its overlay
   * segments), registry shards (their DiagramDocs). */
  async function namedDocuments(ws: Workspace): Promise<Set<string>> {
    const repo = ws.repo
    const root = (await find<Json>(repo, ws.rootUrl)).doc()!
    const named = new Set<string>()
    const add = (value: unknown) => {
      if (typeof value === 'string' && value.startsWith('automerge:')) named.add(value.replace('automerge:', ''))
      if (Array.isArray(value)) for (const item of value) add(item)
    }
    for (const value of Object.values(root)) add(value)
    if (typeof root.modelMetaUrl === 'string') {
      const meta = (await find<Json>(repo, root.modelMetaUrl)).doc()!
      for (const value of Object.values(meta)) add(value)
    }
    for (const shardUrl of [...(Array.isArray(root.shardUrls) ? root.shardUrls : [])] as string[]) {
      const shard = (await find<{ diagrams?: Record<string, { docUrl?: string }> }>(repo, shardUrl)).doc()
      for (const stub of Object.values(shard?.diagrams ?? {})) add(stub.docUrl)
    }
    return named
  }

  async function expectImported(ws: Workspace, jobId: string, mode: 'summary' | 'ordinary') {
    const job = await jobs.getModelImport(pool, ws.key, jobId)
    expect(job?.lastError ?? null).toBeNull()
    expect(job?.state).toBe('applied')
    expect(job?.phase).toBe('done')
    expect(job?.outcome).toMatchObject({
      mode,
      counts: { diagrams: 20, flows: 5 },
      projectionPending: false,
    })
    const plan = await planOf(jobId)
    expect(plan.diagrams).toHaveLength(20)
    expect(plan.flows).toHaveLength(5)
    const ids = (list: Array<{ id: string }>) => list.map((entity) => entity.id)
    expect(await countIn('ro_objects', 'id', ws.key, ids(plan.objects))).toBe(plan.objects.length)
    expect(await countIn('ro_connections', 'id', ws.key, ids(plan.connections))).toBe(plan.connections.length)
    expect(await countIn('ro_diagrams', 'id', ws.key, ids(plan.diagrams))).toBe(20)
    expect(await countIn('ro_flows', 'flow_id', ws.key, ids(plan.flows))).toBe(5)
    expect(await unclaimedNamedDocuments(ws)).toEqual([])
    return plan
  }

  for (const mode of ['summary', 'ordinary'] as const) {
    it(`${mode}: the PRET import is planned, written, claimed and projected — 20 diagrams, 5 flows, every object and connection`, async () => {
      const ws = mode === 'summary' ? await summaryWorkspace() : await ordinaryWorkspace()
      const jobId = await enqueue(ws.key)
      const results = await queueFor(ws).tick()
      expect(results).toEqual([{ id: jobId, result: 'finished', state: 'applied', recorded: true }])
      const plan = await expectImported(ws, jobId, mode)
      expect(plan.entryDiagramId).toBeTruthy()

      // A second job with the same source and a new request id is a new
      // import (new ids), never a replay of the first.
      const replay = await jobs.enqueueModelImport(pool, { workspace: ws.key, requestedBy: 'user-imp', clientRequestId: 'request-0001', source: PRET })
      expect(replay).toMatchObject({ kind: 'replayed', job: { id: jobId, state: 'applied' } })
    }, 180_000)
  }

  for (const mode of ['summary', 'ordinary'] as const) {
    it(`${mode}: a run that stops mid-write is finished by the restarted cell from the same plan — no duplicate, the stale run records nothing`, async () => {
      const ws = mode === 'summary' ? await summaryWorkspace() : await ordinaryWorkspace()
      const jobId = await enqueue(ws.key, 'request-resume1')
      // The baseline needs the workspace's own diagrams projected: in ordinary
      // mode, attach the projector first (the full-import test above is the
      // one that proves the QUEUE attaches it).
      await ws.ensure?.(ws.key)
      const diagramsBefore = Number((await pool.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2', [ws.key.landscapeId, ws.key.versionId])).rows[0]!.n)

      // Run 1: hangs at its second publication checkpoint, as a process
      // that stopped there would — never renewing its lease.
      let reached!: () => void
      const atCheckpoint = new Promise<void>((resolve) => { reached = resolve })
      let wake!: () => void
      const woken = new Promise<void>((resolve) => { wake = resolve })
      let checkpoints = 0
      const stale = queueFor(ws, {
        renewMs: 3_600_000,
        write: (args) => writer.writeImport({
          ...args,
          checkpoint: async () => {
            checkpoints += 1
            if (checkpoints === 2) { reached(); await woken }
            await args.checkpoint()
          },
        }),
      })
      const staleTick = stale.tick()
      await Promise.race([
        atCheckpoint,
        staleTick.then((results) => { throw new Error(`the stale run ended before its checkpoint: ${JSON.stringify(results)}`) }),
      ])
      const frozen = await planOf(jobId)
      expect(frozen).not.toBeNull()
      expect((await jobs.getModelImport(pool, ws.key, jobId))?.phase).toBe('writing')

      // The restarted cell: same cell id, hands back its own claims at boot,
      // then claims the row under a new generation.
      const restarted = queueFor(ws)
      expect(await restarted.resume()).toBe(1)
      const results = await restarted.tick()
      expect(results).toEqual([{ id: jobId, result: 'finished', state: 'applied', recorded: true }])
      const plan = await expectImported(ws, jobId, mode)
      expect(plan).toEqual(frozen)

      // The stale run wakes up: it yields at the checkpoint, publishes nothing
      // more and records nothing. "Publishes nothing" is OBSERVED: the set of
      // documents the root, the ModelMeta and the shards name is the same
      // before and after it ran (a swallowed checkpoint left this
      // test green while the stale run published another segment).
      const publishedBefore = [...await namedDocuments(ws)].sort()
      wake()
      expect(await staleTick).toEqual([{ id: jobId, result: 'retry', reason: 'this run no longer holds the row', counted: false }])
      expect([...await namedDocuments(ws)].sort()).toEqual(publishedBefore)
      const job = await jobs.getModelImport(pool, ws.key, jobId)
      expect(job).toMatchObject({ state: 'applied', attempts: 0 })
      await ws.settle()
      expect(await expectImported(ws, jobId, mode)).toEqual(frozen)
      const diagramsAfter = Number((await pool.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2', [ws.key.landscapeId, ws.key.versionId])).rows[0]!.n)
      expect(diagramsAfter - diagramsBefore).toBe(20)
      const runs = (await pool.query<{ runs: number }>('SELECT runs FROM model_import_jobs WHERE id = $1', [jobId])).rows[0]!.runs
      expect(runs).toBe(2)
    }, 240_000)
  }

  // The uncounted « not owned by this cell » hand-back, for a version
  // no cell can ever own. A cell owns only `status = 'active'` versions
  // (OWNABLE_WORKSPACES_SQL), so `owns` is false for it on every cell — the
  // one input given here; the status is the real row, read by the queue's
  // own query. Previously the job came back `pending` forever and the
  // workspace refused every later import as « already running ».
  it('a version that can never be owned (copy-failed) ends its import as failed, readably, and frees the slot; a preparing one waits', async () => {
    const ws = await ordinaryWorkspace()
    const notOwned = () => queueModule.createModelImportQueue({
      store: jobs.modelImportPgStore(pool, 'cell-imp', 60_000),
      db: pool,
      repo: () => ws.repo,
      owns: () => false,
      killSwitch: () => true,
      cellId: 'cell-imp',
      retryMs: 0,
      log: () => {},
      warn: () => {},
    })
    const state = async (id: string) => (await pool.query<{ state: string; outcome: { reason?: string } | null; last_error: string | null }>(
      'SELECT state, outcome, last_error FROM model_import_jobs WHERE id = $1', [id])).rows[0]!

    await pool.query("UPDATE versions SET status = 'preparing' WHERE id = $1", [ws.key.versionId])
    const waiting = await enqueue(ws.key, 'request-prep1')
    await notOwned().tick()
    expect((await state(waiting)).state).toBe('pending')
    await pool.query('UPDATE model_import_jobs SET claimed_until = NULL WHERE id = $1', [waiting])

    await pool.query("UPDATE versions SET status = 'copy-failed' WHERE id = $1", [ws.key.versionId])
    await notOwned().tick()
    const ended = await state(waiting)
    expect(ended.state).toBe('failed')
    expect(ended.outcome?.reason).toBe('not-ownable')
    expect(ended.last_error).toMatch(/cannot take an import: it is « copy-failed »/)

    // The slot is free: a new request is taken, not refused as « active ».
    const again = await jobs.enqueueModelImport(pool, { workspace: ws.key, requestedBy: 'user-imp', clientRequestId: 'request-prep2', source: PRET })
    expect(again.kind).toBe('created')
  }, 60_000)

  // With SYNC_CELL_OWNERSHIP=off `owns` is
  // always true (index.ts: `!syncCellOwnership?.enabled || …`), and the
  // owner's branch looked at the root only — so an import ran INTO a summary
  // copy still `preparing` (beside the copy queue that builds it) or into a
  // `copy-failed` one. Reproduced on 16fcc6b59 before the fix.
  it('ownership off: an import into a preparing copy waits, writing nothing; into a copy-failed one it ends failed, writing nothing', async () => {
    const ws = await ordinaryWorkspace()
    const owned = () => queueModule.createModelImportQueue({
      store: jobs.modelImportPgStore(pool, 'cell-imp', 60_000),
      db: pool,
      repo: () => ws.repo,
      owns: () => true,
      killSwitch: () => true,
      cellId: 'cell-imp',
      sleep: ws.settle,
      ensureOrdinaryProjection: ws.ensure,
      projectionPollMs: 0,
      projectionWaitMs: 60_000,
      retryMs: 60_000,
      log: () => {},
      warn: () => {},
    })
    const row = async (id: string) => (await pool.query<{ state: string; plan: unknown; written: unknown; outcome: { reason?: string } | null }>(
      'SELECT state, plan, written, outcome FROM model_import_jobs WHERE id = $1', [id])).rows[0]!

    await pool.query("UPDATE versions SET status = 'preparing' WHERE id = $1", [ws.key.versionId])
    const preparing = await enqueue(ws.key, 'request-own-prep')
    await owned().tick()
    const waited = await row(preparing)
    expect({ state: waited.state, plan: waited.plan, written: waited.written }).toEqual({ state: 'pending', plan: null, written: null })
    // Waiting for a copy is not a failure, and not a busy loop: nothing
    // counted, and the job is handed back for retryMs.
    const held = (await pool.query<{ attempts: number; later: boolean }>(
      "SELECT attempts, claimed_until > now() + interval '30 seconds' AS later FROM model_import_jobs WHERE id = $1", [preparing])).rows[0]!
    expect(held).toEqual({ attempts: 0, later: true })

    await pool.query("UPDATE versions SET status = 'copy-failed' WHERE id = $1", [ws.key.versionId])
    await pool.query('UPDATE model_import_jobs SET claimed_until = NULL WHERE id = $1', [preparing])
    await owned().tick()
    const ended = await row(preparing)
    expect({ state: ended.state, reason: ended.outcome?.reason, written: ended.written }).toEqual({ state: 'failed', reason: 'not-ownable', written: null })
  }, 120_000)

  // Concurrency: a not-ownable job is now
  // claimable by a cell that does not own the workspace, so two such cells
  // race for it. One `finish` recorded, one `failed`, nothing thrown — and a
  // job of an ACTIVE version is never taken by a cell that does not own it.
  it('two non-owner cells at once: one finish per not-ownable job, no exception; an active version\'s job is never claimed', async () => {
    const dead = await ordinaryWorkspace()
    const live = await ordinaryWorkspace()
    await pool.query("UPDATE versions SET status = 'copy-failed' WHERE id = $1", [dead.key.versionId])
    const liveJob = await enqueue(live.key, 'request-live1')

    const recorded: string[] = []
    const warnings: string[] = []
    const cell = (cellId: string) => {
      const store = jobs.modelImportPgStore(pool, cellId, 60_000)
      const finish = store.finish.bind(store)
      store.finish = async (claim, input) => {
        const ok = await finish(claim, input)
        if (ok) recorded.push(`${cellId}:${claim.id}`)
        return ok
      }
      return queueModule.createModelImportQueue({
        store,
        db: pool,
        repo: () => dead.repo,
        // Neither cell owns either workspace: the dead one is owned by no
        // cell; the live one belongs to a third cell, absent here.
        owns: () => false,
        killSwitch: () => true,
        cellId,
        retryMs: 0,
        log: () => {},
        warn: (line) => { warnings.push(line) },
      })
    }
    const a = cell('cell-race-a')
    const b = cell('cell-race-b')

    for (let round = 1; round <= 5; round++) {
      const id = await enqueue(dead.key, `request-race${round}`)
      const ticks = await Promise.allSettled([a.tick(), b.tick()])
      expect(ticks.map((t) => t.status)).toEqual(['fulfilled', 'fulfilled'])
      const row = (await pool.query<{ state: string; outcome: { reason?: string } | null; runs: number }>(
        'SELECT state, outcome, runs FROM model_import_jobs WHERE id = $1', [id])).rows[0]!
      expect(row.state).toBe('failed')
      expect(row.outcome?.reason).toBe('not-ownable')
      expect(row.runs).toBe(1)
      expect(recorded.filter((entry) => entry.endsWith(`:${id}`))).toHaveLength(1)
    }
    expect(warnings.filter((line) => /unit failed outside|NOT recorded/.test(line))).toEqual([])

    const untouched = (await pool.query<{ state: string; claimed_by: string | null; runs: number; generation: string }>(
      'SELECT state, claimed_by, runs, generation::text FROM model_import_jobs WHERE id = $1', [liveJob])).rows[0]!
    expect(untouched).toEqual({ state: 'pending', claimed_by: null, runs: 0, generation: '0' })
    await pool.query("UPDATE model_import_jobs SET state = 'failed' WHERE id = $1", [liveJob])
  }, 120_000)
})
