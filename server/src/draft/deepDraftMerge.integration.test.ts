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
 * the deep-draft merge — merging a DEEP draft into its summary parent, against a real
 * PostgreSQL and real Automerge storage, both workspaces projected by the REAL
 * static projector:
 *
 *  - exit (1): the merge writes the parent's overlays, ModelMeta and registry
 *    (an inbox the server folds), and NOT ONE BYTE of its baseline shards; it
 *    takes the parent's snapshot BEFORE writing, and that snapshot, once
 *    published, holds the parent's pre-merge state;
 *  - exit (2): a field both sides changed is a conflict the merge refuses
 *    until resolved, writing nothing; resolved, it applies the choice;
 *  - Paul's edit of the parent made WHILE the merge runs survives it;
 *  - a merge retried after it succeeded, or after a crash between the
 *    snapshot and the apply, re-uses the one snapshot;
 *  - a draft still being prepared, or not yet projected, is refused (retryable).
 *
 * `../db.js` is mocked to the isolated pool: `applyMerge` and
 * `computeDraftChanges` read `pool` directly. Skips without TEST_DATABASE_URL.
 */

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE, type PerformanceTagSnapshot } from '../performanceSeed/types.js'
import type { PerformanceWorkspaceResult } from '../performanceSeed/workspace.js'
import type { WorkspaceKey } from '../readModel/projector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-deep-merge'
const LANDSCAPE = 'ls-deep-merge'

type Json = Record<string, unknown>

const tags = (): PerformanceTagSnapshot[] => Array.from({ length: 6 }, (_, index) => ({
  tagId: `tag-${index}`, value: `Tag ${index}`, color: '#336699',
  groupId: `group-${index % 2}`, groupName: `Group ${index % 2}`, catalogRevision: 1,
}))

