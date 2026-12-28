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
 * the static-plane reaper — the static plane reaper against a real PostgreSQL and real
 * Automerge storage, on a performance-seeded summary workspace AGED BY THE
 * REAL STATIC PROJECTOR: object-head rotations (`rotateOverlayHead`) and chain
 * folds (`foldOverlayChain`, minimum chain 2) leave folded heads and folded
 * products out of ModelMeta, and their retention is then moved into the past.
 *
 *  - exit (1): report by default (nothing changes), an exact digest, a wrong
 *    digest refused; an apply removes the segment rows, then the allow-list
 *    and admission rows, with the static cold build cold build `equal` before and after,
 *    and GC — its mark complete — then frees exactly the reaped shards;
 *  - exit (2): a reaped document is answered `overlayReaped` by
 *    `acknowledgeDurableHeads`; a write that reaches a reaped document's
 *    storage is kept by GC and named by the next report;
 *  - exit (4): rows and bytes decrease, fsck reads no orphan and no missing
 *    document, and a client at N-3 — its head past `retain_until` — is kept
 *    by the floor and its late write still lands in `ro_objects`;
 *  - every reason a segment is kept is exercised (listed, retained, floor,
 *    unprojected, in-flight rotation).
 *
 * Skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { readMetaUrl, readMetaUrlsUnion } from '../modelMetaUrls.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE, type PerformanceTagSnapshot } from '../performanceSeed/types.js'
import type { PerformanceWorkspaceResult } from '../performanceSeed/workspace.js'
import { createSeededWorkspaceRoot } from '../testing/seededWorkspace.js'
import { materializePerformanceReadModel, performanceWorkspaceTransportDocuments } from '../performanceSeed/readModel.js'
import { ensureReadModelSchema } from './schema.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { runStaticColdBuild } from './staticColdBuild.js'
import { restoreStaticReapRun, runStaticPlaneReaper, type StaticReaperReport } from './staticPlaneReaper.js'
import type { WorkspaceKey } from './projector.js'
import { ensureMaintenanceSchema } from '../maintenance/schema.js'
import { gcOrphanedDocs } from '../gc.js'
import { acknowledgeDurableHeads } from '../durableHeads.js'
import { fsckWorkspace } from '../maintenance/workspaceFsck.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-reaper'
const ROTATIONS = 7

const tags = (): PerformanceTagSnapshot[] => Array.from({ length: 4 }, (_, index) => ({
  tagId: `tag-${index}`,
  value: `Tag ${index}`,
  color: '#336699',
  groupId: `group-${index % 2}`,
  groupName: `Group ${index % 2}`,
  catalogRevision: 1,
}))

type Json = Record<string, unknown>

interface Internal {
  reloadDescriptors(): Promise<void>
  project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
  rotateOverlayHead(descriptor: Record<string, unknown>, kind: 'object' | 'connection'): Promise<void>
  foldOverlayChain(descriptor: Record<string, unknown>, kind: 'object' | 'connection'): Promise<void>
  descriptors: Map<string, Record<string, unknown>>
}

