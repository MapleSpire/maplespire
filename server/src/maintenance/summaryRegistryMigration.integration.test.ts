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
 * the registry-head migration — the migration of existing summary workspaces into the server-owned registry
 * registry model, against a REAL PostgreSQL and REAL Automerge storage.
 *
 * The corpus is what an older build left behind, made with the producers of
 * this tree: a workspace PROMOTED by `promoteSummaryWorkspace` (and a sparse
 * draft made by `createSparseDraftRoot`), then the C3 shape — a second client
 * MINTED its own registry head, stored and claimed (a minted id is admitted by
 * construction) and named by no root, while the first client's diagrams went
 * into the head the root names.
 *
 * The fold is the SERVER's: after the tool, a fresh repo and a fresh
 * `StaticDeltaProjector` (a restarted cell) drain the projection queue through
 * `recoverChangedDocuments`, the path a restarted server takes. The oracles are
 * `ro_diagrams` (what a cold client is served), the registry documents
 * themselves, and `fsckWorkspace`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Repo, type DocHandle, type StorageAdapterInterface } from '@automerge/automerge-repo'
import { createEmptyRoot } from '../automergeServer.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { coverWorkspace } from '../rbac/claimCoverage.js'
import { digestOfIds } from '../readModel/contentDigest.js'
import { StaticDeltaProjector } from '../readModel/staticDeltaProjector.js'
import { markStaticReadModelWorkspace } from '../readModel/staticWorkspace.js'
import { openBootstrapScope } from '../bootstrapScope.js'
import { createSparseDraftRoot } from '../draft/sparse.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE } from '../performanceSeed/types.js'
import { createSeededWorkspaceRoot } from '../testing/seededWorkspace.js'
import { materializePerformanceReadModel, performanceWorkspaceTransportDocuments } from '../performanceSeed/readModel.js'
import { fsckWorkspace } from './workspaceFsck.js'
import { promoteSummaryWorkspace } from './promoteSummaryWorkspace.js'
import { LIFECYCLE_LOCK_CLASS, lifecycleLockKey } from './lifecycleApplyLock.js'
import { migrateSummaryRegistryHeads, type MigrationStep, type WorkspaceMigrationReport } from './summaryRegistryMigration.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL
const idOf = (url: string) => url.replace(/^automerge:/, '').split('?')[0]

type Meta = { id: string; name: string; type: string; docUrl: string; objectIds: string[]; connectionIds: string[]; groupIds: string[] }
type Shard = { diagrams: Record<string, Meta>; registryInbox?: number }
interface RootDoc {
  modelMetaUrl?: string
  shardUrls?: string[]
  registryWriteUrl?: string
  registrySummaryOnly?: boolean
}
type MetaDoc = { registryInboxUrls?: string[]; deletedDiagramIds?: string[] }