describe.skipIf(!CONNECTION)('merging a deep draft into its summary parent (Postgres)', () => {
  let database: IsolatedSchemaDb
  let pool: pg.Pool
  let storageModule: typeof import('../automergeStorage.js')
  let storage: InstanceType<typeof import('../automergeStorage.js').PostgresStorageAdapter>
  let plan: PerformanceSeedPlan
  let seeded: PerformanceWorkspaceResult
  let parent: WorkspaceKey
  let run = 0
  let applyMergeModule: typeof import('./applyMerge.js')
  let changesModule: typeof import('./changes.js')
  let versionCopy: typeof import('../readModel/versionCopy.js')
  let projectorModule: typeof import('../readModel/staticDeltaProjector.js')
  let metaUrls: typeof import('../modelMetaUrls.js')
  let docScope: typeof import('../rbac/docScope.js')
  let bootstrapScope: typeof import('../bootstrapScope.js')
  let mergeKey: typeof import('./merge.js')

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'deepDraftMerge:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'deep_draft_merge')
    pool = database.pool
    // Partial: the storage adapter imports `withDbRetry` from the same module.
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
    await (await import('../readModel/versionCopySchema.js')).ensureVersionCopyStorageTrigger(pool)
    await (await import('../maintenance/schema.js')).ensureMaintenanceSchema(pool)
    storageModule = await import('../automergeStorage.js')
    storage = new storageModule.PostgresStorageAdapter({ db: pool, trackStaticReadModel: true })
    applyMergeModule = await import('./applyMerge.js')
    changesModule = await import('./changes.js')
    versionCopy = await import('../readModel/versionCopy.js')
    projectorModule = await import('../readModel/staticDeltaProjector.js')
    metaUrls = await import('../modelMetaUrls.js')
    docScope = await import('../rbac/docScope.js')
    bootstrapScope = await import('../bootstrapScope.js')
    mergeKey = await import('./merge.js')
    plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE,
      tags: tags(),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 9,
    })
  }, 120_000)

  afterAll(async () => {
    await database?.teardown()
    vi.doUnmock('../db.js')
    vi.resetModules()
  })

  beforeEach(async () => {
    run += 1
    parent = { landscapeId: `${LANDSCAPE}-${run}`, versionId: `parent-${run}` }
    const workspace = await import('../performanceSeed/workspace.js')
    const readModel = await import('../performanceSeed/readModel.js')
    seeded = await workspace.createPerformanceWorkspaceRoot(storage, plan, { modelShardSize: 200, registryShardSize: 4 })
    await pool.query(`INSERT INTO landscapes (id, default_version_id, org_id) VALUES ($1, $2, $3)`,
      [parent.landscapeId, parent.versionId, ORG])
    await pool.query(`INSERT INTO versions (id, landscape_id, root_url) VALUES ($1, $2, $3)`,
      [parent.versionId, parent.landscapeId, seeded.rootUrl])
    await readModel.materializePerformanceReadModel({
      db: pool, key: parent, orgId: ORG, plan,
      diagramDocumentUrls: seeded.diagramDocumentUrls,
      staticDocumentUrls: readModel.performanceWorkspaceTransportDocuments(seeded),
    })
  }, 120_000)

  /** A repo + the real static projector of `key`, and a `settle` that
   * projects every owed revision (ModelMeta first), as the live projector does. */
  async function liveProjector(key: WorkspaceKey) {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const projector = new projectorModule.StaticDeltaProjector(repo, pool)
    const internal = projector as unknown as {
      reloadDescriptors(): Promise<void>
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }
    const find = async <T>(url: string) => {
      const handle = await repo.find<T>(url as AutomergeUrl)
      await handle.whenReady()
      return handle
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
          const handle = await find<unknown>(`automerge:${row.document_id}`)
          await internal.project({
            ...key, documentId: row.document_id, kind: row.kind, entityId: row.entity_id, orgId: ORG,
          }, handle)
        }
      }
      throw new Error('the static projector did not settle in 12 rounds')
    }
    const stop = async () => {
      await projector.stop()
      await repo.shutdown().catch(() => undefined)
    }
    return { repo, find, settle, stop }
  }

  const rootOf = async (key: WorkspaceKey) => String((await pool.query<{ root_url: string }>(
    'SELECT root_url FROM versions WHERE id = $1', [key.versionId])).rows[0]!.root_url)

  const rowOf = async (table: string, key: WorkspaceKey, id: string) => (await pool.query<{ data: Json }>(
    `SELECT data FROM ${table} WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
    [key.landscapeId, key.versionId, id])).rows[0]?.data

  /** Every chunk of the parent's BASELINE documents — base object,
   * connection and decision shards, and the frozen registry shards. */
  const baselineBytes = async () => {
    const ids = [
      ...seeded.objectShardUrls, ...seeded.connectionShardUrls, ...seeded.decisionRecordShardUrls,
      ...seeded.registryShardUrls.filter((url) => url !== seeded.registryWriteUrl),
    ].filter((url) => url !== seeded.objectOverlayUrl && url !== seeded.connectionOverlayUrl)
      .map((url) => url.replace('automerge:', ''))
    expect(ids.length).toBeGreaterThan(3)
    const { rows } = await pool.query<{ key: string; digest: string }>(
      `SELECT key, md5(data) AS digest FROM automerge_storage WHERE split_part(key, '/', 1) = ANY($1::text[]) ORDER BY key`,
      [ids])
    expect(rows.length).toBeGreaterThanOrEqual(ids.length)
    return rows.map((row) => `${row.key}=${row.digest}`)
  }

  /** The deep draft, requested and published by the copy job. */
  async function publishedDeepDraft(): Promise<WorkspaceKey> {
    const requested = await versionCopy.requestVersionCopy(pool, {
      landscapeId: parent.landscapeId, sourceVersionId: parent.versionId, label: 'Marie deep draft', mode: 'draft',
    })
    expect(requested?.kind).toBe('draft')
    const draft = { landscapeId: parent.landscapeId, versionId: requested!.versionId }
    const report = await versionCopy.runVersionCopy({ db: pool, storage, workspace: draft })
    expect(report.outcome).toBe('published')
    return draft
  }

  const snapshotRequests: string[] = []
  const requestSnapshot = async (input: { landscapeId: string; sourceVersionId: string; label: string; versionId: string }) => {
    snapshotRequests.push(input.versionId)
    const requested = await versionCopy.requestVersionCopy(pool, {
      landscapeId: input.landscapeId, sourceVersionId: input.sourceVersionId, label: input.label, mode: 'version',
      versionId: input.versionId,
    })
    return requested ? { id: requested.versionId } : null
  }

  it('exit (1)+(2): overlays, ModelMeta and an inbox written — never the baseline; snapshot first; conflicts gated, then arbitrated; Paul’s concurrent edit kept', async () => {
    // Two groups the parent has BEFORE the draft: the inline base must hold them.
    const before = await liveProjector(parent)
    try {
      const root = await before.find<Json>(seeded.rootUrl)
      const meta = await before.find<Json>(String(root.doc()!.modelMetaUrl))
      meta.change((doc) => {
        const groups = doc.groups as Record<string, Json>
        groups['pre-group-a'] = { id: 'pre-group-a', name: 'Pre A' }
        groups['pre-group-b'] = { id: 'pre-group-b', name: 'Pre B' }
      })
      await before.settle()
    } finally {
      await before.stop()
    }
    const domain = plan.domains()[0]!
    const draft = await publishedDeepDraft()
    const manifest = (await pool.query<{ m: Json }>('SELECT base_manifest AS m FROM versions WHERE id = $1', [draft.versionId])).rows[0]!.m
    expect(manifest.mode).toBe('deep-static')
    // The publication recorded the inline base (exit 1's precondition): the
    // source ModelMeta's groups and domains AT THE REQUEST.
    const baseInline = manifest.baseInline as { groups: Json; domains: Json; tagSnapshots: Json }
    expect(Object.keys(baseInline.groups).sort()).toEqual(['pre-group-a', 'pre-group-b'])
    expect(Object.keys(baseInline.domains)).toContain(domain.id)
    expect(baseInline.tagSnapshots).toEqual(expect.any(Object))

    const renamed = plan.objectAt(3)
    const both = plan.objectAt(5)
    const deleted = plan.objectAt(7)
    const paulOnly = plan.objectAt(9)
    const paulDuring = plan.objectAt(13)
    const editedDiagram = plan.diagramAt(2)
    const deletedDiagram = plan.diagramAt(3)
    const draftGroup = 'group-marie-1'
    let paulHeadUrl: string | undefined
    const connection = plan.connectionAt(4)
    const decision = plan.decisionRecordAt(2)

    // ── MARIE edits the deep draft (every kind), projected by its projector.
    const marie = await liveProjector(draft)
    try {
      const root = await marie.find<Json>(await rootOf(draft))
      const meta = await marie.find<Json>(String(root.doc()!.modelMetaUrl))
      const head = await marie.find<{ objects: Record<string, Json> }>(metaUrls.readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!)
      head.change((doc) => {
        doc.objects[renamed.id] = JSON.parse(JSON.stringify({ ...renamed, name: 'Renamed by Marie' }))
        doc.objects[both.id] = JSON.parse(JSON.stringify({ ...both, name: 'Both: Marie' }))
        doc.objects['marie-new-object'] = { id: 'marie-new-object', type: 'app', name: 'Created by Marie' }
        // More than a segment's worth, so the merge's overlay write spans
        // several segments and the parent's head of the moment is no longer
        // its head afterwards (the e2e defect: a write left in a head the
        // same merge retired was never projected).
        for (let index = 0; index < 70; index += 1) {
          doc.objects[`marie-bulk-${index}`] = { id: `marie-bulk-${index}`, type: 'app', name: `Bulk ${index} by Marie` }
        }
      })
      meta.change((doc) => {
        ;(doc.deletedObjectIds as string[]).push(deleted.id)
        ;(doc.deletedDiagramIds as string[]).push(deletedDiagram.id)
        ;(doc.groups as Record<string, Json>)[draftGroup] = { id: draftGroup, name: 'Marie group' }
        // Groups and a domain that EXISTED at the request: edited, deleted.
        ;((doc.groups as Record<string, Json>)['pre-group-a'] as Json).name = 'Pre A by Marie'
        delete (doc.groups as Record<string, Json>)['pre-group-b']
        ;((doc.domains as Record<string, Json>)[domain.id] as Json).name = 'Domain by Marie'
        // A decision record of the baseline, overridden inline.
        if (!doc.decisionRecords) doc.decisionRecords = {}
        ;(doc.decisionRecords as Record<string, Json>)[decision.id] = JSON.parse(JSON.stringify({ ...decision, title: 'Decision by Marie' }))
      })
      const connectionHead = await marie.find<{ connections: Record<string, Json> }>(metaUrls.readMetaUrl(meta.doc() as never, 'editsConnectionShardUrl')!)
      connectionHead.change((doc) => {
        doc.connections[connection.id] = JSON.parse(JSON.stringify({ ...connection, label: 'Connection by Marie' }))
      })
      // A DiagramDoc of the draft (lazy until forked), renamed and moved.
      const editedUrl = String((await rowOf('ro_diagrams', draft, editedDiagram.id))!.docUrl)
      await versionCopy.ensureVersionCopyDiagram(marie.repo, pool, draft, editedUrl)
      const editedDoc = await marie.find<Json>(editedUrl)
      editedDoc.change((doc) => {
        doc.name = 'Diagram renamed by Marie'
        if (!doc.layouts) doc.layouts = {}
        ;(doc.layouts as Record<string, Json>)['marie-layout'] = { x: 10, y: 20 }
      })
      // A new diagram, through the draft's registry head.
      const newDoc = marie.repo.create<Json>({
        name: 'Diagram created by Marie', type: 'context', description: '', objectIds: [], connectionIds: [], groupIds: [],
        layouts: {}, comments: {}, flows: {}, checkpoints: [],
      })
      await newDoc.whenReady()
      await marie.repo.flush([newDoc.documentId])
      const registryHead = await marie.find<{ diagrams: Record<string, Json> }>(String(root.doc()!.registryWriteUrl))
      registryHead.change((doc) => {
        doc.diagrams['marie-diagram'] = {
          id: 'marie-diagram', name: 'Diagram created by Marie', type: 'context', docUrl: newDoc.url,
          objectIds: [], connectionIds: [], groupIds: [],
        }
      })
      await marie.settle()
    } finally {
      await marie.stop()
    }
    // Control: the draft's rows moved, and its projector captured the bases.
    expect((await rowOf('ro_objects', draft, renamed.id))?.name).toBe('Renamed by Marie')
    expect((await rowOf('ro_diagrams', draft, 'marie-diagram'))?.name).toBe('Diagram created by Marie')
    const captured = (await pool.query<{ kind: string; id: string; existed: boolean }>(
      `SELECT entity_kind AS kind, entity_id AS id, existed FROM draft_sparse_base_entities WHERE draft_version_id = $1`,
      [draft.versionId])).rows
    expect(captured).toEqual(expect.arrayContaining([
      { kind: 'object', id: renamed.id, existed: true },
      { kind: 'object', id: 'marie-new-object', existed: false },
      { kind: 'object', id: deleted.id, existed: true },
      { kind: 'diagram', id: 'marie-diagram', existed: false },
      { kind: 'diagram', id: deletedDiagram.id, existed: true },
      { kind: 'diagram', id: editedDiagram.id, existed: true },
    ]))
    // The PARENT captured nothing for a deep draft (only a sparse child would).
    expect(captured.some((row) => row.id === paulOnly.id)).toBe(false)

    // ── PAUL edits the parent before the merge: one object of his own, and
    // one object Marie also changed (the conflict).
    const paul = await liveProjector(parent)
    try {
      const root = await paul.find<Json>(seeded.rootUrl)
      const meta = await paul.find<Json>(String(root.doc()!.modelMetaUrl))
      const head = await paul.find<{ objects: Record<string, Json>; writeBatchIds?: string[] }>(metaUrls.readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!)
      paulHeadUrl = head.url
      head.change((doc) => {
        doc.objects[paulOnly.id] = JSON.parse(JSON.stringify({ ...paulOnly, name: 'Renamed by Paul' }))
        doc.objects[both.id] = JSON.parse(JSON.stringify({ ...both, name: 'Both: Paul' }))
        // As a protocol-v2 client writes: its batch declared in the head, and
        // acknowledged by the projection below. The merge then writes into
        // this head AND retires it (its 70 creations span new segments).
        if (!doc.writeBatchIds) doc.writeBatchIds = []
        doc.writeBatchIds.push(`paul-batch-${run}`)
      })
      // And a group of his own, inline in the parent's ModelMeta: absent from
      // the draft's base AND from the draft, so not a change of the draft.
      meta.change((doc) => { ;(doc.groups as Record<string, Json>)['paul-group'] = { id: 'paul-group', name: 'Paul group' } })
      await paul.settle()
    } finally {
      await paul.stop()
    }

    // The PARENT's writes captured nothing for its deep draft (only a sparse
    // child would) — asked AFTER Paul's edits were projected.
    expect((await pool.query(
      `SELECT 1 FROM draft_sparse_base_entities WHERE draft_version_id = $1 AND entity_id = ANY($2::text[])`,
      [draft.versionId, [paulOnly.id, 'paul-group']])).rows).toEqual([])

    // ── The REVIEW (Changes) of the deep draft.
    const mergeRepo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    new docScope.WorkspaceDocIndex(mergeRepo, pool)
    try {
      const review = await changesModule.computeDraftChanges(mergeRepo, draft.landscapeId, draft.versionId)
      expect(review).not.toBeNull()
      const changeKeys = review!.changes.map((change) => `${change.kind}:${change.collection}:${change.id}`)
      expect(changeKeys).toEqual(expect.arrayContaining([
        `updated:object:${renamed.id}`, `updated:object:${both.id}`, 'created:object:marie-new-object',
        `deleted:object:${deleted.id}`, 'created:diagram:marie-diagram', `deleted:diagram:${deletedDiagram.id}`,
        `updated:diagram:${editedDiagram.id}`, `created:group:${draftGroup}`,
      ]))
      // Every diagram that listed Marie's deleted object is a change of the
      // draft (its composition lost it): its base was captured BEFORE the
      // tombstone pass rewrote its row (lens N1).
      const holding = (await pool.query<{ diagram_id: string }>(
        `SELECT DISTINCT diagram_id FROM ro_diagram_objects WHERE landscape_id = $1 AND version_id = $2 AND object_id = $3`,
        [parent.landscapeId, parent.versionId, deleted.id])).rows.map((row) => row.diagram_id)
      expect(holding.length).toBeGreaterThan(0)
      for (const id of holding.filter((id) => id !== deletedDiagram.id)) expect(changeKeys).toContain(`updated:diagram:${id}`)
      // Paul's own edits are NOT draft changes.
      expect(changeKeys.some((key) => key.endsWith(paulOnly.id))).toBe(false)
      expect(changeKeys.some((key) => key.endsWith('paul-group'))).toBe(false)
      expect(review!.conflicts.map((conflict) => `${conflict.kind}:${conflict.collection}:${conflict.id}`))
        .toEqual([`update/update:object:${both.id}`])

      // ── The merge, unresolved: refused with the conflict, NOTHING written.
      const baselineBefore = await baselineBytes()
      const parentChunksBefore = Number((await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM automerge_storage s JOIN automerge_document_workspace w
            ON w.document_id = split_part(s.key, '/', 1) WHERE w.version_id = $1`, [parent.versionId])).rows[0]!.n)
      const refused = await applyMergeModule.applyMerge(mergeRepo, draft.landscapeId, draft.versionId, {}, { requestSnapshot })
      expect(refused).toMatchObject({ ok: false })
      expect((refused as { conflicts: Array<{ id: string }> }).conflicts.map((conflict) => conflict.id)).toEqual([both.id])
      expect(snapshotRequests).toEqual([])
      expect(Number((await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM automerge_storage s JOIN automerge_document_workspace w
            ON w.document_id = split_part(s.key, '/', 1) WHERE w.version_id = $1`, [parent.versionId])).rows[0]!.n))
        .toBe(parentChunksBefore)

      // ── The draft's slot leaves while the merge reads. Refused, and
      // no snapshot was asked for.
      const keyed = { [mergeKey.conflictKey({ collection: 'object', id: both.id })]: 'draft' as const }
      const mergeAsSlotLeaves = async (asks: number) => {
        const uninstall = (await import('../bootstrapScope.js')).installBootstrapOwnership({
          required: () => true,
          current: () => ({
            enabled: true, owns: () => true, fencingToken: () => '7',
            ownsPartition: (key) => key.versionId !== draft.versionId || asks-- > 0,
          }),
        })
        try { return await applyMergeModule.applyMerge(mergeRepo, draft.landscapeId, draft.versionId, keyed, { requestSnapshot }) } finally { uninstall() }
      }
      await expect(mergeAsSlotLeaves(1)).rejects.toMatchObject({ name: 'WriteAuthorityLostError', workspace: draft, kept: undefined })
      expect(snapshotRequests).toEqual([])

      // ── Resolved for the DRAFT, with PAUL editing the parent while the merge
      // runs (in the window between its snapshot and its writes).
      const resolutions = { [mergeKey.conflictKey({ collection: 'object', id: both.id })]: 'draft' as const }
      let paulEditedDuring = false
      const outcome = await applyMergeModule.applyMerge(mergeRepo, draft.landscapeId, draft.versionId, resolutions, {
        requestSnapshot: async (input) => {
          const result = await requestSnapshot(input)
          const root = (await mergeRepo.find<Json>(seeded.rootUrl as AutomergeUrl)).doc()!
          const meta = await mergeRepo.find<Json>(String(root.modelMetaUrl) as AutomergeUrl)
          const head = await mergeRepo.find<{ objects: Record<string, Json>; writeBatchIds?: string[] }>(
            metaUrls.readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')! as AutomergeUrl)
          head.change((doc) => {
            doc.objects[paulDuring.id] = JSON.parse(JSON.stringify({ ...paulDuring, name: 'Renamed by Paul DURING the merge' }))
            // As a protocol-v2 client: its batch declared with its write, so
            // the head the merge's segments retire still forwards it.
            doc.writeBatchIds!.push(`paul-during-${run}`)
          })
          await mergeRepo.flush([head.documentId])
          paulEditedDuring = true
          return result
        },
      })
      expect(paulEditedDuring).toBe(true)
      expect(outcome).toMatchObject({ ok: true })
      const snapshotId = (outcome as { versionId: string }).versionId
      expect(snapshotRequests).toEqual([snapshotId])
      expect((await pool.query('SELECT kind, status, parent_version_id FROM versions WHERE id = $1', [snapshotId])).rows[0])
        .toEqual({ kind: 'version', status: 'preparing', parent_version_id: parent.versionId })
      expect((await pool.query('SELECT status FROM versions WHERE id = $1', [draft.versionId])).rows[0]).toEqual({ status: 'merged' })

      // NOT ONE BYTE of the baseline moved.
      expect(await baselineBytes()).toEqual(baselineBefore)
      // The parent's ModelMeta carries the tombstones and the merge's inbox.
      const parentRoot = (await mergeRepo.find<Json>(seeded.rootUrl as AutomergeUrl)).doc()!
      const parentMeta = metaUrls.withMetaUrlView((await mergeRepo.find<Json>(String(parentRoot.modelMetaUrl) as AutomergeUrl)).doc()!) as Json
      expect(parentMeta.deletedObjectIds).toContain(deleted.id)
      expect(parentMeta.deletedDiagramIds).toContain(deletedDiagram.id)
      const inboxes = (parentMeta.registryInboxUrls as string[]) ?? []
      expect(inboxes).toHaveLength(1)
      const inbox = (await mergeRepo.find<{ diagrams: Record<string, Json>; registryInbox: number }>(inboxes[0] as AutomergeUrl)).doc()!
      expect(inbox.registryInbox).toBe(1)
      // The created diagram, and the updated one's stub (its head must not
      // write the old name back — lens B2).
      // (Diagrams that listed Marie's deleted object are updated too: their
      // composition lost it.)
      expect(Object.keys(inbox.diagrams)).toEqual(expect.arrayContaining([editedDiagram.id, 'marie-diagram']))
      const reviewedDiagrams = new Set(review!.changes.filter((change) => change.collection === 'diagram').map((change) => change.id))
      expect(Object.keys(inbox.diagrams).filter((id) => !reviewedDiagrams.has(id))).toEqual([])
      expect(inbox.diagrams[editedDiagram.id]!.name).toBe('Diagram renamed by Marie')
      // The domain, inline in the parent's ModelMeta.
      expect(((parentMeta.domains as Record<string, Json>)[domain.id] as Json).name).toBe('Domain by Marie')
      // One declared batch PER SEGMENT the merge wrote: a batch
      // acknowledged by one segment's pass must not silence another's.
      const mergeBatches: string[] = []
      for (const url of metaUrls.readMetaUrls(parentMeta as never, 'editsObjectShardUrls') ?? []) {
        const segment = (await mergeRepo.find<{ writeBatchIds?: string[] }>(String(url) as AutomergeUrl)).doc()!
        mergeBatches.push(...(segment.writeBatchIds ?? []).filter((id) => id.startsWith('draft-merge-')))
      }
      expect(mergeBatches.length).toBeGreaterThan(1)
      expect(new Set(mergeBatches).size).toBe(mergeBatches.length)
      // ...and NOT the head Paul's client writes: the merge wrote nothing into
      // it (measured on the e2e: a head this merge wrote and then retired
      // forwarded Paul's concurrent values and held his later edits).
      const paulHead = (await mergeRepo.find<{ objects: Record<string, Json>; writeBatchIds?: string[] }>(paulHeadUrl! as AutomergeUrl)).doc()!
      expect((paulHead.writeBatchIds ?? []).filter((id) => id.startsWith('draft-merge-'))).toEqual([])
      expect(paulHead.objects[renamed.id]).toBeUndefined()

      // A RETRY after the apply and before `merged` (a crash there), before
      // the parent projected anything: the inbox the first attempt declared
      // is found, and no second entry or copy is written.
      await pool.query(`UPDATE versions SET status = 'active' WHERE id = $1`, [draft.versionId])
      const owed = (await pool.query<{ document_id: string; projected: string }>(
        `SELECT document_id, projected_revision::text AS projected FROM read_model_static_document_queue
          WHERE landscape_id = $1 AND version_id = $2`, [parent.landscapeId, parent.versionId])).rows
      await pool.query(`UPDATE read_model_static_document_queue SET projected_revision = revision
        WHERE landscape_id = $1 AND version_id = $2`, [parent.landscapeId, parent.versionId])
      // The slot leaves during the snapshot. The answer says what was
      // kept, and the draft stays to be merged.
      await expect(mergeAsSlotLeaves(2)).rejects.toMatchObject({
        name: 'WriteAuthorityLostError', workspace: draft, kept: expect.stringContaining('snapshot'),
      })
      expect((await pool.query(`SELECT status FROM versions WHERE id = $1`, [draft.versionId])).rows[0].status).toBe('active')
      const retried = await applyMergeModule.applyMerge(mergeRepo, draft.landscapeId, draft.versionId, resolutions, { requestSnapshot })
      expect(retried).toEqual({ ok: true, versionId: snapshotId })
      expect(snapshotRequests).toEqual([snapshotId])
      const retriedMeta = metaUrls.withMetaUrlView((await mergeRepo.find<Json>(String(parentRoot.modelMetaUrl) as AutomergeUrl)).doc()!) as Json
      let marieEntries = 0
      for (const url of (retriedMeta.registryInboxUrls as string[]) ?? []) {
        const doc = (await mergeRepo.find<{ diagrams: Record<string, Json> }>(url as AutomergeUrl)).doc()!
        if (doc.diagrams['marie-diagram']) marieEntries += 1
      }
      expect(marieEntries).toBe(1)
      // Undo the forced acknowledgement: the real projection below replays it.
      await pool.query(
        `UPDATE read_model_static_document_queue queue SET projected_revision = owed.projected
           FROM unnest($3::text[], $4::bigint[]) AS owed(document_id, projected)
          WHERE queue.landscape_id = $1 AND queue.version_id = $2 AND queue.document_id = owed.document_id`,
        [parent.landscapeId, parent.versionId, owed.map((row) => row.document_id), owed.map((row) => row.projected)])
      // Every document the merge created is the PARENT's.
      const inboxOwner = (await pool.query<{ version_id: string }>(
        'SELECT version_id FROM automerge_document_workspace WHERE document_id = $1', [inboxes[0]!.replace('automerge:', '')])).rows[0]
      expect(inboxOwner).toEqual({ version_id: parent.versionId })
      const copiedDocUrl = String(inbox.diagrams['marie-diagram']!.docUrl)
      expect((await pool.query<{ version_id: string }>(
        'SELECT version_id FROM automerge_document_workspace WHERE document_id = $1', [copiedDocUrl.replace('automerge:', '')])).rows[0])
        .toEqual({ version_id: parent.versionId })
    } finally {
      await mergeRepo.shutdown().catch(() => undefined)
    }

    // ── The parent, projected: the merged state, and Paul's edits intact.
    const after = await liveProjector(parent)
    try {
      await after.settle()
    } finally {
      await after.stop()
    }
    expect((await rowOf('ro_objects', parent, renamed.id))?.name).toBe('Renamed by Marie')
    expect((await rowOf('ro_objects', parent, both.id))?.name).toBe('Both: Marie')
    expect((await rowOf('ro_objects', parent, 'marie-new-object'))?.name).toBe('Created by Marie')
    for (const index of [0, 35, 69]) expect((await rowOf('ro_objects', parent, `marie-bulk-${index}`))?.name).toBe(`Bulk ${index} by Marie`)
    expect(await rowOf('ro_objects', parent, deleted.id)).toBeUndefined()
    expect((await rowOf('ro_objects', parent, paulOnly.id))?.name).toBe('Renamed by Paul')
    expect((await rowOf('ro_objects', parent, paulDuring.id))?.name).toBe('Renamed by Paul DURING the merge')
    expect((await rowOf('ro_groups', parent, draftGroup))?.name).toBe('Marie group')
    expect((await rowOf('ro_groups', parent, 'paul-group'))?.name).toBe('Paul group')
    expect((await rowOf('ro_groups', parent, 'pre-group-a'))?.name).toBe('Pre A by Marie')
    expect(await rowOf('ro_groups', parent, 'pre-group-b')).toBeUndefined()
    expect((await rowOf('ro_connections', parent, connection.id))?.label).toBe('Connection by Marie')
    expect((await rowOf('ro_decision_records', parent, decision.id))?.title).toBe('Decision by Marie')
    expect((await rowOf('ro_diagrams', parent, 'marie-diagram'))?.name).toBe('Diagram created by Marie')
    expect(await rowOf('ro_diagrams', parent, deletedDiagram.id)).toBeUndefined()
    const mergedDiagram = await rowOf('ro_diagrams', parent, editedDiagram.id)
    expect(mergedDiagram?.name).toBe('Diagram renamed by Marie')
    expect((mergedDiagram?.layouts as Json | undefined)?.['marie-layout']).toEqual({ x: 10, y: 20 })

    // ── The snapshot, published: the parent BEFORE the merge (with Paul's
    // pre-merge edit, without Marie's changes).
    const snapshot = { landscapeId: parent.landscapeId, versionId: snapshotRequests[0]! }
    expect((await versionCopy.runVersionCopy({ db: pool, storage, workspace: snapshot })).outcome).toBe('published')
    expect((await rowOf('ro_objects', snapshot, renamed.id))?.name).toBe(renamed.name)
    expect((await rowOf('ro_objects', snapshot, both.id))?.name).toBe('Both: Paul')
    expect((await rowOf('ro_objects', snapshot, paulOnly.id))?.name).toBe('Renamed by Paul')
    expect(await rowOf('ro_objects', snapshot, 'marie-new-object')).toBeUndefined()
    expect(await rowOf('ro_diagrams', snapshot, 'marie-diagram')).toBeUndefined()
    expect((await rowOf('ro_objects', snapshot, deleted.id))?.name).toBe(deleted.name)

    // ── A retry after success: idempotent, no second snapshot.
    const again = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      expect(await applyMergeModule.applyMerge(again, draft.landscapeId, draft.versionId,
        { [mergeKey.conflictKey({ collection: 'object', id: both.id })]: 'draft' }, { requestSnapshot }))
        .toEqual({ ok: true, versionId: '' })
    } finally {
      await again.shutdown().catch(() => undefined)
    }
    expect(snapshotRequests).toHaveLength(1)
  }, 300_000)

  it('a crash between the snapshot and the apply: the retry re-uses the SAME snapshot and merges', async () => {
    snapshotRequests.length = 0
    const draft = await publishedDeepDraft()
    const target = plan.objectAt(4)
    const marie = await liveProjector(draft)
    try {
      const root = await marie.find<Json>(await rootOf(draft))
      const meta = await marie.find<Json>(String(root.doc()!.modelMetaUrl))
      const head = await marie.find<{ objects: Record<string, Json> }>(metaUrls.readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!)
      head.change((doc) => { doc.objects[target.id] = JSON.parse(JSON.stringify({ ...target, name: 'After a crash' })) })
      await marie.settle()
    } finally {
      await marie.stop()
    }
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    new docScope.WorkspaceDocIndex(repo, pool)
    try {
      await expect(applyMergeModule.applyMerge(repo, draft.landscapeId, draft.versionId, {}, {
        requestSnapshot: async (input) => {
          await requestSnapshot(input)
          throw new Error('crash after the snapshot request')
        },
      })).rejects.toThrow(/crash after the snapshot/)
      expect((await pool.query('SELECT status FROM versions WHERE id = $1', [draft.versionId])).rows[0]).toEqual({ status: 'active' })
      const outcome = await applyMergeModule.applyMerge(repo, draft.landscapeId, draft.versionId, {}, { requestSnapshot })
      expect(outcome).toMatchObject({ ok: true, versionId: snapshotRequests[0] })
      // The retry found the snapshot's row and asked for no second one.
      expect(snapshotRequests).toHaveLength(1)
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
    const after = await liveProjector(parent)
    try {
      await after.settle()
    } finally {
      await after.stop()
    }
    expect((await rowOf('ro_objects', parent, target.id))?.name).toBe('After a crash')
  }, 300_000)

  it('the parent\'s lease leaves once the merge is allowed to write: it writes nothing', async () => {
    const draft = await publishedDeepDraft()
    // A group is written in place: a new document would be refused by its own check.
    const marie = await liveProjector(draft)
    try {
      const meta = await marie.find<Json>(String((await marie.find<Json>(await rootOf(draft))).doc()!.modelMetaUrl))
      meta.change((doc) => { (doc.groups as Record<string, Json>)['lease-group'] = { id: 'lease-group', name: 'Lease' } })
      await marie.settle()
    } finally {
      await marie.stop()
    }
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    new docScope.WorkspaceDocIndex(repo, pool)
    const liveGroups = async () => {
      const root = (await repo.find<Json>(await rootOf(parent) as AutomergeUrl)).doc()!
      return Object.keys(((await repo.find<Json>(String(root.modelMetaUrl) as AutomergeUrl)).doc()!.groups ?? {}) as Json)
    }
    let token = '1'
    const uninstall = bootstrapScope.installBootstrapOwnership({
      required: () => true,
      current: () => ({ enabled: true, owns: () => true, ownsPartition: () => true, fencingToken: () => token }),
    })
    try {
      // `workspace` is read after the last check that comes before the changes.
      await expect(applyMergeModule.applyMerge(repo, draft.landscapeId, draft.versionId, {},
        { requestSnapshot, get workspace() { token = '2'; return undefined } })).rejects.toMatchObject({ name: 'WriteAuthorityLostError' })
      expect(token).toBe('2')
      expect(await liveGroups()).not.toContain('lease-group')
      expect(await applyMergeModule.applyMerge(repo, draft.landscapeId, draft.versionId, {}, { requestSnapshot })).toMatchObject({ ok: true })
      expect(await liveGroups()).toContain('lease-group')
    } finally {
      uninstall()
      await repo.shutdown().catch(() => undefined)
    }
  }, 300_000)

  it('the capture arms: a sparse child never captures through a deep-only site; a base-less deep draft and a failed snapshot are refused', async () => {
    const sparse = await import('./sparse.js')
    const deepModule = await import('./deepDraft.js')
    const sparseChild = `sparse-child-${run}`
    await pool.query(
      `INSERT INTO versions (id, landscape_id, root_url, parent_version_id, kind, status, base_manifest)
       VALUES ($1, $2, 'automerge:x', $3, 'draft', 'active', '{"mode":"sparse-static"}'::jsonb)`,
      [sparseChild, parent.landscapeId, parent.versionId])
    const diagramId = plan.diagramAt(1).id
    const capturedFor = async (draftId: string) => (await pool.query(
      'SELECT 1 FROM draft_sparse_base_entities WHERE draft_version_id = $1 AND entity_id = $2', [draftId, diagramId])).rows.length
    await sparse.captureSparseDraftEntityBases(pool, parent, 'diagram', [diagramId], { deepSelfOnly: true })
    expect(await capturedFor(sparseChild)).toBe(0)
    // Control: the ordinary arm does capture for the sparse child.
    await sparse.captureSparseDraftEntityBases(pool, parent, 'diagram', [diagramId])
    expect(await capturedFor(sparseChild)).toBe(1)

    // A deep draft published without its inline base: a typed refusal.
    const draft = await publishedDeepDraft()
    await pool.query(`UPDATE versions SET base_manifest = base_manifest - 'baseInline' WHERE id = $1`, [draft.versionId])
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      expect(await applyMergeModule.applyMerge(repo, draft.landscapeId, draft.versionId, {}, { requestSnapshot }))
        .toMatchObject({ ok: false, blocked: expect.stringMatching(/no recorded merge base/) })
    } finally {
      await repo.shutdown().catch(() => undefined)
    }

    // A recorded snapshot whose copy FAILED is never used.
    const other = await publishedDeepDraft()
    await pool.query(
      `UPDATE versions SET base_manifest = base_manifest || '{"mergeSnapshotVersionId":"failed-snap"}'::jsonb WHERE id = $1`,
      [other.versionId])
    await pool.query(
      `INSERT INTO versions (id, landscape_id, root_url, parent_version_id, status) VALUES ('failed-snap', $1, 'automerge:y', $2, 'copy-failed')`,
      [parent.landscapeId, parent.versionId])
    expect(await deepModule.ensureMergeSnapshot(pool, {
      landscapeId: other.landscapeId, draftId: other.versionId, parentVersionId: parent.versionId, draftLabel: 'x',
    }, async () => { throw new Error('must not request') })).toBeNull()
  }, 300_000)

  it.each(['whole', 'damaged', 'known'] as const)('merging a deep draft whose ModelMeta is %s in storage: all of it, or refused with nothing written', async (state) => {
    snapshotRequests.length = 0
    const { getLastLocalChange } = await import('@automerge/automerge')
    const { loadedShort } = await import('../readModel/incompleteDocumentGuards.js')
    const draft = await publishedDeepDraft()
    const marie = await liveProjector(draft)
    let lost: Uint8Array
    let metaId: string
    try {
      const root = await marie.find<Json>(await rootOf(draft))
      const meta = await marie.find<Json>(String(root.doc()!.modelMetaUrl))
      metaId = meta.documentId
      meta.change((doc) => { (doc.groups as Record<string, Json>)['g-lost'] = { id: 'g-lost', name: 'Lost by storage' } })
      await marie.repo.flush()
      lost = getLastLocalChange(meta.doc() as never)!
      meta.change((doc) => { (doc.groups as Record<string, Json>)['g-after'] = { id: 'g-after', name: 'After' } })
      await marie.settle()
    } finally {
      await marie.stop()
    }
    if (state !== 'whole') {
      const hit = await pool.query(
        'UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE data = $1', [Buffer.from(lost)])
      expect(hit.rowCount).toBe(1)
      // The damage of a disk notifies no projector.
      await pool.query('UPDATE read_model_static_document_queue SET projected_revision = revision WHERE landscape_id = $1', [draft.landscapeId])
    }
    if (state === 'known') {
      await pool.query(`INSERT INTO read_model_incomplete_documents (document_id, landscape_id, version_id, role, state)
        VALUES ($1, $2, $3, 'model-meta', 'observed')`, [metaId, draft.landscapeId, draft.versionId])
    }
    loadedShort().clear()
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    new docScope.WorkspaceDocIndex(repo, pool)
    let seen: unknown
    try {
      const outcome = await applyMergeModule.applyMerge(repo, draft.landscapeId, draft.versionId, {}, { requestSnapshot })
      const parentRoot = (await repo.find<Json>(seeded.rootUrl as AutomergeUrl)).doc()!
      const groups = Object.keys(((await repo.find<Json>(String(parentRoot.modelMetaUrl) as AutomergeUrl)).doc()!.groups ?? {}) as Json).filter((id) => id.startsWith('g-'))
      const { rows } = await pool.query<{ status: string }>('SELECT status FROM versions WHERE id = $1', [draft.versionId])
      seen = { ok: outcome!.ok, groups: groups.sort(), draft: rows[0]!.status, short: loadedShort().has(metaId) }
    } finally {
      loadedShort().clear()
      await repo.shutdown().catch(() => undefined)
    }
    expect(seen).toEqual(state === 'whole'
      ? { ok: true, groups: ['g-after', 'g-lost'], draft: 'merged', short: false }
      : { ok: false, groups: [], draft: 'active', short: state === 'damaged' })
  }, 300_000)

  it.each(['whole copied', 'damaged copied', 'whole edited', 'damaged edited'] as const)('merging a deep draft with a diagram %s: all of it, or refused with nothing written', async (state) => {
    snapshotRequests.length = 0
    const { getLastLocalChange } = await import('@automerge/automerge')
    const { loadedShort } = await import('../readModel/incompleteDocumentGuards.js')
    const damaged = state.startsWith('damaged')
    const copied = state.endsWith('copied')
    const id = copied ? `sto2-${state.replace(' ', '-')}` : plan.diagramAt(4).id
    // One change of the document storage will lose, then a later one it keeps.
    const loseOne = async (side: Awaited<ReturnType<typeof liveProjector>>, handle: DocHandle<Json>): Promise<Uint8Array> => {
      // Large enough that the changes below stay rows of their own.
      handle.change((doc) => { doc.sto2Padding = Array.from({ length: 400 }, () => randomUUID()).join() })
      await side.repo.flush([handle.documentId])
      handle.change((doc) => { doc.description = `Lost, ${state}` })
      await side.repo.flush([handle.documentId])
      const lost = getLastLocalChange(handle.doc() as never)!
      handle.change((doc) => { doc.sto2After = state })
      await side.repo.flush([handle.documentId])
      return lost
    }
    const draft = await publishedDeepDraft()
    const parentUrl = copied ? null : String((await rowOf('ro_diagrams', parent, id))!.docUrl)
    let lost!: Uint8Array
    let damagedId!: string
    const marie = await liveProjector(draft)
    try {
      if (copied) {
        const created = marie.repo.create<Json>({
          name: 'Created', type: 'context', description: '', objectIds: [], connectionIds: [], groupIds: [],
          layouts: {}, comments: {}, flows: {}, checkpoints: [],
        })
        await created.whenReady()
        await marie.repo.flush([created.documentId])
        lost = await loseOne(marie, created)
        damagedId = created.documentId
        const root = await marie.find<Json>(await rootOf(draft))
        const head = await marie.find<{ diagrams: Record<string, Json> }>(String(root.doc()!.registryWriteUrl))
        head.change((doc) => {
          doc.diagrams[id] = { id, name: 'Created', type: 'context', docUrl: created.url, objectIds: [], connectionIds: [], groupIds: [] }
        })
      } else {
        const url = String((await rowOf('ro_diagrams', draft, id))!.docUrl)
        await versionCopy.ensureVersionCopyDiagram(marie.repo, pool, draft, url)
        const edited = await marie.find<Json>(url)
        // A position: it does not conflict with what the live side changes.
        edited.change((doc) => {
          if (!doc.layouts) doc.layouts = {}
          ;(doc.layouts as Record<string, Json>)[`sto2-${state}`] = { x: 1, y: 2 }
        })
      }
      await marie.settle()
    } finally {
      await marie.stop()
    }
    if (parentUrl) {
      const paul = await liveProjector(parent)
      try {
        const live = await paul.find<Json>(parentUrl)
        lost = await loseOne(paul, live)
        damagedId = live.documentId
        await paul.settle()
      } finally {
        await paul.stop()
      }
    }
    if (damaged) {
      const hit = await pool.query(
        'UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE data = $1', [Buffer.from(lost)])
      expect(hit.rowCount).toBe(1)
      await pool.query('UPDATE read_model_static_document_queue SET projected_revision = revision WHERE document_id = $1', [damagedId])
    }
    loadedShort().clear()
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    new docScope.WorkspaceDocIndex(repo, pool)
    try {
      const inboxesOf = async (): Promise<string[]> => {
        const root = (await repo.find<Json>(seeded.rootUrl as AutomergeUrl)).doc()!
        return [...((await repo.find<Json>(String(root.modelMetaUrl) as AutomergeUrl)).doc()!.registryInboxUrls ?? []) as string[]]
      }
      const before = await inboxesOf()
      const outcome = await applyMergeModule.applyMerge(repo, draft.landscapeId, draft.versionId, {}, { requestSnapshot })
      const { rows } = await pool.query<{ status: string }>('SELECT status FROM versions WHERE id = $1', [draft.versionId])
      expect({ ok: outcome!.ok, refusedFor: outcome && 'blocked' in outcome ? /^A stored document of (this draft|the live model) is incomplete/.exec(outcome.blocked)?.[1] : undefined, draft: rows[0]!.status, short: loadedShort().has(damagedId), inboxes: (await inboxesOf()).length - before.length, snapshots: snapshotRequests.length })
        .toEqual(damaged
          ? { ok: false, refusedFor: copied ? 'this draft' : 'the live model', draft: 'active', short: true, inboxes: 0, snapshots: 0 }
          : { ok: true, refusedFor: undefined, draft: 'merged', short: false, inboxes: copied ? 1 : 0, snapshots: 1 })
    } finally {
      loadedShort().clear()
      await repo.shutdown().catch(() => undefined)
      // The next test's parent is whole again.
      if (damaged) await pool.query(
        'UPDATE automerge_storage SET data = $1 WHERE data = substring($1::bytea from 1 for length($1::bytea) - 5)', [Buffer.from(lost)])
    }
  }, 300_000)

  it('a deep draft still being prepared, or with a saved revision not yet projected, is refused (retryable) and nothing is written', async () => {
    snapshotRequests.length = 0
    const requested = await versionCopy.requestVersionCopy(pool, {
      landscapeId: parent.landscapeId, sourceVersionId: parent.versionId, label: 'Not ready', mode: 'draft',
    })
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const preparing = await applyMergeModule.applyMerge(repo, parent.landscapeId, requested!.versionId, {}, { requestSnapshot })
      expect(preparing).toMatchObject({ ok: false, blocked: expect.stringMatching(/still being prepared/) })
      const draft = { landscapeId: parent.landscapeId, versionId: requested!.versionId }
      expect((await versionCopy.runVersionCopy({ db: pool, storage, workspace: draft })).outcome).toBe('published')
      // A revision of the draft saved and never projected.
      const { rows } = await pool.query<{ document_id: string }>(
        `SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`,
        [draft.landscapeId, draft.versionId])
      await pool.query(
        `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision)
         VALUES ($1, $2, $3, 2, 1)
         ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE SET revision = 2, projected_revision = 1`,
        [draft.landscapeId, draft.versionId, rows[0]!.document_id])
      const lagging = await applyMergeModule.applyMerge(repo, draft.landscapeId, draft.versionId, {}, { requestSnapshot, projectionWaitMs: 300 })
      expect(lagging).toMatchObject({ ok: false, blocked: expect.stringMatching(/still being indexed/) })
      expect(snapshotRequests).toEqual([])
      expect((await pool.query('SELECT status FROM versions WHERE id = $1', [draft.versionId])).rows[0]).toEqual({ status: 'active' })

      // The draft caught up, the PARENT lagging (Paul's saved, unprojected
      // edit would be missing from `ours`): refused too.
      await pool.query(
        `UPDATE read_model_static_document_queue SET projected_revision = revision
          WHERE landscape_id = $1 AND version_id = $2`, [draft.landscapeId, draft.versionId])
      const parentMetaId = (await pool.query<{ document_id: string }>(
        `SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`,
        [parent.landscapeId, parent.versionId])).rows[0]!.document_id
      const parentQueue = (await pool.query<{ revision: string; projected: string }>(
        `SELECT revision::text AS revision, projected_revision::text AS projected FROM read_model_static_document_queue
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [parent.landscapeId, parent.versionId, parentMetaId])).rows[0]
      await pool.query(
        `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision)
         VALUES ($1, $2, $3, 5, 4)
         ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE SET revision = EXCLUDED.revision, projected_revision = EXCLUDED.projected_revision`,
        [parent.landscapeId, parent.versionId, parentMetaId])
      const parentLagging = await applyMergeModule.applyMerge(repo, draft.landscapeId, draft.versionId, {}, { requestSnapshot, projectionWaitMs: 300 })
      expect(parentLagging).toMatchObject({ ok: false, blocked: expect.stringMatching(/still being indexed/) })
      expect(snapshotRequests).toEqual([])
      if (parentQueue) {
        await pool.query(
          `UPDATE read_model_static_document_queue SET revision = $4, projected_revision = $5
            WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
          [parent.landscapeId, parent.versionId, parentMetaId, parentQueue.revision, parentQueue.projected])
      } else {
        await pool.query(`DELETE FROM read_model_static_document_queue WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
          [parent.landscapeId, parent.versionId, parentMetaId])
      }

      // Projected now, with a change to merge — and the parent can no longer
      // be snapshotted: refused, and nothing written into the parent.
      await pool.query(
        `UPDATE read_model_static_document_queue SET projected_revision = revision
          WHERE landscape_id = $1 AND version_id = $2`, [draft.landscapeId, draft.versionId])
      const target = plan.objectAt(8)
      const marie = await liveProjector(draft)
      try {
        const root = await marie.find<Json>(await rootOf(draft))
        const meta = await marie.find<Json>(String(root.doc()!.modelMetaUrl))
        const head = await marie.find<{ objects: Record<string, Json> }>(metaUrls.readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!)
        head.change((doc) => { doc.objects[target.id] = JSON.parse(JSON.stringify({ ...target, name: 'Never merged' })) })
        await marie.settle()
      } finally {
        await marie.stop()
      }
      const parentChunks = async () => Number((await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM automerge_storage s JOIN automerge_document_workspace w
            ON w.document_id = split_part(s.key, '/', 1) WHERE w.version_id = $1`, [parent.versionId])).rows[0]!.n)
      const before = await parentChunks()
      const refused = await applyMergeModule.applyMerge(repo, draft.landscapeId, draft.versionId, {}, {
        requestSnapshot: async () => null,
      })
      expect(refused).toMatchObject({ ok: false, blocked: expect.stringMatching(/could not be snapshotted/) })
      expect(await parentChunks()).toBe(before)
      expect((await pool.query('SELECT status FROM versions WHERE id = $1', [draft.versionId])).rows[0]).toEqual({ status: 'active' })
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }, 300_000)
})