describe.skipIf(!CONNECTION)('the static plane reaper (Postgres + Automerge)', () => {
  let database: IsolatedSchemaDb
  let storage: PostgresStorageAdapter
  let plan: PerformanceSeedPlan
  let seeded: PerformanceWorkspaceResult
  let run = 0
  let key: WorkspaceKey

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'reaper:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_plane_reaper')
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
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS landscape_versions (
      id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, label TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'named', manifest JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS scopes (
      kind TEXT NOT NULL, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    await ensureMaintenanceSchema(database.pool)
    storage = new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true })
    plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE,
      tags: tags(),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 11,
    })
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    run += 1
    key = { landscapeId: 'ls-reaper', versionId: `v${run}` }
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

  const coldBuild = () => runStaticColdBuild({ db: database.pool, storage, workspace: key })
  const reap = (extra: Partial<Parameters<typeof runStaticPlaneReaper>[0]> = {}): Promise<StaticReaperReport> =>
    runStaticPlaneReaper({ db: database.pool, storage, workspace: key, coldBuild, ...extra })

  const count = async (table: string): Promise<number> => Number((await database.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM ${table} WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )).rows[0]?.n)
  const storageOf = async (ids: readonly string[]) => (await database.pool.query<{ rows: string; bytes: string }>(
    `SELECT count(*)::text AS rows, COALESCE(sum(octet_length(data)), 0)::text AS bytes FROM automerge_storage
      WHERE split_part(key, '/', 1) = ANY($1::text[])`, [[...ids]])).rows[0]!
  const workspaceDocuments = async (): Promise<string[]> => (await database.pool.query<{ document_id: string }>(
    `SELECT document_id FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2
     UNION SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId])).rows.map((row) => row.document_id)
  const storageTotals = async () => (await database.pool.query<{ rows: string; bytes: string }>(
    `SELECT count(*)::text AS rows, COALESCE(sum(octet_length(data)), 0)::text AS bytes FROM automerge_storage`)).rows[0]!

  /** The REAL static projector, driven per pass; folding from a chain of two
   * unless `folds` is false (then the production minimum, which none of these
   * corpora reach: no background fold can move the plane under a witness). */
  async function liveProjector(folds = true) {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const projector = new StaticDeltaProjector(
      repo, database.pool, 250, 10_000, () => true, undefined, undefined, undefined, undefined,
      60_000, 60_000, folds ? 2 : undefined, folds ? 2 : undefined,
    )
    const internal = projector as unknown as Internal
    await internal.reloadDescriptors()
    const find = async <T>(url: string) => {
      const handle = await repo.find<T>(url as AutomergeUrl)
      await handle.whenReady()
      return handle
    }
    const metaDescriptor = () => [...internal.descriptors.values()].find((d) => (
      d.kind === 'model-meta' && d.landscapeId === key.landscapeId && d.versionId === key.versionId))!
    // Settled = TWO consecutive rounds with nothing owed, a beat apart: a
    // forward or a fold the previous pass scheduled lands between them.
    const settle = async () => {
      let quiet = 0
      for (let round = 0; round < 24; round += 1) {
        await repo.flush()
        await new Promise((resolve) => setTimeout(resolve, 25))
        await internal.reloadDescriptors()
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
        if (!rows.length) {
          quiet += 1
          if (quiet >= 2) return
          continue
        }
        quiet = 0
        const meta = metaDescriptor()
        if (!rows.some((row) => row.kind === 'model-meta')) {
          rows.unshift({ document_id: String(meta.documentId), kind: 'model-meta', entity_id: null })
        }
        for (const row of rows) {
          const handle = await find<unknown>(`automerge:${row.document_id}`)
          await internal.project({
            ...key, documentId: row.document_id, kind: row.kind, entityId: row.entity_id, orgId: ORG,
          }, handle)
        }
      }
      throw new Error('the static projector did not settle in 24 rounds')
    }
    const meta = async () => {
      const root = await find<Json>(seeded.rootUrl)
      return find<Json>(String(root.doc()!.modelMetaUrl))
    }
    const currentObjectHead = async () => readMetaUrl((await meta()).doc() as never, 'editsObjectShardUrl')!
    const stop = async () => {
      await projector.stop()
      await repo.shutdown().catch(() => undefined)
    }
    return { repo, internal, find, settle, meta, metaDescriptor, currentObjectHead, stop }
  }

  type Live = Awaited<ReturnType<typeof liveProjector>>

  /** One round of real use: an edit on the current object head, projected; a
   * rotation; a fold of the retired chain. Returns the head that was rotated
   * out (the head a client offline since then still writes into). */
  async function ageOneRound(live: Live, round: number): Promise<string> {
    const headUrl = await live.currentObjectHead()
    const head = await live.find<{ objects: Record<string, Json> }>(headUrl)
    const object = plan.objectAt(round + 2)
    head.change((doc) => {
      doc.objects[object.id] = JSON.parse(JSON.stringify({ ...object, name: `Round ${round}` }))
    })
    await live.settle()
    const descriptor = live.internal.descriptors.get(headUrl.slice('automerge:'.length))!
    expect(descriptor, `control: the head of round ${round} is a descriptor`).toBeDefined()
    await live.internal.rotateOverlayHead(descriptor, 'object')
    await live.settle()
    await live.internal.foldOverlayChain(live.metaDescriptor(), 'object')
    await live.settle()
    expect(await live.currentObjectHead(), `control: round ${round} rotated`).not.toBe(headUrl)
    return headUrl.slice('automerge:'.length)
  }

  /** Every retired segment past its window, and the storage past GC's age
   * floor: the corpus as it reads ROTATIONS * 30 days later. */
  async function age(): Promise<void> {
    await database.pool.query(
      `UPDATE read_model_overlay_segments SET retain_until = now() - interval '1 day',
              retired_at = COALESCE(retired_at, now()) - interval '31 days'
        WHERE landscape_id = $1 AND version_id = $2 AND NOT is_current AND retain_until IS NOT NULL`,
      [key.landscapeId, key.versionId],
    )
    await database.pool.query(`UPDATE automerge_storage SET updated_at = now() - interval '2 days'`)
  }

  async function listedIds(live: Live): Promise<Set<string>> {
    const doc = (await live.meta()).doc()
    const ids = new Set<string>()
    for (const field of ['objectShardUrls', 'editsObjectShardUrls', 'connectionShardUrls', 'editsConnectionShardUrls'] as const) {
      for (const url of readMetaUrlsUnion(doc, field) ?? []) ids.add(url.slice('automerge:'.length))
    }
    return ids
  }

  /** fsck's document-graph findings (orphaned, present, admitted), by url. */
  const graphFindingUrls = async (): Promise<Set<string>> => {
    const repo = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [] })
    try {
      const report = await fsckWorkspace(database.pool, repo, key, seeded.rootUrl)
      expect(report.checksRun, 'control: fsck walked the graph').toContain('document-orphaned')
      return new Set(report.findings
        .filter((f) => ['document-orphaned', 'document-present', 'document-admitted'].includes(f.check))
        .map((f) => String(f.documentUrl)))
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }

  const gc = async (options: { reportOnly: boolean; expectedCandidateDigest?: string }) => {
    const repo = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [] })
    try {
      return await gcOrphanedDocs(repo, {
        db: database.pool, minimumAgeMs: 24 * 60 * 60 * 1_000, includeCandidateDocumentIds: options.reportOnly, ...options,
      })
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }

  it('exits (1), (2) and (4): report, digest, apply under the cold build witness, GC frees exactly the reaped shards, the floor keeps the client at N-3', async () => {
    // The aging projector is STOPPED before the reaper runs: its meta passes
    // schedule folds on its own tail, and a fold publishing during the cold
    // build makes the witness read `inconclusive` (the plane moved).
    let rotatedOut: string[] = []
    let listed: Set<string>
    // fsck's graph findings on the SEED: the performance fixture keeps most
    // base shards in `ModelMeta.staticBaseline`, which fsck does not walk, so
    // they read `document-orphaned` before anything ran (a false positive of
    // the fixture, the static-plane checks and alerts). The reaper is judged against this baseline.
    const seedFindings = await graphFindingUrls()
    const aging = await liveProjector()
    try {
      for (let round = 0; round < ROTATIONS; round += 1) rotatedOut.push(await ageOneRound(aging, round))
      await aging.settle()
      listed = await listedIds(aging)
    } finally {
      await aging.stop()
    }
    // What the aging left owed (a save after its last settle), projected by a
    // projector that schedules no fold.
    const quiet = await liveProjector(false)
    try {
      await quiet.settle()
    } finally {
      await quiet.stop()
    }
    rotatedOut = rotatedOut.reverse() // [N-1, N-2, …]
    const unlistedHeads = rotatedOut.filter((id) => !listed.has(id))
    expect(unlistedHeads.length, 'control: folds took old heads out of ModelMeta').toBeGreaterThanOrEqual(4)
    await age()

    // Aged, before the reap: the seed's findings plus exactly the segments the
    // reaper will take — unlisted, past their window, outside the floor.
    const agedFindings = await graphFindingUrls()
    const segmentsBefore = await count('read_model_overlay_segments')
    const allowBefore = await count('read_model_static_documents')
    const admissionsBefore = await count('automerge_document_workspace')
    const storageBefore = await storageTotals()
    const gcBefore = await gc({ reportOnly: true })
    expect(gcBefore.aborted, 'control: GC marks completely before').toBe(false)

    // ── report by default ────────────────────────────────────────────────
    const report = await reap({ coldBuild: undefined })
    expect(report.mode).toBe('report')
    expect(report.outcome).toBe('reported')
    expect(report.digest).toMatch(/^[0-9a-f]{64}$/)
    const candidates = new Set(report.candidates.map((c) => c.documentId))
    // The floor: N-1, N-2, N-3 are kept even past retain_until …
    for (const id of rotatedOut.slice(0, 3)) expect(candidates.has(id), `floor keeps ${id}`).toBe(false)
    // … and every older head that left ModelMeta is reaped.
    for (const id of rotatedOut.slice(3)) {
      if (!listed.has(id)) expect(candidates.has(id), `the unlisted head ${id} is a candidate`).toBe(true)
    }
    for (const id of candidates) expect(listed.has(id), `a listed segment is never a candidate: ${id}`).toBe(false)
    expect([...agedFindings].filter((url) => !seedFindings.has(url)).sort(), 'the aged orphans are the candidates')
      .toEqual([...candidates].map((id) => `automerge:${id}`).sort())
    expect(report.kept.floor ?? 0, 'control: the floor kept something').toBeGreaterThan(0)
    expect(report.kept.listed ?? 0, 'control: a listed segment was kept').toBeGreaterThan(0)
    expect(report.storage.bytes, 'the bytes GC would free').toBeGreaterThan(0)
    expect(await count('read_model_overlay_segments'), 'a report removes nothing').toBe(segmentsBefore)
    expect(await count('automerge_document_workspace')).toBe(admissionsBefore)

    // ── a wrong digest is refused ────────────────────────────────────────
    const wrong = await reap({ apply: true, expectedDigest: '0'.repeat(64) })
    expect(wrong.outcome).toBe('refused')
    expect(await count('read_model_overlay_segments')).toBe(segmentsBefore)

    // ── apply ────────────────────────────────────────────────────────────
    const applied = await reap({ apply: true, expectedDigest: report.digest!, pageSize: 2 })
    expect(applied.outcome, JSON.stringify({ reason: applied.reason, witness: applied.witness })).toBe('applied')
    expect(applied.witness).toEqual({ before: 'equal', after: 'equal' })
    expect(applied.reaped).toBe(candidates.size)
    expect(applied.pages.length, 'paged').toBe(Math.ceil(candidates.size / 2))
    expect(applied.maxPageHoldMs).not.toBeNull()
    expect(await count('read_model_overlay_segments')).toBe(segmentsBefore - candidates.size)
    expect(await count('read_model_static_documents')).toBeLessThan(allowBefore)
    expect(await count('automerge_document_workspace')).toBe(admissionsBefore - candidates.size)
    const named = new Set(await workspaceDocuments())
    for (const id of candidates) expect(named.has(id), `no admission or allow-list row names ${id}`).toBe(false)
    const tombstones = (await database.pool.query<{ released: boolean; restore: unknown }>(
      `SELECT released_at IS NOT NULL AS released, restore FROM read_model_static_reaped_documents
        WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])).rows
    expect(tombstones).toHaveLength(candidates.size)
    expect(tombstones.every((row) => row.released && row.restore === null), 'released after the witness').toBe(true)

    // ── exit (2): the server answers a returning client `overlayReaped` ──
    const someReaped = [...candidates][0]!
    const floorKept = rotatedOut[2]!
    const live = await liveProjector()
    const answers = await acknowledgeDurableHeads(live.repo, database.pool, key, [
      { documentId: someReaped, heads: ['a'.repeat(64)] },
      { documentId: floorKept, heads: ['b'.repeat(64)] },
    ])
    expect(answers.find((a) => a.documentId === someReaped)).toMatchObject({ durable: false, overlayReaped: true })
    expect(answers.find((a) => a.documentId === floorKept)?.overlayReaped).toBeUndefined()

    // ── GC: complete mark, and exactly the reaped shards become candidates ──
    const gcAfter = await gc({ reportOnly: true })
    expect(gcAfter.aborted).toBe(false)
    const before = new Set(gcBefore.candidateDocumentIds ?? [])
    const fresh = (gcAfter.candidateDocumentIds ?? []).filter((id) => !before.has(id)).sort()
    expect(fresh, 'GC frees exactly what was reaped').toEqual([...candidates].filter((id) => !before.has(id)).sort())
    const swept = await gc({ reportOnly: false, expectedCandidateDigest: gcAfter.candidateDigest! })
    expect(swept.deleted).toBe(gcAfter.proposedDeletions)
    expect(Number((await storageOf([...candidates])).rows), 'the reaped shards are gone').toBe(0)
    const storageAfter = await storageTotals()
    expect(Number(storageAfter.bytes)).toBeLessThan(Number(storageBefore.bytes))
    expect(Number(storageAfter.rows)).toBeLessThan(Number(storageBefore.rows))

    // ── the read model, fsck, and the client at N-3 ──────────────────────
    expect((await coldBuild()).outcome, 'cold build after GC').toBe('equal')
    const afterFindings = await graphFindingUrls()
    expect([...afterFindings].sort(), 'after the reap and GC, fsck reads the seed\'s findings and nothing else')
      .toEqual([...seedFindings].sort())

    const n3 = await live.find<{ objects: Record<string, Json>; writeBatchIds?: string[] }>(`automerge:${floorKept}`)
    const late = plan.objectAt(1)
    // As a client writes (protocol v2, `writeEditsShards`): the edit AND a
    // fresh batch id. Without the id, a head that already carries forwarded
    // batch ids reads as having nothing pending (the harness's own flake,
    // measured 2 in 6 before this line).
    n3.change((doc) => {
      doc.objects[late.id] = JSON.parse(JSON.stringify({ ...late, name: 'Written offline at N-3' }))
      if (!doc.writeBatchIds) doc.writeBatchIds = []
      doc.writeBatchIds.push('overlay-object-late-at-n3')
    })
    // A plain loop, never `expect.poll` around `settle`: overlapping attempts
    // would project the same documents concurrently.
    const lateName = async () => (await database.pool.query<{ name: string }>(
      `SELECT name FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
      [key.landscapeId, key.versionId, late.id])).rows[0]?.name
    for (let attempt = 0; attempt < 20 && await lateName() !== 'Written offline at N-3'; attempt += 1) {
      await live.settle()
    }
    expect(await lateName(), 'the late write of the client at N-3 is forwarded').toBe('Written offline at N-3')
    await live.stop()
  }, 600_000)

  it('keeps what it must: a queued late write, an in-flight rotation, a window not yet over; a late write to a reaped document is kept by GC and reported', async () => {
    const live = await liveProjector()
    try {
      for (let round = 0; round < 12; round += 1) await ageOneRound(live, round)
    } finally {
      await live.stop()
    }
    await age()
    const first = await reap({ coldBuild: undefined })
    const ids = first.candidates.map((c) => c.documentId)
    expect(ids.length, 'control: enough candidates for every reason').toBeGreaterThanOrEqual(10)
    const [unprojected, inFlight, retained, forwarding, protocol, foreign, unexpected, unretained] = ids
    // A forward in flight, an ordinary-head retirement naming the document
    //, an admission to another workspace, an
    // allow-list row of another kind, a window never set (NULL = retained).
    await database.pool.query(
      `INSERT INTO read_model_overlay_batch_acks (landscape_id, version_id, batch_id, document_id, collection, status)
       VALUES ($1, $2, 'batch-forwarding', $3, 'object', 'forwarding')`, [key.landscapeId, key.versionId, forwarding])
    // (A registry fold row; the retirement rows of the same clause sit behind
    // the adopt protocol's lock-order guard, which a fixture cannot satisfy.)
    await database.pool.query(
      `INSERT INTO read_model_registry_folds (landscape_id, version_id, diagram_id, source_document_id, head_document_id)
       VALUES ($1, $2, 'diagram-folded-here', 'an-inbox', $3)`, [key.landscapeId, key.versionId, protocol])
    await database.pool.query(
      `UPDATE automerge_document_workspace SET version_id = 'another-version' WHERE document_id = $1`, [foreign])
    await database.pool.query(
      `UPDATE read_model_static_documents SET kind = 'object-base' WHERE document_id = $1`, [unexpected])
    await database.pool.query(
      `UPDATE read_model_overlay_segments SET retain_until = NULL WHERE document_id = $1`, [unretained])
    await database.pool.query(
      `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision)
       VALUES ($1, $2, $3, 1, 0)
       ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE
         SET revision = read_model_static_document_queue.projected_revision + 1`,
      [key.landscapeId, key.versionId, unprojected])
    await database.pool.query(
      `INSERT INTO read_model_overlay_rotations (landscape_id, version_id, collection, old_document_id, new_document_id, new_segment_url, status)
       VALUES ($1, $2, 'object', $3, 'unpublished-child', 'automerge:unpublished-child', 'admitted')`,
      [key.landscapeId, key.versionId, inFlight])
    await database.pool.query(
      `UPDATE read_model_overlay_segments SET retain_until = now() + interval '1 day'
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, retained])
    const second = await reap({ coldBuild: undefined })
    const still = new Set(second.candidates.map((c) => c.documentId))
    const kept = ids.filter((id) => !still.has(id))
    expect(kept.sort()).toEqual([unprojected, inFlight, retained, forwarding, protocol, foreign, unexpected, unretained].sort())
    expect(second.kept.unprojected).toBe(1)
    expect(second.kept['rotation-in-flight']).toBe(1)
    expect(second.kept.forwarding).toBe(1)
    expect(second.kept['protocol-row']).toBe(1)
    expect(second.kept['foreign-admission']).toBe(1)
    expect(second.kept['unexpected-kind']).toBe(1)
    expect((second.kept.retained ?? 0) - (first.kept.retained ?? 0), 'retain_until in the future, and NULL').toBe(2)

    // An apply whose plan moved under it re-judges each page: a late write
    // queued between the plan and the page keeps its segment.
    const victim = second.candidates[0]!.documentId
    // The witness is exercised for real in the first case; here the queue
    // rows this case rewrites would make a real cold build read the plane as
    // moving, which is not what is under test.
    const applied = await reap({
      apply: true,
      expectedDigest: second.digest!,
      coldBuild: async () => ({ outcome: 'equal' }),
      beforeApply: async () => {
        await database.pool.query(
          `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision)
           VALUES ($1, $2, $3, 1, 0)
           ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE
             SET revision = read_model_static_document_queue.projected_revision + 1`,
          [key.landscapeId, key.versionId, victim])
      },
    })
    expect(applied.outcome).toBe('applied')
    expect(applied.reaped).toBe(second.candidates.length - 1)
    expect((await database.pool.query(
      `SELECT 1 FROM read_model_overlay_segments WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [key.landscapeId, key.versionId, victim])).rows, 'the page re-judged the moved segment').toHaveLength(1)

    // A write reaching a reaped document after the reap: GC keeps it, the
    // next report names it.
    const reaped = second.candidates.find((c) => c.documentId !== victim)!.documentId
    await database.pool.query(`INSERT INTO automerge_storage (key, data) VALUES ($1, '\\x00'::bytea)`, [`${reaped}/incremental/late`])
    await database.pool.query(`UPDATE automerge_storage SET updated_at = now() - interval '2 days'`)
    const gcReport = await gc({ reportOnly: true })
    expect(gcReport.candidateDocumentIds).not.toContain(reaped)
    expect(gcReport.reapedKeptLateWrite).toBe(1)
    const third = await reap({ coldBuild: undefined })
    expect(third.lateWrites).toEqual([reaped])

    // A write that raced the page can leave a queue row for a document off the
    // allow-list (its enqueue read the row before the page deleted it). No
    // projector consumes it; the next apply deletes it.
    await database.pool.query(
      `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision)
       VALUES ($1, $2, $3, 1, 0)`, [key.landscapeId, key.versionId, reaped])
    const fourth = await reap({ apply: true, coldBuild: async () => ({ outcome: 'equal' }) })
    expect(fourth.orphanQueueRows).toBe(1)
    expect(Number((await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_static_document_queue WHERE document_id = $1`, [reaped])).rows[0]!.n)).toBe(0)
  }, 600_000)

  // the PostgreSQL home guards (rebase onto the static-plane ageing work): every KEEP column of the verdict used to sit
  // behind a presence probe answering `false` when its table was absent.
  // For the three protocol_row tables the apply reads them nowhere else, so
  // an absent one let the apply DELETE a segment a protocol row still holds;
  // for the clear-scan table the apply already failed (it copies its rows),
  // and only the plan and its digest were wrong. The snapshot witness
  // (`landscape_versions`, GLOBAL) was probed the same way in the plan. Now
  // each fails the plan and the apply loudly, and nothing is removed. Each
  // case is RED with its probe put back: the plan resolves instead of
  // rejecting.
  it.each([
    'read_model_overlay_clear_scans',
    'read_model_ordinary_head_retirements',
    'read_model_registry_folds',
    'read_model_registry_head_rotations',
    // GLOBAL: a snapshot naming a document keeps it.
    'landscape_versions',
  ])('an absent %s fails the reap loudly and removes nothing (no silent fallback)', async (table) => {
    const live = await liveProjector()
    try {
      for (let round = 0; round < 12; round += 1) await ageOneRound(live, round)
    } finally {
      await live.stop()
    }
    await age()
    const control = await reap({ coldBuild: undefined })
    expect(control.candidates.length, 'control: the same plane has reapable segments').toBeGreaterThan(0)
    const segments = await count('read_model_overlay_segments')
    const stored = await storageTotals()
    const absent = `qa_absent_${table.replace(/^read_model_/, '')}`
    await database.pool.query(`ALTER TABLE ${table} RENAME TO ${absent}`)
    let failure: unknown
    try {
      await expect(reap({ coldBuild: undefined })).rejects.toThrow(new RegExp(table))
      await expect(reap({ apply: true, coldBuild: async () => ({ outcome: 'equal' }) }))
        .rejects.toThrow(new RegExp(table))
    } catch (error) {
      failure = error
    } finally {
      // Put back before anything else, and never let a failure here hide the
      // assertion's own failure.
      await database.pool.query(`ALTER TABLE ${absent} RENAME TO ${table}`)
        .catch((error: unknown) => { failure ??= error })
    }
    if (failure) throw failure
    expect(await count('read_model_overlay_segments')).toBe(segments)
    expect(await storageTotals()).toEqual(stored)
  }, 600_000)

  it('a failed after-witness puts every removed row back; an abandoned run is restored by the next apply', async () => {
    const live = await liveProjector()
    try {
      for (let round = 0; round < 6; round += 1) await ageOneRound(live, round)
    } finally {
      await live.stop()
    }
    await age()
    const snapshot = async () => (await database.pool.query<{ t: string }>(
      `SELECT (SELECT string_agg(document_id || ':' || md5(segment::text), ',' ORDER BY document_id)
                 FROM read_model_overlay_segments segment WHERE landscape_id = $1 AND version_id = $2)
           || '|' || (SELECT string_agg(document_id || ':' || kind, ',' ORDER BY document_id)
                 FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2)
           || '|' || (SELECT string_agg(document_id, ',' ORDER BY document_id)
                 FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2)
           || '|' || COALESCE((SELECT string_agg(document_id || ':' || md5(q::text), ',' ORDER BY document_id)
                 FROM read_model_static_document_queue q WHERE landscape_id = $1 AND version_id = $2), '')
           || '|' || COALESCE((SELECT string_agg(document_id || ':' || md5(st::text), ',' ORDER BY document_id)
                 FROM read_model_static_document_state st WHERE landscape_id = $1 AND version_id = $2), '')
           || '|' || COALESCE((SELECT string_agg(document_id || ':' || entity_id || ':' || md5(b::text), ',' ORDER BY document_id, entity_id)
                 FROM read_model_overlay_entity_bases b WHERE landscape_id = $1 AND version_id = $2), '') AS t`,
      [key.landscapeId, key.versionId])).rows[0]!.t
    const before = await snapshot()
    expect(before.split('|')[3], 'control: the snapshot sees queue rows').not.toBe('')
    // A stale maintenance fence: the first page refuses, nothing is removed.
    const stale = await reap({
      apply: true,
      coldBuild: async () => ({ outcome: 'equal' }),
      fence: { job: 'static_plane_reaper', token: 'a-token-nobody-holds', landscapeId: key.landscapeId, versionId: key.versionId },
    }).catch((error: unknown) => error)
    expect(String(stale)).toContain('stale')
    expect(await snapshot(), 'a stale fence removes nothing').toBe(before)
    // A cold build that does not read `equal` BEFORE refuses the apply.
    const refusedBefore = await reap({ apply: true, coldBuild: async () => ({ outcome: 'differs', reason: 'injected' }) })
    expect(refusedBefore.outcome).toBe('refused')
    expect(refusedBefore.reason).toContain('cold build before: differs')
    expect(await snapshot(), 'nothing removed without the witness').toBe(before)
    let calls = 0
    const failed = await reap({
      apply: true,
      coldBuild: async () => { calls += 1; return calls === 1 ? { outcome: 'equal' } : { outcome: 'differs', reason: 'injected' } },
    })
    expect(failed.outcome).toBe('witness-failed')
    expect(await snapshot(), 'every row is back').toBe(before)
    expect(await count('read_model_static_reaped_documents')).toBe(0)

    // A run that stopped between a page and its witness (the process died):
    // its tombstones are unreleased. GC keeps their storage; the next apply
    // restores them before it plans.
    const stopped = await reap({
      apply: true,
      coldBuild: async () => {
        calls += 1
        if (calls === 4) throw new Error('process died')
        return { outcome: 'equal' }
      },
    }).catch((error: unknown) => error)
    expect(String(stopped)).toContain('process died')
    expect(await count('read_model_static_reaped_documents'), 'control: the stopped run left tombstones').toBeGreaterThan(0)
    const gcReport = await gc({ reportOnly: true })
    const unreleased = (await database.pool.query<{ document_id: string }>(
      `SELECT document_id FROM read_model_static_reaped_documents WHERE released_at IS NULL`)).rows.map((row) => row.document_id)
    for (const id of unreleased) expect(gcReport.candidateDocumentIds, `GC keeps unreleased ${id}`).not.toContain(id)
    // An UNRELEASED tombstone is not yet an answer: its run may put it back.
    const ackRepo = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [] })
    try {
      const answers = await acknowledgeDurableHeads(ackRepo, database.pool, key, [{ documentId: unreleased[0]!, heads: ['c'.repeat(64)] }])
      expect(answers[0]?.overlayReaped, 'no overlayReaped before the witness released it').toBeUndefined()
    } finally {
      await ackRepo.shutdown().catch(() => undefined)
    }

    // Durability review B1: a restore that commits WHILE GC marks. GC reads
    // the static manifest; the restore then swaps the tombstones back for
    // their rows; GC's later reads see no tombstone. With the manifest and the
    // tombstones read in ONE statement, the documents stay marked.
    const restoreRunId = (await database.pool.query<{ run_id: string }>(
      `SELECT DISTINCT run_id FROM read_model_static_reaped_documents WHERE released_at IS NULL`)).rows[0]!.run_id
    let restoredMidMark = 0
    const racing = new Proxy(database.pool, {
      get(target, property, receiver) {
        if (property !== 'query') return Reflect.get(target, property, receiver)
        return async (text: unknown, ...rest: unknown[]) => {
          const result = await (target.query as (...a: unknown[]) => Promise<unknown>).call(target, text, ...rest)
          if (typeof text === 'string' && text.includes('FROM automerge_document_workspace')
            && text.includes('FROM read_model_static_documents') && restoredMidMark === 0) {
            restoredMidMark = await restoreStaticReapRun(database.pool, key, restoreRunId)
          }
          return result
        }
      },
    })
    const markRepo = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [] })
    try {
      const raced = await gcOrphanedDocs(markRepo, {
        db: racing as never, minimumAgeMs: 24 * 60 * 60 * 1_000, reportOnly: true, includeCandidateDocumentIds: true,
      })
      expect(restoredMidMark, 'control: the restore committed inside the mark').toBe(unreleased.length)
      for (const id of unreleased) expect(raced.candidateDocumentIds, `GC keeps ${id} restored mid-mark`).not.toContain(id)
    } finally {
      await markRepo.shutdown().catch(() => undefined)
    }
    expect(await snapshot(), 'the restore put every row back').toBe(before)

    // Stopped again, then the next apply settles the abandoned run first.
    const stoppedAgain = await reap({
      apply: true,
      coldBuild: async () => {
        calls += 1
        if (calls === 6) throw new Error('process died again')
        return { outcome: 'equal' }
      },
    }).catch((error: unknown) => error)
    expect(String(stoppedAgain)).toContain('process died again')
    const abandoned = await count('read_model_static_reaped_documents')
    expect(abandoned, 'control: abandoned tombstones').toBeGreaterThan(0)
    const next = await reap({ apply: true, coldBuild: async () => ({ outcome: 'equal' }) })
    expect(next.abandonedRestored).toBe(abandoned)
    expect(next.outcome).toBe('applied')

    // Correctness review B1: a reaped document is never admitted again —
    // whichever path claims it (the sync gate's claim for a minted id).
    const reapedId = next.candidates[0]!.documentId
    const claimed = await database.pool.query(
      `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id)
       VALUES ($1, $2, $3) ON CONFLICT (document_id) DO NOTHING RETURNING document_id`,
      [reapedId, key.landscapeId, key.versionId])
    expect(claimed.rows, 'the admission guard refused the claim').toEqual([])

    // Round-2 review M1: a claim that started WHILE a page held the admission
    // row (a BEFORE trigger has run by then) waits on it, and must still fail
    // once the page commits its tombstone.
    const raceId = 'race-reaped-document-0000000000000000'
    await database.pool.query(
      `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)`,
      [raceId, key.landscapeId, key.versionId])
    const page = await database.pool.connect()
    try {
      await page.query('BEGIN')
      await page.query(`DELETE FROM automerge_document_workspace WHERE document_id = $1`, [raceId])
      await page.query(
        `INSERT INTO read_model_static_reaped_documents (landscape_id, version_id, document_id, collection, run_id, retain_until, released_at)
         VALUES ($1, $2, $3, 'object', 'race', now(), now())`, [key.landscapeId, key.versionId, raceId])
      const racingClaim = database.pool.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id)
         VALUES ($1, $2, $3) ON CONFLICT (document_id) DO NOTHING RETURNING document_id`,
        [raceId, key.landscapeId, key.versionId]).then((result) => result.rows, (error: unknown) => error)
      await new Promise((resolve) => setTimeout(resolve, 300))
      await page.query('COMMIT')
      const outcome = await racingClaim
      expect(String(outcome), 'the claim that waited on the page fails').toMatch(/reaped/)
    } finally {
      page.release()
    }
    expect((await database.pool.query(`SELECT 1 FROM automerge_document_workspace WHERE document_id = $1`, [raceId])).rows)
      .toEqual([])
  }, 600_000)

  it('the root witness reads the versions that may share the documents: a draft or fork of the workspace, and a summary workspace based on it', async () => {
    const live = await liveProjector()
    try {
      for (let round = 0; round < 6; round += 1) await ageOneRound(live, round)
    } finally {
      await live.stop()
    }
    await age()
    const first = await reap({ coldBuild: undefined })
    expect(first.candidates.length, 'control: two candidates').toBeGreaterThanOrEqual(2)
    const [forDraft, forBased] = first.candidates.map((c) => c.documentId)
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const draftRoot = repo.create<Json>({ note: `a fork that still names automerge:${forDraft}` })
    const basedRoot = repo.create<Json>({ note: `a draft based on it naming automerge:${forBased}` })
    await repo.flush()
    await repo.shutdown()
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url, parent_version_id) VALUES ($1, $2, $3, $4)`,
      [key.landscapeId, `${key.versionId}-fork`, draftRoot.url, key.versionId])
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`,
      [key.landscapeId, `${key.versionId}-based`, basedRoot.url])
    await database.pool.query(
      `INSERT INTO read_model_static_workspaces (landscape_id, version_id, source, base_version_id) VALUES ($1, $2, 'test', $3)`,
      [key.landscapeId, `${key.versionId}-based`, key.versionId])
    const second = await reap({ coldBuild: undefined })
    const still = new Set(second.candidates.map((c) => c.documentId))
    expect(still.has(forDraft!), 'named by a fork of the workspace').toBe(false)
    expect(still.has(forBased!), 'named by a summary workspace based on it').toBe(false)
    expect((second.kept.listed ?? 0) - (first.kept.listed ?? 0)).toBe(2)
    expect(second.candidates.length).toBe(first.candidates.length - 2)
  }, 600_000)
})
