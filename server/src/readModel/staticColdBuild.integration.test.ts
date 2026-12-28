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
 * the static cold build — the static cold build against a real PostgreSQL and real
 * Automerge storage (`PostgresStorageAdapter`), on a performance-seeded
 * summary workspace:
 *
 *  - exit (3): on a healthy base — the seed as written, then edits of every
 *    kind projected by the REAL static projector (overlay rename, creation,
 *    connection edit, object / diagram tombstones, a new diagram through the
 *    registry head and its DiagramDoc, an existing DiagramDoc edited) — the
 *    rebuild equals `ro_*` (zero rows out of step, equal seals);
 *  - exit (3): a `name` corrupted on 10 `ro_objects` rows is detected;
 *  - exit (4): the run seals, the workspace reads `verified`, and later
 *    static publishes keep it `verified` (the recorder wired to the static
 *    writers);
 *  - a run the read model moved under is `inconclusive` and seals nothing;
 *  - the shadow never reaches the pool, and the live rows are untouched.
 *
 * Skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { readMetaUrl } from '../modelMetaUrls.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE, type PerformanceTagSnapshot } from '../performanceSeed/types.js'
import type { PerformanceWorkspaceResult } from '../performanceSeed/workspace.js'
import { createSeededWorkspaceRoot } from '../testing/seededWorkspace.js'
import { materializePerformanceReadModel, performanceWorkspaceTransportDocuments } from '../performanceSeed/readModel.js'
import { ensureReadModelSchema } from './schema.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { verifyWorkspaceIntegrity } from './projectionIntegrity.js'
import { beginReadModelProjection } from './health.js'
import { projectionMutexKey } from './projectionAuthority.js'
import {
  readOnlyStorage,
  runStaticColdBuild,
  STATIC_COLD_BUILD_TABLES,
  summarizeStaticColdBuild,
  type StaticColdBuildReport,
} from './staticColdBuild.js'
import { markStaticReadModelWorkspace } from './staticWorkspace.js'
import type { WorkspaceKey } from './projector.js'
import { ensureMaintenanceSchema } from '../maintenance/schema.js'
import { MaintenanceCoordinator } from '../maintenance/coordinator.js'
import {
  createStaticColdBuildQueue,
  STATIC_COLD_BUILD_JOB,
  staticColdBuildDueWorkSeam,
} from '../maintenance/staticColdBuildQueue.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-cold-build'

const tags = (): PerformanceTagSnapshot[] => Array.from({ length: 6 }, (_, index) => ({
  tagId: `tag-${index}`,
  value: `Tag ${index}`,
  color: '#336699',
  groupId: `group-${index % 2}`,
  groupName: `Group ${index % 2}`,
  catalogRevision: 1,
}))

type Json = Record<string, unknown>

