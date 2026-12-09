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
 * the static diagram catch-up — the QA lens's kill tests for the promoted-workspace DiagramDoc
 * catch-up (`staticDiagramCatchUp.ts`), same fixture as
 * `staticDiagramCatchUp.integration.test.ts` (org-demo seed, real ordinary
 * projector, real promotion, real static projector), each written against a
 * mutant that survived the first suite:
 *
 *  - K1/K2/K6: never recorded complete while a stub remains — a failed read
 *    on an earlier page, a failed row deleted since, a no-op page whose
 *    token-less commit yields the mutex;
 *  - K3: the queue revision is read BEFORE the documents (no regression to
 *    older content);
 *  - K4: `releaseUncounted`'s real statement (uncounted, delayed, claimant-guarded);
 *  - K5/K7/K8: readiness after stop, the reset scope / render bump /
 *    membership of a written page, the first budget cut bounding what is read.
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
import { promoteSummaryWorkspace } from '../maintenance/promoteSummaryWorkspace.js'
import {
  STATIC_DIAGRAM_CATCHUP_JOB,
  staticDiagramCatchUpDueWorkSeam,
} from '../maintenance/staticDiagramCatchUpQueue.js'
import { ensureReadModelSchema } from './schema.js'
import { startReadModelProjector } from './projectorService.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import {
  runStaticDiagramCatchUp,
  StaticDiagramCatchUpIncompleteError,
  type StaticDiagramCatchUpOptions,
} from './staticDiagramCatchUp.js'
import { roDiagramMeta } from './queries.js'
import { projectionMutexKey } from './projectionAuthority.js'
import type { WorkspaceKey } from './projector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-catchup'

type Json = Record<string, unknown>