describe.skipIf(!TEST_DATABASE_URL)('migrating summary workspaces into the server-owned registry (real PG + storage)', () => {
  let db: import('../testing/isolatedSchema.js').IsolatedSchemaDb
  let storage: StorageAdapterInterface
  /** The "before" world: provisioning, promotion, and the older builds' writes. */
  let world: Repo
  const previousCeiling = process.env.AM_REGISTRY_HEAD_CEILING

  beforeAll(async () => {
    const { createIsolatedSchemaDb } = await import('../testing/isolatedSchema.js')
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'summary_registry_migration')
    const { ensureReadModelSchema } = await import('../readModel/schema.js')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT DEFAULT 'version', status TEXT DEFAULT 'active',
      base_manifest JSONB,
      PRIMARY KEY (landscape_id, id))`)
    await db.pool.query('CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq')
    await db.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query(`CREATE TABLE IF NOT EXISTS workspace_claim_coverage (
      landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      covered BOOLEAN NOT NULL, protocol INTEGER NOT NULL,
      invalidations BIGINT NOT NULL DEFAULT 0,
      covered_at TIMESTAMPTZ, invalidated_at TIMESTAMPTZ, invalidated_reason TEXT,
      PRIMARY KEY (landscape_id, version_id))`)
    // The SERVER's adapter configuration: a content save of an allow-listed
    // document owes a projection (the queue row the recovery path reads).
    storage = new PostgresStorageAdapter({ db: db.pool, trackStaticReadModel: true })
    world = new Repo({ storage, network: [], saveDebounceRate: 0 })
  })

  afterAll(async () => {
    if (previousCeiling === undefined) delete process.env.AM_REGISTRY_HEAD_CEILING
    else process.env.AM_REGISTRY_HEAD_CEILING = previousCeiling
    await world?.shutdown().catch(() => undefined)
    await db?.teardown()
  })

  const freshRepo = () => new Repo({ storage, network: [], saveDebounceRate: 0 })

  // ── the corpus ──────────────────────────────────────────────────────────

  /** An ordinary workspace provisioned as production does, then PROMOTED. */
  async function promoted(landscapeId: string): Promise<{
    key: { landscapeId: string; versionId: string }; rootUrl: string; starterId: string
  }> {
    const versionId = 'V1'
    const key = { landscapeId, versionId }
    const { rootUrl, documentIds } = await createEmptyRoot(
      world, openBootstrapScope({ landscapeId: 'L-test', versionId: 'V-test' }, { kind: 'unfenced', reason: 'no-forker' }),
      { starterDiagram: true },
    )
    await db.pool.query('INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)', [landscapeId, versionId, rootUrl])
    for (const documentId of documentIds) {
      await db.pool.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id)
         VALUES ($1, $2, $3) ON CONFLICT (document_id) DO NOTHING`,
        [documentId, landscapeId, versionId],
      )
    }
    const root = (await findReadyDocument<RootDoc>(world, rootUrl)).doc()!
    const registry = (await findReadyDocument<Shard>(world, root.shardUrls![0])).doc()!
    const [starterId, starter] = Object.entries(registry.diagrams)[0]
    await db.pool.query(
      `INSERT INTO ro_diagrams (landscape_id, version_id, id, data) VALUES ($1, $2, $3, $4::jsonb)`,
      [landscapeId, versionId, starterId, JSON.stringify({ id: starterId, docUrl: starter.docUrl })],
    )
    await coverWorkspace(db.pool, key, '0')
    const sealed = {
      object: { ...digestOfIds([]), g: 1 },
      connection: { ...digestOfIds([]), g: 1 },
      group: { ...digestOfIds([]), g: 1 },
      diagram: { ...digestOfIds([starterId]), g: 1 },
    }
    await db.pool.query(
      `INSERT INTO read_model_projection_state (
         landscape_id, version_id, observed_generation, projected_generation,
         projector_attached, projector_instance_id, last_projected_at,
         last_projection_kind, content_digest
       ) VALUES ($1, $2, 1, 1, true, 'run-under-test', now(), 'cold_build', $3::jsonb)`,
      [landscapeId, versionId, JSON.stringify(sealed)],
    )
    let now = 1_700_000_000_000
    const { report, applied } = await promoteSummaryWorkspace({
      db: db.pool,
      repo: world,
      residency: null,
      storage,
      workspace: key,
      connectedPeers: () => 0,
      expectedProjectorInstanceId: 'run-under-test',
      clock: () => now,
      sleep: async (ms: number) => { now += ms },
      apply: true,
    }).then((value) => ({ report: value, applied: value.applied }))
    expect(report.blockers, 'the corpus workspace promotes').toEqual([])
    expect(applied).not.toBeNull()
    return { key, rootUrl, starterId }
  }

  const readRoot = async (rootUrl: string) => (await findReadyDocument<RootDoc>(world, rootUrl)).doc()!

  /** A DiagramDoc, stored, and claimed for the workspace (an older build's creation). */
  async function diagramDoc(key: { landscapeId: string; versionId: string }, id: string, name = `Diagram ${id}`): Promise<Meta> {
    const handle = world.create({ id, name, type: 'context', objectIds: [], connectionIds: [], groupIds: [] })
    await world.flush([handle.documentId])
    await claim(key, handle.documentId)
    return { id, name, type: 'context', docUrl: handle.url, objectIds: [], connectionIds: [], groupIds: [] }
  }
  async function claim(key: { landscapeId: string; versionId: string }, documentId: string): Promise<void> {
    await db.pool.query(
      `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id)
       VALUES ($1, $2, $3) ON CONFLICT (document_id) DO NOTHING`,
      [documentId, key.landscapeId, key.versionId],
    )
  }

  /** C3: a head an older build MINTED and the static root never named —
   * stored and claimed, allow-listed nowhere. */
  async function orphanHead(key: { landscapeId: string; versionId: string }, metas: Meta[]): Promise<DocHandle<Shard>> {
    const head = world.create<Shard>({ diagrams: Object.fromEntries(metas.map((meta) => [meta.id, meta])) })
    await world.flush([head.documentId])
    await claim(key, head.documentId)
    return head
  }

  /** An older build writing DIRECTLY into the head the root names. */
  async function writeIntoCurrentHead(rootUrl: string, metas: Meta[]): Promise<DocHandle<Shard>> {
    const head = await findReadyDocument<Shard>(world, (await readRoot(rootUrl)).registryWriteUrl!)
    head.change((doc) => { for (const meta of metas) doc.diagrams[meta.id] = meta })
    await world.flush([head.documentId])
    return head
  }

  // ── the server, restarted ───────────────────────────────────────────────

  /** A restarted cell: a fresh repo and projector drain the queue through the
   * recovery path until nothing of this workspace is owed. */
  async function serve(key: { landscapeId: string; versionId: string }, options: { olderServer?: boolean } = {}): Promise<void> {
    const repo = freshRepo()
    const projector = new StaticDeltaProjector(repo, db.pool)
    const internal = projector as unknown as {
      reloadDescriptors(): Promise<void>
      recoverChangedDocuments(): Promise<void>
      maybeScheduleRegistryHeadRotation(): Promise<void>
      descriptors: Map<string, Record<string, unknown>>
      docRuns: Map<string, { running: boolean; timer?: unknown; handle?: DocHandle<unknown>; run?: Promise<void> }>
      workspaceTails: Map<string, Promise<void>>
      trigger(descriptor: Record<string, unknown>, handle: DocHandle<unknown>, immediate: boolean): Promise<void> | undefined
    }
    /** Until the projector has nothing left to do by itself: runs now the passes
     * it armed for later, waits for those in flight and for the workspace's
     * tail. The queue is read only then: a ModelMeta pass acknowledges its own
     * row BEFORE it enrols the inboxes it declares, so a queue read during that
     * pass is empty while an inbox is still to be folded. */
    const finishPasses = async (): Promise<void> => {
      for (;;) {
        const owed = [...internal.docRuns].filter(([, run]) => run.running || run.timer)
        const tails = [...internal.workspaceTails.values()]
        for (const [documentId, run] of owed) {
          const descriptor = internal.descriptors.get(documentId)
          if (run.running) await run.run
          else if (descriptor && run.handle) await internal.trigger(descriptor, run.handle, true)
        }
        await Promise.all(tails)
        await repo.flush()
        const moved = [...internal.workspaceTails.values()].some((tail) => !tails.includes(tail))
        if (!owed.length && !moved) return
        if (Date.now() > deadline) throw new Error(`the projector is still busy with ${key.landscapeId}`)
        await new Promise((resolve) => setImmediate(resolve)) // timers run between two rounds
      }
    }
    // A server from before the server-owned registry's rotation: it projects, never rotates.
    if (options.olderServer) internal.maybeScheduleRegistryHeadRotation = async () => undefined
    const deadline = Date.now() + 30_000
    try {
      for (;;) {
        await internal.reloadDescriptors()
        await internal.recoverChangedDocuments()
        await finishPasses()
        const { rows } = await db.pool.query<{ n: string }>(
          `SELECT (SELECT count(*) FROM read_model_static_document_queue
                    WHERE landscape_id = $1 AND version_id = $2 AND revision > projected_revision)
                + (SELECT count(*) FROM read_model_registry_head_rotations
                    WHERE landscape_id = $1 AND version_id = $2 AND status = 'admitted') AS n`,
          [key.landscapeId, key.versionId],
        )
        if (Number(rows[0].n) === 0) break
        if (Date.now() > deadline) throw new Error(`the projector did not drain ${key.landscapeId}: ${rows[0].n} owed`)
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    } finally {
      await projector.stop()
      await repo.shutdown()
    }
  }

  async function migrate(key: { landscapeId: string; versionId: string }, extra: Partial<Parameters<typeof migrateSummaryRegistryHeads>[0]> = {}) {
    const result = await migrateSummaryRegistryHeads({ db: db.pool, repoFactory: freshRepo, workspace: key, resolveTimeoutMs: 3_000, ...extra })
    expect(result.workspaces, 'the filter matched exactly the one workspace').toHaveLength(1)
    return result.workspaces[0] as WorkspaceMigrationReport
  }

  const servedIds = async (key: { landscapeId: string; versionId: string }) => (await db.pool.query<{ id: string }>(
    'SELECT id FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 ORDER BY id', [key.landscapeId, key.versionId],
  )).rows.map((row) => row.id)

  /** Every id each WRITABLE head the root names lists, with its multiplicity. */
  async function headListing(key: { landscapeId: string; versionId: string }, rootUrl: string): Promise<Map<string, number>> {
    const repo = freshRepo()
    try {
      const root = (await findReadyDocument<RootDoc>(repo, rootUrl)).doc()!
      const { rows } = await db.pool.query<{ document_id: string }>(
        `SELECT document_id FROM read_model_static_documents
          WHERE landscape_id = $1 AND version_id = $2 AND kind = 'registry-shard'`,
        [key.landscapeId, key.versionId],
      )
      const writable = new Set(rows.map((row) => row.document_id))
      const listing = new Map<string, number>()
      for (const url of new Set([...(root.shardUrls ?? []), root.registryWriteUrl!])) {
        if (!writable.has(idOf(url))) continue
        const shard = (await findReadyDocument<Shard>(repo, url)).doc()!
        for (const id of Object.keys(shard.diagrams ?? {})) listing.set(id, (listing.get(id) ?? 0) + 1)
      }
      return listing
    } finally {
      await repo.shutdown()
    }
  }

  /** The name the CURRENT head's registry entry carries (the registry is the
   * oracle: `ro_diagrams.name` also follows the DiagramDoc's own pass). */
  async function headEntryName(rootUrl: string, id: string): Promise<string | null> {
    const repo = freshRepo()
    try {
      const root = (await findReadyDocument<RootDoc>(repo, rootUrl)).doc()!
      for (const url of [root.registryWriteUrl!, ...(root.shardUrls ?? [])]) {
        const entry = (await findReadyDocument<Shard>(repo, url)).doc()!.diagrams?.[id]
        if (entry) return entry.name
      }
      return null
    } finally {
      await repo.shutdown()
    }
  }

  async function fsck(key: { landscapeId: string; versionId: string }, rootUrl: string) {
    const repo = freshRepo()
    try {
      return await fsckWorkspace(db.pool, repo, key, rootUrl, { resolveTimeoutMs: 3_000 })
    } finally {
      await repo.shutdown()
    }
  }

  /** A digest of every row the tool could write: storage AND the SQL it touches. */
  async function durableState(): Promise<string> {
    const tables = [
      ['automerge_storage', 'key, md5(data)'],
      ['automerge_document_workspace', 'document_id, landscape_id, version_id'],
      ['read_model_static_documents', 'landscape_id, version_id, document_id, kind'],
      ['read_model_static_document_queue', 'landscape_id, version_id, document_id, revision, projected_revision'],
      ['read_model_registry_fold_sources', 'landscape_id, version_id, source_document_id, diagram_id, fingerprint'],
      ['read_model_registry_folds', 'landscape_id, version_id, diagram_id, head_document_id, deleted'],
      ['read_model_static_workspaces', 'landscape_id, version_id, source'],
    ]
    const parts: string[] = []
    for (const [table, columns] of tables) {
      const { rows } = await db.pool.query<{ digest: string | null; n: string }>(
        `SELECT md5(string_agg(row_text, '|' ORDER BY row_text)) AS digest, count(*)::text AS n
           FROM (SELECT (${columns.split(', ').map((column) => `coalesce(${column}::text, '∅')`).join(` || ',' || `)}) AS row_text FROM ${table}) rows`,
      )
      parts.push(`${table}:${rows[0].n}:${rows[0].digest}`)
    }
    return parts.join('\n')
  }

  // ── exits (1) and (3): two concurrent heads ─────────────────────────────

  it('two concurrent heads: the report lists the orphan and the current head and WRITES NOTHING; the apply folds the orphan; the union is served, once each, and fsck is clean', async () => {
    const { key, rootUrl, starterId } = await promoted('L-two-heads')
    expect((await fsck(key, rootUrl)).status, 'anti-void: the promoted workspace is clean').toBe('clean')

    // Marie (an older build) writes into the head the root names; Paul's
    // older build, booted degraded, minted its OWN head and its root write was
    // dropped by the static fence.
    const head = await writeIntoCurrentHead(rootUrl, [await diagramDoc(key, 'dg-marie-1'), await diagramDoc(key, 'dg-marie-2')])
    const orphan = await orphanHead(key, [await diagramDoc(key, 'dg-paul-1'), await diagramDoc(key, 'dg-paul-2'), await diagramDoc(key, 'dg-paul-3')])
    await serve(key)
    expect(await servedIds(key), 'before: only the named head is visible').toEqual(['dg-marie-1', 'dg-marie-2', starterId].sort())
    const before = await fsck(key, rootUrl)
    expect(before.status).toBe('violations')
    expect(before.findings.filter((finding) => finding.check === 'document-orphaned').map((finding) => idOf(finding.documentUrl ?? '')))
      .toContain(orphan.documentId)

    // REPORT: lists, and writes nothing.
    const state = await durableState()
    const report = await migrate(key)
    expect(await durableState(), 'report mode never writes').toBe(state)
    expect(report.status).toBe('needs-migration')
    expect(report.applied).toBeNull()
    expect(report.currentHead).toMatchObject({ documentId: head.documentId, allowListKind: 'registry-shard', entries: 2, overCeiling: false })
    expect(report.orphanHeads).toHaveLength(1)
    expect(report.orphanHeads[0]).toMatchObject({
      documentId: orphan.documentId, allowListKind: null, claim: 'this', entries: 3,
      newIds: ['dg-paul-1', 'dg-paul-2', 'dg-paul-3'], newIdsWithoutDocument: [], presentIds: 0, deletedIds: 0, action: 'declare-inbox',
    })

    // APPLY, then the server folds.
    const applied = await migrate(key, { apply: true })
    expect(applied.applied?.declared).toEqual([orphan.documentId])
    const meta = (await findReadyDocument<MetaDoc>(freshRepo(), (await readRoot(rootUrl)).modelMetaUrl!)).doc()!
    expect(meta.registryInboxUrls).toEqual([orphan.url])
    await serve(key)

    const union = ['dg-marie-1', 'dg-marie-2', 'dg-paul-1', 'dg-paul-2', 'dg-paul-3', starterId].sort()
    expect(await servedIds(key), 'after: the UNION of both heads').toEqual(union)
    const listing = await headListing(key, rootUrl)
    expect([...listing.keys()].sort(), 'each of the five diagrams sits in a writable head').toEqual(union.filter((id) => id !== starterId))
    expect([...listing.values()].every((count) => count === 1), 'and in exactly one').toBe(true)

    const after = await fsck(key, rootUrl)
    expect(after.findings).toEqual([])
    expect(after.status).toBe('clean')
    const settled = await migrate(key)
    expect(settled.status).toBe('clean')
    expect(settled.orphanHeads).toEqual([])
    expect(settled.declaredInboxes).toEqual([{ documentId: orphan.documentId, resolved: true, pendingIds: 0, queueOwed: false }])

    // A second APPLY is a no-op: nothing to do, nothing written.
    const settledState = await durableState()
    const again = await migrate(key, { apply: true })
    expect(again.status).toBe('clean')
    expect(again.applied).toBeNull()
    expect(await durableState()).toBe(settledState)
  })

  it('no revert, no resurrection: a STALE copy of a served diagram and a copy of a DELETED one are left alone (reported, not folded)', async () => {
    const { key, rootUrl, starterId } = await promoted('L-stale')
    const marie = await diagramDoc(key, 'dg-m')
    const doomed = await diagramDoc(key, 'dg-doomed')
    const head = await writeIntoCurrentHead(rootUrl, [marie, doomed])
    await serve(key)
    // Paul's orphan copied both before Marie renamed dg-m and deleted dg-doomed.
    // ...and a diagram whose deletion only the fold LEDGER records (forwarded
    // from an inbox; no ModelMeta tombstone).
    const ledgerGone = await diagramDoc(key, 'dg-ledger-gone')
    await db.pool.query(
      `INSERT INTO read_model_registry_folds (landscape_id, version_id, diagram_id, source_document_id, head_document_id, deleted)
       VALUES ($1, $2, 'dg-ledger-gone', 'an-inbox', $3, true)`,
      [key.landscapeId, key.versionId, head.documentId],
    )
    const orphan = await orphanHead(key, [marie, doomed, ledgerGone, await diagramDoc(key, 'dg-p')])
    head.change((doc) => {
      doc.diagrams['dg-m'].name = 'Renamed by Marie'
      delete doc.diagrams['dg-doomed']
    })
    await world.flush([head.documentId])
    const meta = await findReadyDocument<MetaDoc>(world, (await readRoot(rootUrl)).modelMetaUrl!)
    meta.change((doc) => { doc.deletedDiagramIds = [...(doc.deletedDiagramIds ?? []), 'dg-doomed'] })
    await world.flush([meta.documentId])
    await serve(key)
    expect(await headEntryName(rootUrl, 'dg-m')).toBe('Renamed by Marie')

    const report = await migrate(key)
    expect(report.orphanHeads[0]).toMatchObject({
      documentId: orphan.documentId, newIds: ['dg-p'], presentIds: 1, deletedIds: 2, divergentIds: ['dg-m'],
    })
    await migrate(key, { apply: true })
    await serve(key)
    expect(await servedIds(key)).toEqual(['dg-m', 'dg-p', starterId].sort())
    expect(await headEntryName(rootUrl, 'dg-m'), 'the newer rename survives the older copy').toBe('Renamed by Marie')
    expect((await headListing(key, rootUrl)).has('dg-doomed'), 'the deleted diagram is not resurrected').toBe(false)
    expect((await headListing(key, rootUrl)).has('dg-ledger-gone'), 'nor the one only the ledger deleted').toBe(false)
    // The ONE finding left is fsck's ordinary verdict on any deleted diagram:
    // its own DiagramDoc stays admitted and unreachable. Nothing the migration
    // declared (the orphan, its other DiagramDocs) is reported.
    const after = await fsck(key, rootUrl)
    expect(after.findings.map((finding) => [finding.check, finding.documentUrl]).sort())
      .toEqual([['document-orphaned', doomed.docUrl], ['document-orphaned', ledgerGone.docUrl]].sort())
  })

  // ── idempotent, resumable: a kill at every step boundary ────────────────

  for (const step of ['orphan-stamped', 'orphan-enrolled', 'orphan-declared'] as MigrationStep[]) {
    it(`killed after "${step}" of the first of two orphans, a re-run ends in the state of an uninterrupted run`, async () => {
      const { key, rootUrl, starterId } = await promoted(`L-kill-${step}`)
      const first = await orphanHead(key, [await diagramDoc(key, `dg-${step}-a`), await diagramDoc(key, `dg-${step}-shared`)])
      const second = await orphanHead(key, [await diagramDoc(key, `dg-${step}-b`)])
      // Both orphans list the shared id (Paul's two boots), the second with a
      // DIFFERENT copy: the first in id order places it, the other is seeded.
      second.change((doc) => {
        doc.diagrams[`dg-${step}-shared`] = { ...first.doc()!.diagrams[`dg-${step}-shared`], name: 'the other boot copy' }
      })
      await world.flush([second.documentId])
      const [firstId, secondId] = [first.documentId, second.documentId].sort()
      const placedName = (firstId === first.documentId ? first : second).doc()!.diagrams[`dg-${step}-shared`].name
      const planned = await migrate(key)
      expect(planned.orphanHeads.map((entry) => [entry.documentId, entry.newIds.includes(`dg-${step}-shared`), entry.divergentIds]))
        .toEqual([[firstId, true, []], [secondId, false, [`dg-${step}-shared`]]])

      await expect(migrate(key, {
        apply: true,
        hooks: { afterStep: (at, documentId) => { if (at === step && documentId === firstId) throw new Error(`killed at ${step}`) } },
      })).rejects.toThrow(`killed at ${step}`)
      // The state the kill left, as durable state shows it.
      const metaAfterKill = (await findReadyDocument<MetaDoc>(freshRepo(), (await readRoot(rootUrl)).modelMetaUrl!)).doc()!
      const kindAfterKill = (await db.pool.query<{ kind: string }>(
        `SELECT kind FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
        [key.landscapeId, key.versionId, firstId],
      )).rows[0]?.kind ?? null
      expect([kindAfterKill, (metaAfterKill.registryInboxUrls ?? []).includes(`automerge:${firstId}`)])
        .toEqual(step === 'orphan-stamped' ? [null, false] : step === 'orphan-enrolled' ? ['registry-inbox', false] : ['registry-inbox', true])
      const rerun = await migrate(key, { apply: true })
      expect(rerun.status).toBe('needs-migration')
      const declared = (await findReadyDocument<MetaDoc>(freshRepo(), (await readRoot(rootUrl)).modelMetaUrl!)).doc()!.registryInboxUrls ?? []
      expect([...declared].sort(), 'each orphan declared exactly once').toEqual([first.url, second.url].sort())
      const { rows } = await db.pool.query<{ document_id: string; kind: string }>(
        `SELECT document_id, kind FROM read_model_static_documents
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[]) ORDER BY document_id`,
        [key.landscapeId, key.versionId, [first.documentId, second.documentId]],
      )
      expect(rows.map((row) => row.kind)).toEqual(['registry-inbox', 'registry-inbox'])
      expect((await migrate(key, { apply: true })).applied, 'a third run has nothing left to do').toBeNull()

      await serve(key)
      const union = [`dg-${step}-a`, `dg-${step}-b`, `dg-${step}-shared`, starterId].sort()
      expect(await servedIds(key)).toEqual(union)
      expect(await headEntryName(rootUrl, `dg-${step}-shared`), 'the copy placed is the first orphan one').toBe(placedName)
      const listing = await headListing(key, rootUrl)
      expect([...listing.values()].every((count) => count === 1), 'no id in two heads').toBe(true)
      expect((await fsck(key, rootUrl)).status).toBe('clean')
    })
  }

  // ── the head itself, and the other orphan kinds ─────────────────────────

  it('a current head over the ceiling (an older build wrote it directly) gets ONE owed revision; the server rotates it and fsck is clean', async () => {
    process.env.AM_REGISTRY_HEAD_CEILING = '2'
    try {
      const { key, rootUrl } = await promoted('L-over-ceiling')
      const head = await writeIntoCurrentHead(rootUrl, [await diagramDoc(key, 'dg-1'), await diagramDoc(key, 'dg-2'), await diagramDoc(key, 'dg-3')])
      // The server of an older build projected it without rotating.
      await serve(key, { olderServer: true })
      expect((await fsck(key, rootUrl)).findings.map((finding) => finding.check)).toContain('registry-head-bounded')

      const report = await migrate(key)
      expect(report.currentHead).toMatchObject({ documentId: head.documentId, entries: 3, ceiling: 2, overCeiling: true, queueOwed: false })
      expect(report.status).toBe('needs-migration')
      const applied = await migrate(key, { apply: true })
      expect(applied.applied?.headRotationRequested).toBe(true)
      expect((await migrate(key)).status, 'owed, not yet rotated').toBe('fold-pending')
      expect((await migrate(key, { apply: true })).applied, 'an owed head is not bumped again').toBeNull()

      await serve(key)
      const root = await (async () => {
        const fresh = freshRepo()
        try { return (await findReadyDocument<RootDoc>(fresh, rootUrl)).doc()! } finally { await fresh.shutdown() }
      })()
      expect(root.registryWriteUrl, 'the server rotated the head').not.toBe(head.url)
      expect(root.shardUrls).toContain(head.url)
      const after = await fsck(key, rootUrl)
      expect(after.findings).toEqual([])
      expect((await migrate(key)).status).toBe('clean')
    } finally {
      process.env.AM_REGISTRY_HEAD_CEILING = previousCeiling ?? ''
      if (previousCeiling === undefined) delete process.env.AM_REGISTRY_HEAD_CEILING
    }
  })

  it('an unreachable head already allow-listed registry-shard is re-attached to root.shardUrls as a retired head', async () => {
    const { key, rootUrl, starterId } = await promoted('L-attach')
    const orphan = await orphanHead(key, [await diagramDoc(key, 'dg-retired')])
    const { rows: [static_] } = await db.pool.query<{ source: string }>(
      'SELECT source FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2', [key.landscapeId, key.versionId],
    )
    expect(static_).toBeTruthy()
    await db.pool.query(
      `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'registry-shard')`,
      [key.landscapeId, key.versionId, orphan.documentId],
    )
    // A second such head ALSO lists a diagram the workspace serves: its own
    // pass would project that stale copy, so it is refused, not re-attached.
    const overlapNew = await diagramDoc(key, 'dg-overlap-new')
    const overlapping = await orphanHead(key, [overlapNew, { ...overlapNew, id: starterId, name: 'stale starter' }])
    await db.pool.query(
      `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'registry-shard')`,
      [key.landscapeId, key.versionId, overlapping.documentId],
    )
    await serve(key)
    const refused = await migrate(key)
    expect(refused.status).toBe('blocked')
    expect(refused.orphanHeads.find((entry) => entry.documentId === overlapping.documentId)).toMatchObject({ action: 'refuse' })
    await db.pool.query(
      'DELETE FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3',
      [key.landscapeId, key.versionId, overlapping.documentId],
    )
    // (Out of this workspace for the rest of the case: the head and its DiagramDoc.)
    await db.pool.query('DELETE FROM automerge_document_workspace WHERE document_id = ANY($1::text[])',
      [[overlapping.documentId, idOf(overlapNew.docUrl)]])
    const report = await migrate(key)
    expect(report.orphanHeads[0]).toMatchObject({ documentId: orphan.documentId, action: 'attach-retired-head', allowListKind: 'registry-shard' })
    expect((await migrate(key, { apply: true })).applied?.attached).toEqual([orphan.documentId])
    const fresh = freshRepo()
    try {
      expect((await findReadyDocument<RootDoc>(fresh, rootUrl)).doc()!.shardUrls).toContain(orphan.url)
    } finally { await fresh.shutdown() }
    await serve(key)
    expect(await servedIds(key)).toEqual(['dg-retired', starterId].sort())
    expect((await fsck(key, rootUrl)).status).toBe('clean')
    expect((await migrate(key)).status).toBe('clean')
  })

  it('REFUSES a frozen baseline orphan and an orphan another workspace claims: blocked, and nothing written', async () => {
    const { key } = await promoted('L-refuse')
    const other = await promoted('L-refuse-other')
    const frozen = await orphanHead(key, [await diagramDoc(key, 'dg-frozen')])
    await db.pool.query(
      `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'registry')`,
      [key.landscapeId, key.versionId, frozen.documentId],
    )
    const foreign = world.create<Shard>({ diagrams: {} })
    await world.flush([foreign.documentId])
    await claim(other.key, foreign.documentId)
    await db.pool.query(
      `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'registry-inbox')`,
      [key.landscapeId, key.versionId, foreign.documentId],
    )
    // Claimed by another VERSION of the same landscape (a draft and its base).
    await db.pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, 'V2', 'automerge:other')`, [key.landscapeId])
    const sibling = world.create<Shard>({ diagrams: {} })
    await world.flush([sibling.documentId])
    await claim({ landscapeId: key.landscapeId, versionId: 'V2' }, sibling.documentId)
    await db.pool.query(
      `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'registry-inbox')`,
      [key.landscapeId, key.versionId, sibling.documentId],
    )
    const state = await durableState()
    const applied = await migrate(key, { apply: true })
    expect(applied.status).toBe('blocked')
    expect(applied.applied).toBeNull()
    expect(applied.orphanHeads.map((orphan) => [orphan.documentId, orphan.action]).sort())
      .toEqual([[frozen.documentId, 'refuse'], [foreign.documentId, 'refuse'], [sibling.documentId, 'refuse']].sort())
    expect(await durableState()).toBe(state)

    // A refusal is PER ORPHAN: a migratable orphan next to the refused ones
    // is declared, and the workspace stays reported blocked.
    const fine = await orphanHead(key, [await diagramDoc(key, 'dg-fine')])
    const mixed = await migrate(key, { apply: true })
    expect([mixed.status, mixed.applied?.declared]).toEqual(['blocked', [fine.documentId]])
  })

  it('the apply takes the workspace LIFECYCLE lock: held by another door (a promotion, a demotion), it is refused and writes nothing', async () => {
    const { key } = await promoted('L-locked')
    await orphanHead(key, [await diagramDoc(key, 'dg-locked')])
    const holder = await db.pool.connect()
    try {
      const { rows } = await holder.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1, $2) AS locked', [LIFECYCLE_LOCK_CLASS, lifecycleLockKey(key)],
      )
      expect(rows[0].locked, 'control: the key was free and is now held').toBe(true)
      const state = await durableState()
      const result = await migrateSummaryRegistryHeads({ db: db.pool, repoFactory: freshRepo, workspace: key, apply: true, resolveTimeoutMs: 3_000 })
      expect(result.lockRefused).toEqual([key])
      expect(result.workspaces).toEqual([])
      expect(await durableState()).toBe(state)
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1, $2)', [LIFECYCLE_LOCK_CLASS, lifecycleLockKey(key)])
      holder.release()
    }
    expect((await migrate(key, { apply: true })).applied?.declared, 'released, the same apply runs').toHaveLength(1)
  })

  it('a rotation child still ADMITTED (the root does not name it yet) is the projector\'s to finish: never an orphan, the workspace is fold-pending', async () => {
    const { key } = await promoted('L-rotation')
    const child = await orphanHead(key, [])
    await db.pool.query(
      `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'registry-shard')`,
      [key.landscapeId, key.versionId, child.documentId],
    )
    await db.pool.query(
      `INSERT INTO read_model_registry_head_rotations (landscape_id, version_id, old_document_id, new_document_id, new_url, status)
       VALUES ($1, $2, NULL, $3, $4, 'admitted')`,
      [key.landscapeId, key.versionId, child.documentId, child.url],
    )
    const report = await migrate(key)
    expect(report.orphanHeads).toEqual([])
    expect(report.rotationsInFlight).toEqual([child.documentId])
    expect(report.status).toBe('fold-pending')
    // An abandoned (superseded) child is not an orphan either: the rotation's own.
    await db.pool.query(
      `UPDATE read_model_registry_head_rotations SET status = 'superseded' WHERE new_document_id = $1`, [child.documentId],
    )
    const superseded = await migrate(key)
    expect([superseded.orphanHeads, superseded.rotationsInFlight, superseded.status]).toEqual([[], [], 'clean'])
    await db.pool.query('DELETE FROM read_model_registry_head_rotations WHERE new_document_id = $1', [child.documentId])
    expect((await migrate(key)).orphanHeads.map((entry) => [entry.documentId, entry.action]), 'control: no rotation row, it IS an orphan')
      .toEqual([[child.documentId, 'attach-retired-head']])
  })

  it('B1: an orphan copy is folded as OLDEST: a client edit made before the migration still wins (and an id an unfolded inbox holds is present)', async () => {
    const { key, rootUrl } = await promoted('L-oldest')
    const x = await diagramDoc(key, 'dg-x', 'old name')
    const y = await diagramDoc(key, 'dg-y')
    // An inbox already declared, its document stored, not yet folded: dg-y is in the model.
    const pending = world.create<Shard>({ diagrams: { 'dg-y': y }, registryInbox: 1 })
    await world.flush([pending.documentId])
    const meta = await findReadyDocument<MetaDoc>(world, (await readRoot(rootUrl)).modelMetaUrl!)
    meta.change((doc) => { doc.registryInboxUrls ??= []; doc.registryInboxUrls.push(pending.url) })
    await world.flush([meta.documentId])
    await orphanHead(key, [x, y])
    const report = await migrate(key)
    expect(report.orphanHeads[0]).toMatchObject({ newIds: ['dg-x'], presentIds: 1 })
    await migrate(key, { apply: true })
    await serve(key)
    expect(await headEntryName(rootUrl, 'dg-x')).toBe('old name')
    // Paul's browser renamed dg-x an HOUR ago, offline; its inbox arrives now.
    const late = world.create<Shard & { editedAt: Record<string, Record<string, number>> }>({
      diagrams: { 'dg-x': { ...x, name: 'renamed an hour ago' } },
      registryInbox: 1,
      editedAt: { 'dg-x': { name: Date.now() - 3_600_000 } },
    })
    await world.flush([late.documentId])
    meta.change((doc) => { doc.registryInboxUrls ??= []; doc.registryInboxUrls.push(late.url) })
    await world.flush([meta.documentId])
    await serve(key)
    expect(await headEntryName(rootUrl, 'dg-x'), 'a stamped edit beats the unstamped orphan copy').toBe('renamed an hour ago')
    expect([...(await headListing(key, rootUrl)).values()].every((n) => n === 1)).toBe(true)
  })

  it('workspace-level verdicts: a current head of a baseline kind and a candidate limit BLOCK (nothing written); a declared inbox not yet stored is fold-pending', async () => {
    const { key, rootUrl } = await promoted('L-verdicts')
    await orphanHead(key, [await diagramDoc(key, 'dg-v')])
    const state = await durableState()
    const limited = await migrate(key, { apply: true, candidateLimit: 0 })
    expect([limited.status, limited.blockers.map((blocker) => blocker.code), limited.applied]).toEqual(['blocked', ['candidate-limit'], null])
    const headId = idOf((await readRoot(rootUrl)).registryWriteUrl!)
    await db.pool.query(
      `UPDATE read_model_static_documents SET kind = 'registry' WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [key.landscapeId, key.versionId, headId],
    )
    const frozen = await migrate(key, { apply: true })
    expect([frozen.status, frozen.blockers.map((blocker) => blocker.code), frozen.applied]).toEqual(['blocked', ['current-head-not-writable'], null])
    await db.pool.query(
      `UPDATE read_model_static_documents SET kind = 'registry-shard' WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [key.landscapeId, key.versionId, headId],
    )
    expect(await durableState()).toBe(state)
    await migrate(key, { apply: true })
    await serve(key)
    expect((await migrate(key)).status, 'control: migrated and folded').toBe('clean')
    // Through a CURRENT copy: a stale one that creates the list concurrently
    // with the migration's would hide one of the two lists (measured; see
    // the measure record's notCovered).
    const client = freshRepo()
    try {
      const meta = await findReadyDocument<MetaDoc>(client, (await readRoot(rootUrl)).modelMetaUrl!)
      meta.change((doc) => { doc.registryInboxUrls!.push('automerge:3VZ7Q9a8kGJbiYWCdvAFxM3DnNZr') })
      await client.flush([meta.documentId])
    } finally { await client.shutdown() }
    const waiting = await migrate(key, { resolveTimeoutMs: 500 })
    expect(waiting.status).toBe('fold-pending')
    expect(waiting.declaredInboxes.find((inbox) => inbox.documentId === '3VZ7Q9a8kGJbiYWCdvAFxM3DnNZr')).toMatchObject({ resolved: false })
  })

  it('a new entry whose DiagramDoc never reached storage is reported (folded all the same: the entry is its only record)', async () => {
    const { key } = await promoted('L-nodoc')
    const stored = await diagramDoc(key, 'dg-stored')
    const lost = { ...stored, id: 'dg-lost', docUrl: 'automerge:2dMmnAbCZ6sHxKiX3ACRNNWqyrqk' }
    await orphanHead(key, [stored, lost])
    const report = await migrate(key)
    expect(report.orphanHeads[0]).toMatchObject({ newIds: ['dg-lost', 'dg-stored'], newIdsWithoutDocument: ['dg-lost'] })
  })

  // ── exit (2): a sparse draft, created before the server-owned registry, then migrated ─────

  it('a sparse draft with an older build\'s orphan head passes fsck CLEAN after the migration', async () => {
    const parent = await promoted('L-sparse-parent')
    const draft = { landscapeId: 'L-sparse-parent', versionId: 'D1' }
    const sparse = await createSparseDraftRoot(
      world, parent.rootUrl, parent.key.versionId,
      openBootstrapScope(draft, { kind: 'unfenced', reason: 'no-forker' }),
    )
    await db.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url, parent_version_id, kind) VALUES ($1, $2, $3, $4, 'draft')`,
      [draft.landscapeId, draft.versionId, sparse.rootUrl, parent.key.versionId],
    )
    await markStaticReadModelWorkspace(db.pool, draft, 'sparse-draft', sparse.allowedDocuments, parent.key.versionId)
    for (const documentId of sparse.createdDocumentIds) await claim(draft, documentId)
    await coverWorkspace(db.pool, draft, '0')
    await serve(draft)
    expect((await fsck(draft, sparse.rootUrl)).status, 'anti-void: the draft is clean as created').toBe('clean')

    const orphan = await orphanHead(draft, [await diagramDoc(draft, 'dg-draft-paul')])
    expect((await fsck(draft, sparse.rootUrl)).status).toBe('violations')
    expect((await migrate(draft)).orphanHeads.map((entry) => entry.documentId)).toEqual([orphan.documentId])
    await migrate(draft, { apply: true })
    await serve(draft)
    expect(await servedIds(draft)).toContain('dg-draft-paul')
    const after = await fsck(draft, sparse.rootUrl)
    expect(after.findings).toEqual([])
    expect(after.status).toBe('clean')
  })

  // ── exit (2): a performance fixture, created before the server-owned registry, then migrated ─

  it('a performance fixture with an older build\'s orphan head passes fsck CLEAN after the migration', async () => {
    const key = { landscapeId: 'L-fixture', versionId: 'V1' }
    const plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE,
      tags: Array.from({ length: 4 }, (_, index) => ({
        tagId: `tag-${index}`, value: `Tag ${index}`, color: '#336699',
        groupId: 'group-0', groupName: 'Group 0', catalogRevision: 1,
      })),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 11,
    })
    const fixture = await createSeededWorkspaceRoot(storage, plan, { modelShardSize: 200, registryShardSize: 4 })
    await db.pool.query('INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)', [key.landscapeId, key.versionId, fixture.rootUrl])
    // The seed's own claim batch (`provision.ts`): every document it made.
    for (const url of fixture.documentUrls) await claim(key, idOf(url))
    await coverWorkspace(db.pool, key, '0')
    await materializePerformanceReadModel({
      db: db.pool, key, orgId: 'org-fixture', plan,
      diagramDocumentUrls: fixture.diagramDocumentUrls,
      staticDocumentUrls: performanceWorkspaceTransportDocuments(fixture),
    })
    await serve(key)
    const baseline = await fsck(key, fixture.rootUrl)
    expect(baseline.findings.map((finding) => [finding.check, finding.documentUrl]), 'anti-void: the fixture is clean as created').toEqual([])

    const servedBefore = await servedIds(key)
    const orphan = await orphanHead(key, [await diagramDoc(key, 'dg-fixture-paul')])
    expect((await fsck(key, fixture.rootUrl)).status).toBe('violations')
    expect((await migrate(key)).orphanHeads.map((entry) => entry.documentId)).toEqual([orphan.documentId])
    await migrate(key, { apply: true })
    await serve(key)
    expect(await servedIds(key)).toEqual([...servedBefore, 'dg-fixture-paul'].sort())
    const after = await fsck(key, fixture.rootUrl)
    expect(after.findings).toEqual([])
    expect(after.status).toBe('clean')
  }, 120_000)
})