describe.skipIf(!CONNECTION)('the static cold build rebuilds ro_* of a summary workspace from Automerge (Postgres)', () => {
  let database: IsolatedSchemaDb
  let storage: PostgresStorageAdapter
  let plan: PerformanceSeedPlan
  let seeded: PerformanceWorkspaceResult
  let run = 0
  let key: WorkspaceKey

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'staticColdBuild:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_cold_build')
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
    await database.pool.query(`CREATE TABLE IF NOT EXISTS scopes (
      kind TEXT NOT NULL, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    await ensureMaintenanceSchema(database.pool)
    storage = new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true })
    plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE,
      tags: tags(),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 7,
    })
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    run += 1
    key = { landscapeId: 'ls-cold-build', versionId: `v${run}` }
    // Fresh documents for every case: the edit cases change them, and no
    // case may inherit another's edits.
    seeded = await createSeededWorkspaceRoot(storage, plan, { modelShardSize: 200, registryShardSize: 4 })
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`,
      [key.landscapeId, key.versionId, seeded.rootUrl],
    )
    await materializePerformanceReadModel({
      db: database.pool,
      key,
      orgId: ORG,
      plan,
      diagramDocumentUrls: seeded.diagramDocumentUrls,
      staticDocumentUrls: performanceWorkspaceTransportDocuments(seeded),
    })
  }, 120_000)

  const build = (extra: Partial<Parameters<typeof runStaticColdBuild>[0]> = {}): Promise<StaticColdBuildReport> =>
    runStaticColdBuild({ db: database.pool, storage, workspace: key, ...extra })

  const rowCount = async (table: string): Promise<number> => Number((await database.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM ${table} WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )).rows[0]?.n)
  /** the seal's date, as ISO text (null when never sealed). */
  const sealedAt = async (): Promise<string | null> => (await database.pool.query<{ sealed_at: string | null }>(
    `SELECT sealed_at::text AS sealed_at FROM read_model_static_cold_builds WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )).rows[0]?.sealed_at ?? null
  /** The storage adapter with one document unreadable — a PARTIAL witness. */
  const blindTo = (hidden: string) => new Proxy(storage, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (prop === 'load') return async (k: string[]) => (k[0] === hidden ? undefined : value.call(target, k))
      if (prop === 'loadRange') return async (k: string[]) => (k[0] === hidden ? [] : value.call(target, k))
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  const describeDiffs =(report: StaticColdBuildReport) => JSON.stringify(
    { outcome: report.outcome, reason: report.reason, diffs: report.diffs, defects: report.defects.slice(0, 5) }, null, 1)

  /** The REAL static projector over a repo on the same storage, its
   * descriptors loaded from the allow-list, passes driven per document the
   * way its change listener would (`project`). */
  async function liveProjector() {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const projector = new StaticDeltaProjector(repo, database.pool)
    const internal = projector as unknown as {
      reloadDescriptors(): Promise<void>
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
      scheduleOverlayRotation(): void
    }
    // The passes are driven here, by `settle`; the rotation of the seed's v1
    // heads is not one of them. Left to its quiet timer (5 s) it saved
    // documents under a build slow enough to meet it: rightly inconclusive.
    internal.scheduleOverlayRotation = () => {}
    await internal.reloadDescriptors()
    const find = async <T>(url: string) => {
      const handle = await repo.find<T>(url as AutomergeUrl)
      await handle.whenReady()
      return handle
    }
    /** Every document whose saved revision is ahead of its projection, projected
     * again until none is (the projector's own writes can save documents). */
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
        // An overlay pass DEFERS until the ModelMeta pass has installed its
        // state, and asks for that pass through the change listener this
        // harness does not run — so the ModelMeta goes first, owed or not.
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

  it('lists every ro_* table of the schema (a table added and not here is neither rebuilt nor compared)', async () => {
    const { rows } = await database.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_name LIKE 'ro\\_%' ORDER BY table_name`,
      [database.schema],
    )
    expect(rows.map((row) => row.table_name)).toEqual([...STATIC_COLD_BUILD_TABLES].sort())
  })

  it('exit (3): on the seed as written, the rebuild equals ro_* — zero rows out of step, equal seals, sealed', async () => {
    const before = await rowCount('ro_objects')
    const report = await build()
    expect(report.outcome, describeDiffs(report)).toBe('equal')
    expect(report.rowsOutOfStep).toBe(0)
    expect(report.defects).toEqual([])
    expect(report.shadowRows.objects).toBe(TEST_PERFORMANCE_SEED_SCALE.objects)
    expect(report.shadowRows.connections).toBe(TEST_PERFORMANCE_SEED_SCALE.connections)
    expect(report.shadowRows.decisionRecords).toBe(TEST_PERFORMANCE_SEED_SCALE.decisionRecords)
    expect(report.shadowRows.diagrams).toBe(plan.diagramCount)
    expect(report.shadowDigests).toEqual(report.liveDigests)
    expect(report.sealed).toBe(true)
    // The live rows are what they were: the build wrote the shadow only.
    expect(await rowCount('ro_objects')).toBe(before)
    const integrity = await verifyWorkspaceIntegrity(database.pool, key)
    expect(integrity.outcome, integrity.summary).toBe('verified')
    expect(integrity.verdicts.map((verdict) => verdict.outcome)).toEqual(['match', 'match', 'match', 'match'])
    // The run is recorded, the defect count with it.
    const recorded = await database.pool.query<{ outcome: string; sealed: boolean; rows_out_of_step: string }>(
      `SELECT outcome, sealed, rows_out_of_step::text FROM read_model_static_cold_builds
        WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
    expect(recorded.rows).toEqual([{ outcome: 'equal', sealed: true, rows_out_of_step: '0' }])
    expect(integrity.defectCount).toBe(0)
    // a sealing run DATES its seal.
    expect(await sealedAt()).not.toBeNull()
  }, 120_000)

  it('exit (3): after edits of every kind projected by the static projector, the rebuild still equals ro_*', async () => {
    const live = await liveProjector()
    try {
      const root = await live.find<Json>(seeded.rootUrl)
      const meta = await live.find<Json>(String(root.doc()!.modelMetaUrl))
      const objectHead = await live.find<{ objects: Record<string, Json> }>(readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!)
      const connectionHead = await live.find<{ connections: Record<string, Json> }>(readMetaUrl(meta.doc() as never, 'editsConnectionShardUrl')!)
      const registryHead = await live.find<{ diagrams: Record<string, Json> }>(String(root.doc()!.registryWriteUrl))

      const renamed = plan.objectAt(3)
      const tombstoned = plan.objectAt(11)
      const parent = plan.objectAt(1)
      const connection = plan.connectionAt(5)
      const editedDiagram = plan.diagramAt(2)
      const tombstonedDiagram = plan.diagramAt(4)
      objectHead.change((doc) => {
        doc.objects[renamed.id] = JSON.parse(JSON.stringify({ ...renamed, name: 'Renamed by the overlay' }))
        doc.objects['cold-new-1'] = { id: 'cold-new-1', type: 'app', name: 'Brand new', parentId: parent.id }
      })
      connectionHead.change((doc) => {
        doc.connections[connection.id] = JSON.parse(JSON.stringify({ ...connection, label: 'Relabelled' }))
      })
      meta.change((doc) => {
        ;(doc.deletedObjectIds as string[]).push(tombstoned.id)
        ;(doc.deletedDiagramIds as string[]).push(tombstonedDiagram.id)
        ;(doc.groups as Record<string, Json>)['cold-group-0'] = {
          id: 'cold-group-0', name: 'Boundary', objectIds: [parent.id, renamed.id],
        }
      })
      const newDoc = live.repo.create<Json>({
        name: 'Created on the summary workspace', type: 'context', description: '',
        objectIds: [parent.id, 'cold-new-1'], connectionIds: [], groupIds: [],
        layouts: {}, comments: [], flows: {}, checkpoints: [],
      })
      registryHead.change((doc) => {
        doc.diagrams['cold-diagram-1'] = {
          id: 'cold-diagram-1', name: 'Created on the summary workspace', type: 'context',
          docUrl: newDoc.url, objectIds: [parent.id, 'cold-new-1'], connectionIds: [], groupIds: [],
        }
      })
      const editedUrl = String((await database.pool.query<{ url: string }>(
        `SELECT data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
        [key.landscapeId, key.versionId, editedDiagram.id],
      )).rows[0]?.url)
      const editedDoc = await live.find<Json>(editedUrl)
      editedDoc.change((doc) => {
        doc.name = 'Renamed in its DiagramDoc'
        ;(doc.objectIds as string[]).push('cold-new-1')
      })
      await live.settle()

      // Control: the edits reached the live rows.
      const objectName = async (id: string) => (await database.pool.query<{ name: string }>(
        `SELECT name FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
        [key.landscapeId, key.versionId, id])).rows[0]?.name
      expect(await objectName(renamed.id)).toBe('Renamed by the overlay')
      expect(await objectName('cold-new-1')).toBe('Brand new')
      expect(await objectName(tombstoned.id)).toBeUndefined()
      // The static ModelMeta pass's group membership (found by this build:
      // it wrote `ro_groups` and never `ro_group_objects`).
      expect((await database.pool.query<{ object_id: string }>(
        `SELECT object_id FROM ro_group_objects WHERE landscape_id = $1 AND version_id = $2 AND group_id = 'cold-group-0'
          ORDER BY object_id`, [key.landscapeId, key.versionId])).rows.map((row) => row.object_id))
        .toEqual([parent.id, renamed.id].sort())
      // ...and its change event names the members whose rows moved (their
      // effective parent), not only the group (correctness review B2).
      const { rows: events } = await database.pool.query<{ upsert_ids: string[] }>(
        `SELECT ARRAY(SELECT jsonb_array_elements_text(payload->'upsertIds')) AS upsert_ids
           FROM read_model_change_events
          WHERE landscape_id = $1 AND version_id = $2 AND change_kind = 'objects'
            AND payload->'upsertIds' ? 'cold-group-0'`, [key.landscapeId, key.versionId])
      expect(events.length, 'control: the group\'s event').toBeGreaterThan(0)
      expect(events.some((event) => event.upsert_ids.includes(parent.id) && event.upsert_ids.includes(renamed.id))).toBe(true)
      const diagramNames = (await database.pool.query<{ id: string; name: string }>(
        `SELECT id, data->>'name' AS name FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2
           AND id = ANY($3::text[])`,
        [key.landscapeId, key.versionId, ['cold-diagram-1', editedDiagram.id, tombstonedDiagram.id]])).rows
      expect(Object.fromEntries(diagramNames.map((row) => [row.id, row.name]))).toEqual({
        'cold-diagram-1': 'Created on the summary workspace',
        [editedDiagram.id]: 'Renamed in its DiagramDoc',
      })

      const report = await build()
      expect(report.outcome, describeDiffs(report)).toBe('equal')
      expect(report.rowsOutOfStep).toBe(0)
      expect(report.shadowDigests).toEqual(report.liveDigests)
      expect(report.sealed).toBe(true)
      expect((await verifyWorkspaceIntegrity(database.pool, key)).outcome).toBe('verified')
      const sealedDiagrams = report.shadowDigests.diagram!.n

      // A ModelMeta change that moves no member (a decision record) names
      // no member: only objects whose group set changed are named (round-2
      // review — naming every member turned such passes into reset/all).
      meta.change((doc) => {
        ;(doc.decisionRecords as Record<string, Json>)['cold-adr-1'] = { id: 'cold-adr-1', title: 'Unrelated', status: 'proposed' }
      })
      await live.settle()
      const { rows: latest } = await database.pool.query<{ upsert_ids: string[] | null }>(
        `SELECT ARRAY(SELECT jsonb_array_elements_text(payload->'upsertIds')) AS upsert_ids
           FROM read_model_change_events WHERE landscape_id = $1 AND version_id = $2
          ORDER BY generation DESC LIMIT 1`, [key.landscapeId, key.versionId])
      expect(latest[0]?.upsert_ids ?? []).not.toContain(renamed.id)

      // EXIT (4): a later static publish MAINTAINS the seal (recorder wired):
      // one more object enters, the workspace still reads verified, at the
      // new generation, with the new id counted.
      const sealedAt = report.generation!
      objectHead.change((doc) => {
        doc.objects['cold-new-2'] = { id: 'cold-new-2', type: 'app', name: 'After the seal' }
      })
      meta.change((doc) => {
        // A member tombstoned in an EARLIER pass: never written as a
        // membership row (correctness review B1).
        ;(doc.groups as Record<string, Json>)['cold-group-1'] = {
          id: 'cold-group-1', name: 'After the seal', objectIds: [tombstoned.id, parent.id],
        }
      })
      meta.change((doc) => { delete (doc.groups as Record<string, Json>)['cold-group-0'] })
      registryHead.change((doc) => {
        delete doc.diagrams['cold-diagram-1']
        doc.diagrams['cold-diagram-2'] = {
          id: 'cold-diagram-2', name: 'After the seal', type: 'context', docUrl: newDoc.url,
          objectIds: [], connectionIds: [], groupIds: [],
        }
      })
      await live.settle()
      // The retired-diagram removal moves the generation INSIDE its own
      // transaction (`withCarriedSeals`): the removed id leaves the seal.
      const internal = live.projector as unknown as {
        transactionOnly(descriptor: unknown, action: (tx: unknown) => Promise<void>): Promise<boolean>
        removeRetiredDiagramRows(tx: unknown, descriptor: unknown, ids: string[]): Promise<number>
      }
      let removed = 0
      await internal.transactionOnly({ ...key, orgId: ORG, documentId: 'retired-removal', kind: 'diagram', entityId: null },
        async (tx) => { removed = await internal.removeRetiredDiagramRows(tx, { ...key, orgId: ORG }, [plan.diagramAt(1).id]) })
      expect(removed, 'control: the removal removed a row').toBe(1)
      const after = await verifyWorkspaceIntegrity(database.pool, key)
      expect(after.projectedGeneration).toBeGreaterThan(sealedAt)
      expect(after.outcome, after.summary).toBe('verified')
      expect(after.verdicts.map((verdict) => [verdict.kind, verdict.outcome, verdict.expected?.g])).toEqual([
        ['object', 'match', after.projectedGeneration],
        ['connection', 'match', after.projectedGeneration],
        ['group', 'match', after.projectedGeneration],
        ['diagram', 'match', after.projectedGeneration],
      ])
      // -1 created and deleted, +2 created, -1 retired: one fewer than sealed.
      expect(after.verdicts.find((verdict) => verdict.kind === 'diagram')?.expected?.n).toBe(sealedDiagrams - 1)
      expect(after.verdicts.find((verdict) => verdict.kind === 'group')?.expected?.n).toBe(1)
      expect((await database.pool.query<{ object_id: string }>(
        `SELECT object_id FROM ro_group_objects WHERE landscape_id = $1 AND version_id = $2 AND group_id = 'cold-group-1'`,
        [key.landscapeId, key.versionId])).rows.map((row) => row.object_id)).toEqual([parent.id])
    } finally {
      await live.stop()
    }
  }, 120_000)

  it('KNOWN ORDER DEPENDENCE: a registry entry re-projected after its DiagramDoc is reported, not hidden', async () => {
    // The live plane lets the LAST pass win (`mergeRegistryMetaOverRow` over
    // a row the DiagramDoc already filled); the rule lets the DiagramDoc win.
    // A diagram id the head lists over its baseline entry, whose DiagramDoc
    // is not re-saved after, therefore differs — recorded in the measure
    // record (notCovered), and pinned here so a change of either side is seen.
    const live = await liveProjector()
    try {
      const root = await live.find<Json>(seeded.rootUrl)
      const registryHead = await live.find<{ diagrams: Record<string, Json> }>(String(root.doc()!.registryWriteUrl))
      const twin = plan.diagramAt(6)
      const twinUrl = String((await database.pool.query<{ url: string }>(
        `SELECT data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
        [key.landscapeId, key.versionId, twin.id],
      )).rows[0]?.url)
      registryHead.change((doc) => {
        doc.diagrams[twin.id] = {
          id: twin.id, name: twin.name, type: twin.type, docUrl: twinUrl,
          objectIds: twin.objectIds, connectionIds: twin.connectionIds, groupIds: [], domainId: 'domain-from-the-head',
        }
      })
      await live.settle()
      const report = await build()
      expect(report.outcome).toBe('differs')
      expect(report.diffs.map((diff) => [diff.table, diff.liveSample])).toEqual([
        ['ro_diagrams', [twin.id]], ['ro_diagram_summaries', [twin.id]],
      ])
      expect(report.sealed, 'ids agree: sealed').toBe(true)
    } finally {
      await live.stop()
    }
  }, 120_000)

  it('exit (3): a name corrupted on 10 ro_objects rows is detected, and nothing else is', async () => {
    const corrupted = Array.from({ length: 10 }, (_, index) => plan.objectAt(20 + index * 7).id)
    await database.pool.query(
      `UPDATE ro_objects SET name = name || ' (corrupted)'
        WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[])`,
      [key.landscapeId, key.versionId, corrupted],
    )
    const report = await build()
    expect(report.outcome, describeDiffs(report)).toBe('differs')
    expect(report.diffs.map((diff) => diff.table)).toEqual(['ro_objects'])
    const objects = report.diffs[0]!
    expect(objects.liveOnly).toBe(10)
    expect(objects.shadowOnly).toBe(10)
    expect(report.rowsOutOfStep).toBe(20)
    for (const sample of [...objects.liveSample, ...objects.shadowSample]) expect(corrupted).toContain(sample)
    // The seal is over ids, and no id moved: equal, and sealed.
    expect(report.shadowDigests).toEqual(report.liveDigests)
    const recorded = await database.pool.query<{ outcome: string; rows_out_of_step: string }>(
      `SELECT outcome, rows_out_of_step::text FROM read_model_static_cold_builds
        WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
    expect(recorded.rows).toEqual([{ outcome: 'differs', rows_out_of_step: '20' }])
  }, 120_000)

  it('a row the documents do not hold, and one they hold that is gone, are both reported — and nothing is sealed over ids the rows lack', async () => {
    const gone = plan.objectAt(40).id
    await database.pool.query(
      `DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
      [key.landscapeId, key.versionId, gone],
    )
    await database.pool.query(
      `INSERT INTO ro_objects (landscape_id, version_id, org_id, id, type, name, data)
       VALUES ($1, $2, $3, 'not-in-any-document', 'app', 'Phantom', '{"id":"not-in-any-document"}'::jsonb)`,
      [key.landscapeId, key.versionId, ORG],
    )
    const report = await build()
    expect(report.outcome).toBe('differs')
    const objects = report.diffs.find((diff) => diff.table === 'ro_objects')!
    expect(objects.liveSample).toEqual(['not-in-any-document'])
    expect(objects.shadowSample).toEqual([gone])
    expect(report.shadowDigests.object).not.toEqual(report.liveDigests.object)
    // NOT sealed (review N1): a seal over ids the rows do not have is carried
    // by delta and could never clear before the next run. The difference is
    // the report's, not the seal's.
    expect(report.sealed).toBe(false)
    expect((await verifyWorkspaceIntegrity(database.pool, key)).outcome).toBe('not-verifiable')
  }, 120_000)

  it('a PARTIAL witness (one base shard unreadable) is inconclusive and seals nothing', async () => {
    const { rows } = await database.pool.query<{ document_id: string }>(
      `SELECT document_id FROM read_model_static_documents
        WHERE landscape_id = $1 AND version_id = $2 AND kind = 'object-base' ORDER BY document_id LIMIT 1`,
      [key.landscapeId, key.versionId])
    const hidden = rows[0]!.document_id
    const report = await runStaticColdBuild({ db: database.pool, storage: blindTo(hidden) as never, workspace: key, resolveTimeoutMs: 1_000 })
    expect(report.documents.unreadable).toBe(1)
    expect(report.defects.map((defect) => defect.kind)).toEqual(['document-unreadable'])
    expect(report.outcome).toBe('inconclusive')
    expect(report.reason).toMatch(/witness is partial/)
    expect(report.sealed).toBe(false)
    expect((await verifyWorkspaceIntegrity(database.pool, key)).outcome).toBe('not-verifiable')
    expect(await sealedAt()).toBeNull()
  }, 120_000)

  it('the static-plane checks and alerts: an unsealed run CARRIES the date of the last seal — neither clears nor restamps it', async () => {
    expect((await build()).sealed).toBe(true)
    const sealedBefore = await sealedAt()
    expect(sealedBefore).not.toBeNull()
    const { rows } = await database.pool.query<{ document_id: string }>(
      `SELECT document_id FROM read_model_static_documents
        WHERE landscape_id = $1 AND version_id = $2 AND kind = 'object-base' ORDER BY document_id LIMIT 1`,
      [key.landscapeId, key.versionId])
    const report = await runStaticColdBuild({ db: database.pool, storage: blindTo(rows[0]!.document_id) as never, workspace: key, resolveTimeoutMs: 1_000 })
    expect(report.sealed).toBe(false)
    expect(await sealedAt()).toBe(sealedBefore)
    // …and a run that SEALS again restamps it (QA lens Q26): a date kept from
    // the first seal would age a daily-sealed workspace past the bound.
    await database.pool.query(
      `UPDATE read_model_static_cold_builds SET sealed_at = now() - interval '5 days' WHERE landscape_id = $1 AND version_id = $2`,
      [key.landscapeId, key.versionId])
    const backdated = await sealedAt()
    expect((await build()).sealed).toBe(true)
    const resealed = await sealedAt()
    expect(resealed).not.toBe(backdated)
    expect(Date.parse(resealed!)).toBeGreaterThan(Date.now() - 60_000)
  }, 120_000)

  it('a publish BEGUN between the comparison and the seal refuses the seal (inconclusive)', async () => {
    const report = await build({
      onPhase: async (phase) => {
        if (phase === 'compared') await beginReadModelProjection(database.pool, key, ORG, 'object_shard')
      },
    })
    expect(report.outcome).toBe('inconclusive')
    expect(report.reason).toMatch(/between the comparison and the seal/)
    expect(report.sealed).toBe(false)
  }, 120_000)

  it('the projection mutex held past its ceiling at the seal: inconclusive, not thrown, nothing sealed', async () => {
    const holder = await database.pool.connect()
    try {
      const report = await build({
        onPhase: async (phase) => {
          if (phase !== 'compared') return
          await holder.query('BEGIN')
          await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [projectionMutexKey(key)])
        },
      })
      expect(report.outcome).toBe('inconclusive')
      expect(report.reason).toMatch(/mutex/)
      expect(report.sealed).toBe(false)
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      holder.release()
    }
    expect((await verifyWorkspaceIntegrity(database.pool, key)).outcome).toBe('not-verifiable')
  }, 120_000)

  it('a DiagramDoc absent from storage is a DEFECT, not a partial witness: the run concludes (differs), sealed on agreeing ids', async () => {
    const hiddenUrl = String((await database.pool.query<{ url: string }>(
      `SELECT data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
      [key.landscapeId, key.versionId, plan.diagramAt(3).id])).rows[0]?.url)
    const hidden = hiddenUrl.replace(/^automerge:/, '')
    const blind = new Proxy(storage, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (prop === 'load') return async (k: string[]) => (k[0] === hidden ? undefined : value.call(target, k))
        if (prop === 'loadRange') return async (k: string[]) => (k[0] === hidden ? [] : value.call(target, k))
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const report = await runStaticColdBuild({ db: database.pool, storage: blind as never, workspace: key, resolveTimeoutMs: 1_000 })
    expect(report.documents.unreadable).toBe(0)
    expect(report.documents.diagramDocsUnreadable).toBe(1)
    expect(report.defects).toEqual([{ kind: 'document-unreadable', source: 'diagram', url: hiddenUrl }])
    expect(report.outcome, describeDiffs(report)).toBe('differs')
    // The row keeps the document's fields live; the rule, with no document,
    // has the registry entry only — reported, for that diagram.
    expect(report.diffs.find((diff) => diff.table === 'ro_diagrams')?.liveSample).toEqual([plan.diagramAt(3).id])
    expect(report.sealed).toBe(true)
  }, 120_000)

  it('the witness never writes Automerge: its storage refuses every write', async () => {
    const refusals = { count: 0 }
    const guarded = readOnlyStorage(storage, refusals)
    await expect(guarded.save(['x', 'snapshot', 'y'], new Uint8Array([1]))).rejects.toThrow(/refused/)
    await expect(guarded.remove(['x', 'snapshot', 'y'])).rejects.toThrow(/refused/)
    await expect(guarded.removeRange(['x'])).rejects.toThrow(/refused/)
    expect(refusals.count, 'every refusal is counted (a run with any is inconclusive)').toBe(3)
    const report = await build({ record: false, seal: false })
    expect(report.outcome, 'control: every document read through it').toBe('equal')
  }, 120_000)

  it('a run the read model moved under is inconclusive and seals nothing', async () => {
    const live = await liveProjector()
    try {
      const root = await live.find<Json>(seeded.rootUrl)
      const meta = await live.find<Json>(String(root.doc()!.modelMetaUrl))
      const objectHead = await live.find<{ objects: Record<string, Json> }>(readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!)
      const report = await build({
        onPhase: async (phase) => {
          if (phase !== 'shadow-built') return
          objectHead.change((doc) => { doc.objects['cold-race-1'] = { id: 'cold-race-1', type: 'app', name: 'During the build' } })
          await live.settle()
        },
      })
      expect(report.outcome).toBe('inconclusive')
      expect(report.reason).toMatch(/moved during the build/)
      expect(report.sealed).toBe(false)
      expect((await verifyWorkspaceIntegrity(database.pool, key)).outcome).toBe('not-verifiable')
    } finally {
      await live.stop()
    }
  }, 120_000)

  it('an unprojected saved revision at the start makes the run inconclusive; a queue row no projector can consume does not', async () => {
    // a queue row for a document OFF the allow-list (a write that
    // raced the static reaper's page) is never projected; it must not read
    // the plane as moving for ever.
    await database.pool.query(
      `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision)
       VALUES ($1, $2, 'owed-document-off-the-allow-list', 2, 1)`,
      [key.landscapeId, key.versionId],
    )
    expect((await build()).outcome, 'an unconsumable queue row is not owed work').toBe('equal')
    const { rows } = await database.pool.query<{ document_id: string }>(
      `SELECT document_id FROM read_model_static_documents
        WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`, [key.landscapeId, key.versionId])
    await database.pool.query(
      `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision)
       VALUES ($1, $2, $3, 2, 1)
       ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE SET revision = read_model_static_document_queue.projected_revision + 1`,
      [key.landscapeId, key.versionId, rows[0]!.document_id],
    )
    const report = await build()
    expect(report.outcome).toBe('inconclusive')
    expect(report.reason).toMatch(/not yet projected at the start/)
    expect(report.sealed).toBe(false)
  }, 120_000)

  it('is not applicable to an ordinary workspace or to a sparse draft', async () => {
    const ordinary = await runStaticColdBuild({
      db: database.pool, storage, workspace: { landscapeId: 'ls-cold-build', versionId: 'ordinary' },
    })
    expect(ordinary.outcome).toBe('not-applicable')
    const draft = { landscapeId: 'ls-cold-build', versionId: `draft-${run}` }
    await database.pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`,
      [draft.landscapeId, draft.versionId, seeded.rootUrl])
    await markStaticReadModelWorkspace(database.pool, draft, 'sparse-draft', [], key.versionId)
    const sparse = await runStaticColdBuild({ db: database.pool, storage, workspace: draft })
    expect(sparse.outcome).toBe('not-applicable')
    expect(sparse.reason).toMatch(/sparse draft/)
  }, 60_000)

  it('runs as a QUEUED job: claimed from the due-work queue, run through the coordinator, completed once per slot', async () => {
    const coordinator = new MaintenanceCoordinator(database.pool, 'cold-build-test', undefined, true)
    const runs: string[] = []
    const queue = createStaticColdBuildQueue({
      queue: staticColdBuildDueWorkSeam(database.pool, 'cell-test'),
      killSwitch: () => true,
      // Every other workspace of this file is already a finished case: only
      // this one is the queue's to claim.
      windowCap: 50,
      log: () => undefined,
      run: async (workspace) => {
        runs.push(workspace.versionId)
        const outcome = await coordinator.run(STATIC_COLD_BUILD_JOB,
          () => runStaticColdBuild({ db: database.pool, storage, workspace }), { workspace })
        if (outcome.status !== 'completed') return { ran: false, reason: outcome.status }
        return { ran: true, outcome: outcome.value.outcome, summary: summarizeStaticColdBuild(outcome.value) }
      },
    })
    // A cell that does not own the workspace claims and hands it back, four
    // times: no attempt is counted, so the owner's claim still RUNS.
    const notOwner = createStaticColdBuildQueue({
      queue: staticColdBuildDueWorkSeam(database.pool, 'cell-elsewhere'),
      killSwitch: () => true, windowCap: 50, owns: () => false, log: () => undefined,
      run: async () => { throw new Error('a non-owner must not run') },
    })
    for (let tick = 0; tick < 4; tick += 1) await notOwner.tick()
    const attempts = await database.pool.query<{ attempts: number }>(
      `SELECT attempts FROM maintenance_due_work WHERE job_name = $1 AND landscape_id = $2 AND version_id = $3`,
      [STATIC_COLD_BUILD_JOB, key.landscapeId, key.versionId])
    expect(attempts.rows).toEqual([{ attempts: 0 }])
    const first = await queue.tick()
    expect(runs).toContain(key.versionId)
    expect(first.units.find((unit) => unit.versionId === key.versionId)).toMatchObject({ status: 'built', outcome: 'equal' })
    const row = await database.pool.query<{ completed: boolean; claimed_by: string | null }>(
      `SELECT completed_at IS NOT NULL AS completed, claimed_by FROM maintenance_due_work
        WHERE job_name = $1 AND landscape_id = $2 AND version_id = $3`,
      [STATIC_COLD_BUILD_JOB, key.landscapeId, key.versionId])
    expect(row.rows).toEqual([{ completed: true, claimed_by: null }])
    // The coordinator's status row is the WORKSPACE's (keyed run).
    const status = await database.pool.query<{ status: string }>(
      `SELECT status FROM maintenance_job_status WHERE job_name = $1 AND landscape_id = $2 AND version_id = $3`,
      [STATIC_COLD_BUILD_JOB, key.landscapeId, key.versionId])
    expect(status.rows).toEqual([{ status: 'completed' }])
    // Same slot: proposed again, not claimed again.
    runs.length = 0
    const second = await queue.tick()
    expect(runs).not.toContain(key.versionId)
    expect(second.units.find((unit) => unit.versionId === key.versionId)).toBeUndefined()
    await coordinator.drain()
  }, 300_000)

  it('the shadow session never returns to the pool', async () => {
    await build({ record: false, seal: false })
    // Every connection the pool can hand out resolves ro_objects to the LIVE
    // table: none carries the shadow's temporary tables.
    const clients = await Promise.all(Array.from({ length: 5 }, () => database.pool.connect()))
    try {
      for (const client of clients) {
        const { rows } = await client.query<{ temp: string | null }>(`SELECT to_regclass('pg_temp.ro_objects')::text AS temp`)
        expect(rows[0]?.temp).toBeNull()
      }
    } finally {
      for (const client of clients) client.release()
    }
  }, 120_000)
})