describe.skipIf(!CONNECTION)('T-SUM-3b — QA kill tests of the promoted-workspace DiagramDoc catch-up (Postgres)', () => {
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
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_diagram_catchup_qa')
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
    // Its OWN landscape ids: the promotion's apply lock is a CLUSTER-wide advisory
    // lock keyed by the workspace, and the sibling suite runs in parallel.
    const key = { landscapeId: `ls-catchup-qa-${run}`, versionId: 'v1' }
    const { rootUrl, createdDocumentIds } = await createSeedWorkspaceRoot(repo, generateSeedModel(ORG))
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

  const failingStorageFor = (documentId: string): typeof storage => {
    const slow = (async () => { await new Promise((resolve) => setTimeout(resolve, 1_500)); return [] }) as never
    return Object.assign(Object.create(Object.getPrototypeOf(storage)) as typeof storage, storage, {
      loadRange: (prefix: string[]) => (prefix[0] === documentId ? slow() : storage.loadRange(prefix)),
      load: (k: string[]) => (k[0] === documentId ? slow() : storage.load(k)),
    })
  }
  const catchUpState = async (key: WorkspaceKey) => (await database.pool.query<{ after: string | null; done: boolean; failed: string[] }>(
    `SELECT after_diagram_id AS after, completed_at IS NOT NULL AS done, failed_diagram_ids AS failed
       FROM read_model_static_diagram_catchups WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId])).rows

  it('QA-K1: a failed read on an EARLIER page is kept when a later page commits clean, and blocks completion', async () => {
    const { key, projector, docUrls } = await promotedWorkspace()
    try {
      const ids = [...docUrls.keys()]
      const failing = failingStorageFor(docUrls.get(ids[0]!)!.replace(/^automerge:/, ''))
      const stopped = await catchUp(key, projector, { storage: failing, resolveTimeoutMs: 300, pageSize: 1 }).catch((error: Error) => error)
      expect(stopped).toBeInstanceOf(StaticDiagramCatchUpIncompleteError)
      expect(await catchUpState(key)).toEqual([{ after: ids[2], done: false, failed: [ids[0]] }])
      expect((await roDiagramMeta(database.pool, key, ids[0]!))!.layouts, 'the stub is still a stub').toBeUndefined()
    } finally {
      await projector.stop()
    }
  }, 180_000)

  it('QA-K2: a failed row whose diagram is deleted since no longer blocks completion', async () => {
    const { key, projector, docUrls } = await promotedWorkspace()
    try {
      const ids = [...docUrls.keys()]
      const failing = failingStorageFor(docUrls.get(ids[1]!)!.replace(/^automerge:/, ''))
      const stopped = await catchUp(key, projector, { storage: failing, resolveTimeoutMs: 300 }).catch((error: Error) => error)
      expect(stopped).toBeInstanceOf(StaticDiagramCatchUpIncompleteError)
      await database.pool.query(`DELETE FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
        [key.landscapeId, key.versionId, ids[1]])
      const resumed = await catchUp(key, projector)
      expect(resumed.outcome).toBe('completed')
      expect(await catchUpState(key)).toEqual([{ after: ids[2], done: true, failed: [] }])
    } finally {
      await projector.stop()
    }
  }, 180_000)

  it('QA-K3: the queue revision is read BEFORE the documents: a save landing between them is never overwritten', async () => {
    const { key, projector, docUrls } = await promotedWorkspace()
    try {
      const [movedId, movedUrl] = [...docUrls][0]!
      const handle = await find<Json>(movedUrl)
      const internal = projector as unknown as { project(descriptor: Json, handle: DocHandle<unknown>): Promise<void> }
      let hooked = false
      const db = {
        query: async (text: string, values?: unknown[]) => {
          if (!hooked && text.includes('SELECT document_id, revision::text AS revision FROM read_model_static_document_queue')) {
            hooked = true
            handle.change((doc) => { doc.name = 'Saved around the revision read' })
            await repo.flush([handle.documentId])
            await internal.project({ ...key, documentId: handle.documentId, kind: 'diagram', entityId: movedId, orgId: null }, handle)
          }
          return database.pool.query(text, values as unknown[])
        },
      } as unknown as pg.Pool
      const report = await catchUp(key, projector, { db })
      expect(hooked, 'control: the hook fired').toBe(true)
      expect(report.outcome).toBe('completed')
      expect((await roDiagramMeta(database.pool, key, movedId))!.name).toBe('Saved around the revision read')
    } finally {
      await projector.stop()
    }
  }, 180_000)

  it('QA-K4: releaseUncounted hands the row back uncounted and delayed, and never touches another cell\'s claim', async () => {
    const seam = staticDiagramCatchUpDueWorkSeam(database.pool, 'cell-qa')
    const workspace = { landscapeId: 'ls-qa-release', versionId: 'v1' }
    const slot = new Date(Date.UTC(2030, 0, 1))
    expect(await seam.enqueue(workspace, slot)).toBe(true)
    const row = async () => (await database.pool.query<{ by: string | null; attempts: number; delay: number | null; err: string | null }>(
      `SELECT claimed_by AS by, attempts, EXTRACT(EPOCH FROM (claimed_until - now()))::float AS delay, last_error AS err
         FROM maintenance_due_work WHERE job_name = $1 AND landscape_id = $2 AND version_id = $3 AND slot = $4`,
      [STATIC_DIAGRAM_CATCHUP_JOB, workspace.landscapeId, workspace.versionId, slot])).rows[0]!
    const claimAs = async (cell: string) => database.pool.query(
      `UPDATE maintenance_due_work SET claimed_by = $5, claimed_until = now() + interval '1 hour', attempts = attempts + 1
        WHERE job_name = $1 AND landscape_id = $2 AND version_id = $3 AND slot = $4`,
      [STATIC_DIAGRAM_CATCHUP_JOB, workspace.landscapeId, workspace.versionId, slot, cell])
    const claim = { job: STATIC_DIAGRAM_CATCHUP_JOB, ...workspace, slot, attempts: 1 }
    await claimAs('cell-qa')
    await seam.releaseUncounted(claim, 'yielded', 60_000)
    const released = await row()
    expect([released.by, released.attempts, released.err]).toEqual([null, 0, 'yielded'])
    expect(released.delay).toBeGreaterThan(50)
    expect(released.delay).toBeLessThan(70)
    await claimAs('cell-other')
    await seam.releaseUncounted(claim, 'late hand-back', 60_000)
    const foreign = await row()
    expect([foreign.by, foreign.attempts, foreign.err]).toEqual(['cell-other', 1, 'yielded'])
    expect(foreign.delay).toBeGreaterThan(3000)
  }, 60_000)

  it('QA-K6: a no-op page whose token-less commit YIELDS the mutex stops the run; it never passes the page', async () => {
    const { key, projector, docUrls } = await promotedWorkspace()
    const holder = await database.pool.connect()
    let page = 0
    try {
      const ids = [...docUrls.keys()]
      const failing = failingStorageFor(docUrls.get(ids[0]!)!.replace(/^automerge:/, ''))
      const outcome = await catchUp(key, projector, {
        storage: failing, resolveTimeoutMs: 300, pageSize: 1,
        onPageRead: async () => {
          page += 1
          if (page === 1) {
            await holder.query('BEGIN')
            await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [projectionMutexKey(key)])
          } else if (page === 2) {
            await holder.query('COMMIT')
          }
        },
      }).catch((error: Error) => error)
      if (page === 1) await holder.query('COMMIT')
      expect(outcome, String(outcome)).not.toBeInstanceOf(Error)
      expect([(outcome as { outcome: string }).outcome, page]).toEqual(['yielded', 1])
      expect(await catchUpState(key)).toEqual([{ after: null, done: false, failed: [] }])
    } finally {
      holder.release()
      await projector.stop()
    }
  }, 180_000)

  it('QA-K7: a page that writes announces a diagrams reset and bumps each written diagram\'s render generation and membership', async () => {
    const { key, projector, docUrls } = await promotedWorkspace()
    try {
      const report = await catchUp(key, projector)
      expect(report.written).toBe(3)
      const generation = await generationOf(key)
      const change = await database.pool.query(
        `SELECT change_kind AS kind, payload FROM read_model_change_events WHERE landscape_id = $1 AND version_id = $2 AND generation = $3`,
        [key.landscapeId, key.versionId, generation])
      expect(change.rows).toEqual([{ kind: 'reset', payload: { scope: 'diagrams' } }])
      const render = await database.pool.query<{ id: string; g: string }>(
        `SELECT diagram_id AS id, render_generation::text AS g FROM read_model_diagram_render_generations
          WHERE landscape_id = $1 AND version_id = $2 ORDER BY diagram_id`, [key.landscapeId, key.versionId])
      expect(render.rows).toEqual([...docUrls.keys()].sort().map((id) => ({ id, g: String(generation) })))
      for (const [id, url] of docUrls) {
        const doc = await docOf(url)
        const objects = await database.pool.query<{ o: string }>(
          `SELECT object_id AS o FROM ro_diagram_objects WHERE landscape_id = $1 AND version_id = $2 AND diagram_id = $3 ORDER BY object_id`,
          [key.landscapeId, key.versionId, id])
        expect(objects.rows.map((row) => row.o)).toEqual([...new Set(doc.objectIds as string[])].sort())
      }
    } finally {
      await projector.stop()
    }
  }, 180_000)

  it('QA-K8: the FIRST cut bounds what is READ: with a budget of one member, one document is read per page', async () => {
    const { key, projector, docUrls } = await promotedWorkspace()
    try {
      const documents = new Set([...docUrls.values()].map((url) => url.replace(/^automerge:/, '')))
      const loaded = new Set<string>()
      const note = (id: string | undefined) => { if (id && documents.has(id)) loaded.add(id) }
      const counting: typeof storage = Object.assign(Object.create(Object.getPrototypeOf(storage)) as typeof storage, storage, {
        loadRange: (prefix: string[]) => { note(prefix[0]); return storage.loadRange(prefix) },
        load: (k: string[]) => { note(k[0]); return storage.load(k) },
      })
      const perPage: number[] = []
      const report = await catchUp(key, projector, {
        storage: counting, memberBudget: 1,
        onPageRead: () => { perPage.push(loaded.size); loaded.clear() },
      })
      expect([report.outcome, report.pages]).toEqual(['completed', 3])
      expect(perPage).toEqual([1, 1, 1])
    } finally {
      await projector.stop()
    }
  }, 180_000)

  it('QA-K5: catchUpReadiness answers stopped once the projector stops', async () => {
    const { key, projector } = await promotedWorkspace()
    expect(projector.catchUpReadiness(key)).toBeNull()
    await projector.stop()
    expect(projector.catchUpReadiness(key)).toBe('stopped')
  }, 180_000)
})
