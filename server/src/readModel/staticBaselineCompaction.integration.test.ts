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
 * the static-plane ageing work step 3 — the compaction REPORT, the operator's refill and the forced
 * re-seed, on a performance-seeded summary workspace (real PostgreSQL, real
 * Automerge storage) whose chain the REAL static projector produced: rotations
 * and a fold, so the segment rows read here are the ones production writes.
 * Skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { readMetaUrl, readMetaUrls } from '../modelMetaUrls.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE } from '../performanceSeed/types.js'
import type { PerformanceWorkspaceResult } from '../performanceSeed/workspace.js'
import { createSeededWorkspaceRoot } from '../testing/seededWorkspace.js'
import { materializePerformanceReadModel, performanceWorkspaceTransportDocuments } from '../performanceSeed/readModel.js'
import { refillStaticBaseline } from '../maintenance/staticBaselineRefill.js'
import { finalizePerformanceStatic } from '../performanceSeed/finalizeStatic.js'
import { ensureReadModelSchema } from './schema.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { reportStaticBaselineCompaction } from './staticBaselineCompaction.js'
import { seedStaticBaseline } from './staticBaselineSeed.js'
import { registerStaticReadModelDocuments } from './staticWorkspace.js'
import type { WorkspaceKey } from './projector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-compaction'
type Json = Record<string, unknown>

interface Internal {
  reloadDescriptors(): Promise<void>
  project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
  rotateOverlayHead(descriptor: Record<string, unknown>, kind: 'object' | 'connection'): Promise<void>
  foldOverlayChain(descriptor: Record<string, unknown>, kind: 'object' | 'connection'): Promise<void>
  descriptors: Map<string, Record<string, unknown>>
}

describe.skipIf(!CONNECTION)('the static baseline compaction report and refill (Postgres + Automerge)', () => {
  let database: IsolatedSchemaDb
  let storage: PostgresStorageAdapter
  let plan: PerformanceSeedPlan
  let seeded: PerformanceWorkspaceResult
  let run = 0
  let key: WorkspaceKey

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'compaction:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_compaction')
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
    storage = new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true })
    plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE,
      tags: Array.from({ length: 4 }, (_, index) => ({
        tagId: `tag-${index}`, value: `Tag ${index}`, color: '#336699',
        groupId: `group-${index % 2}`, groupName: `Group ${index % 2}`, catalogRevision: 1,
      })),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 11,
    })
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    run += 1
    key = { landscapeId: 'ls-compaction', versionId: `v${run}` }
    seeded = await createSeededWorkspaceRoot(storage, plan, { modelShardSize: 200, registryShardSize: 4 })
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`,
      [key.landscapeId, key.versionId, seeded.rootUrl],
    )
    await materializePerformanceReadModel({
      db: database.pool, key, orgId: ORG, plan,
      diagramDocumentUrls: seeded.diagramDocumentUrls,
      staticDocumentUrls: performanceWorkspaceTransportDocuments(seeded),
    })
  }, 120_000)

  const q = async <R extends Json>(sql: string, params: unknown[] = [key.landscapeId, key.versionId]) =>
    (await database.pool.query<R>(sql, params)).rows
  const report = (extra: Partial<Parameters<typeof reportStaticBaselineCompaction>[0]> = {}) =>
    reportStaticBaselineCompaction({ db: database.pool, storage, workspace: key, sealedAt: 3, minSealed: 2, ...extra })
  const refill = (extra: Partial<Parameters<typeof refillStaticBaseline>[0]> = {}) =>
    refillStaticBaseline({ db: database.pool, storage, workspace: key, ...extra })

  /** Every row and every stored chunk this workspace owns, as one value. */
  async function worldOf(): Promise<Json> {
    const tables = ['read_model_overlay_segments', 'read_model_static_documents', 'read_model_static_baseline_entities',
      'read_model_static_baseline_seeds', 'read_model_static_workspaces', 'ro_objects', 'ro_connections']
    const world: Json = {}
    for (const table of tables) {
      world[table] = (await q(`SELECT md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest
        FROM ${table} t WHERE landscape_id = $1 AND version_id = $2`))[0]!.digest
    }
    world.storage = (await q(`SELECT md5(string_agg(key || md5(data), '|' ORDER BY key)) AS digest FROM automerge_storage`, []))[0]!.digest
    return world
  }

  /** Three retired heads (3 entities each, overlapping by one), then a fold of
   * the two oldest into a product, then the head. Returns listed ids, in order. */
  async function age(options: { fold?: boolean; newObject?: boolean; emptyFirst?: boolean } = {}): Promise<string[]> {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const projector = new StaticDeltaProjector(
      repo, database.pool, 250, 10_000, () => true, undefined, undefined, undefined, undefined,
      60_000, 60_000, options.fold ? 2 : undefined, options.fold ? 2 : undefined,
    )
    const internal = projector as unknown as Internal
    const find = async <T>(url: string) => {
      const handle = await repo.find<T>(url as AutomergeUrl)
      await handle.whenReady()
      return handle
    }
    let metaId = ''
    const settle = async () => {
      for (let quiet = 0, round = 0; quiet < 2; round += 1) {
        if (round > 30) throw new Error('the static projector did not settle')
        await repo.flush()
        await new Promise((resolve) => setTimeout(resolve, 25))
        await internal.reloadDescriptors()
        const rows = await q<{ document_id: string; kind: string; entity_id: string | null }>(
          `SELECT queue.document_id, document.kind, document.entity_id
             FROM read_model_static_document_queue queue
             JOIN read_model_static_documents document USING (landscape_id, version_id, document_id)
            WHERE queue.landscape_id = $1 AND queue.version_id = $2 AND queue.revision > queue.projected_revision
            ORDER BY document.kind <> 'model-meta', document.kind <> 'object-overlay'`)
        if (!rows.length) { quiet += 1; continue }
        quiet = 0
        // The ModelMeta first, every round: a head it just listed is projected
        // only once the projector has read the list.
        if (!rows.some((row) => row.kind === 'model-meta')) {
          rows.unshift({ document_id: metaId, kind: 'model-meta', entity_id: null })
        }
        for (const row of rows) {
          await internal.project({ ...key, documentId: row.document_id, kind: row.kind, entityId: row.entity_id, orgId: ORG },
            await find<unknown>(`automerge:${row.document_id}`))
        }
      }
    }
    try {
      await internal.reloadDescriptors()
      const root = await find<Json>(seeded.rootUrl)
      const meta = await find<Json>(String(root.doc()!.modelMetaUrl))
      metaId = String(meta.documentId)
      const metaDescriptor = () => internal.descriptors.get(String(meta.documentId))!
      if (options.emptyFirst) {
        // What a start does to a head nobody wrote to yet: it is rotated out
        // empty, and stays the oldest listed segment.
        await settle()
        const empty = readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!
        await internal.rotateOverlayHead(internal.descriptors.get(empty.slice('automerge:'.length))!, 'object')
        await settle()
      }
      for (let round = 0; round < 3; round += 1) {
        const headUrl = readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!
        const head = await find<{ objects: Record<string, Json> }>(headUrl)
        head.change((doc) => {
          for (const at of [0, round * 2 + 1, round * 2 + 2]) {
            const object = plan.objectAt(at)
            doc.objects[object.id] = JSON.parse(JSON.stringify({ ...object, name: `Round ${round}` }))
          }
          if (options.newObject && round === 0) {
            doc.objects['brand-new'] = JSON.parse(JSON.stringify({ ...plan.objectAt(9), id: 'brand-new' }))
          }
        })
        await settle()
        await internal.rotateOverlayHead(internal.descriptors.get(headUrl.slice('automerge:'.length))!, 'object')
        await settle()
      }
      if (options.fold) {
        await internal.foldOverlayChain(metaDescriptor(), 'object')
        await settle()
      }
      return (readMetaUrls(meta.doc() as never, 'editsObjectShardUrls') ?? []).map((url) => url.slice('automerge:'.length))
    } finally {
      await projector.stop()
      await repo.shutdown().catch(() => undefined)
    }
  }

  /** What each segment's row says it holds. Read, not assumed: on a busy
   * machine the projector carries some entries forward again (seen at load 13:
   * 12 entries where a quiet run leaves 10). */
  async function heldBy(documentIds: string[]): Promise<number[]> {
    const rows = await q<{ document_id: string; n: number }>(
      `SELECT document_id, (SELECT count(*)::int FROM jsonb_object_keys(last_projected_snapshot)) AS n
         FROM read_model_overlay_segments WHERE landscape_id = $1 AND version_id = $2`)
    return documentIds.map((id) => rows.find((row) => row.document_id === id)!.n)
  }
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

  it('plans the retired products of a chain the real projector wrote, records it, and changes NOTHING else', async () => {
    const listed = await age({ newObject: true })
    expect(listed.length, 'control: three retired heads and the current one').toBe(4)
    expect((await seedStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('seeded')
    const before = await worldOf()
    const result = await report()
    expect(await worldOf(), 'a report writes no document and no row but its own').toEqual(before)
    const entries = sum(await heldBy(listed.slice(0, 3)))
    expect(entries, 'control: 3 rounds of 3 entries plus one, at least').toBeGreaterThanOrEqual(10)
    // Seeded and never witnessed: said, so nobody reads `planned` as verified.
    expect(result).toMatchObject({ outcome: 'planned', reason: null, baselineVerdict: null })
    expect(result.object).toMatchObject({
      listed: 4, sealed: 3, blockedBy: null, prefix: listed.slice(0, 3), remaining: [listed[3]],
      // Object 0 is in all three rounds.
      entries, distinct: 8, replaces: 7, adds: 1,
    })
    expect(result.connection).toMatchObject({ prefix: [], skippedReason: 'below-threshold' })
    const [recorded] = await q(`SELECT mode, outcome, digest, prefix_segments, prefix_entries FROM read_model_static_compaction_runs
      WHERE landscape_id = $1 AND version_id = $2`)
    expect(recorded).toEqual({ mode: 'report', outcome: 'planned', digest: result.digest, prefix_segments: 3, prefix_entries: entries })
    // The same plan digests the same; the last run replaces the row.
    expect((await report()).digest).toBe(result.digest)
    expect(await q(`SELECT 1 AS one FROM read_model_static_compaction_runs WHERE landscape_id = $1 AND version_id = $2`)).toHaveLength(1)
  })

  it('a FOLD PRODUCT (a row at revision 0 with a snapshot) is taken: it is what the compaction exists for', async () => {
    const listed = await age({ fold: true })
    const [product] = await q<{ revision: string; n: string }>(
      `SELECT last_projected_revision::text AS revision, (SELECT count(*) FROM jsonb_object_keys(last_projected_snapshot))::text AS n
         FROM read_model_overlay_segments WHERE document_id = $1`, [listed[0]])
    expect(product, 'control: the oldest listed segment is a product').toEqual({ revision: '0', n: '5' })
    await seedStaticBaseline({ db: database.pool, storage, workspace: key })
    // Sealed at the product's own size; a later segment as large goes with it.
    const retired = listed.slice(0, -1)
    const held = await heldBy(retired)
    const take = held.map((n) => n >= 5).lastIndexOf(true) + 1
    expect((await report({ minSealed: 1, sealedAt: 5 })).object)
      .toMatchObject({ prefix: retired.slice(0, take), entries: sum(held.slice(0, take)), blockedBy: null })
  })

  it('a first head rotated out EMPTY does not park the workspace for ever: its document says it is empty, so it is carried', async () => {
    const listed = await age({ emptyFirst: true })
    expect(listed).toHaveLength(5)
    const [empty] = await q<{ revision: string; snapshot: Json }>(
      `SELECT last_projected_revision::text AS revision, last_projected_snapshot AS snapshot
         FROM read_model_overlay_segments WHERE document_id = $1`, [listed[0]])
    expect(empty, 'control: the row reads "never projected"').toEqual({ revision: '0', snapshot: {} })
    await seedStaticBaseline({ db: database.pool, storage, workspace: key })
    const result = await report()
    // `distinct`, not `entries`: the projector may copy retired values into a
    // later head (a forward), which adds entries and no entity.
    expect(result.object).toMatchObject({ prefix: listed.slice(0, 4), blockedBy: null, distinct: 7 })
    expect(result.outcome).toBe('planned')
  })

  it('a chain past the threshold that cannot be taken is BLOCKED, with its cause: never "nothing to compact"', async () => {
    const listed = await age()
    await seedStaticBaseline({ db: database.pool, storage, workspace: key })
    await database.pool.query(
      `UPDATE read_model_static_document_queue SET revision = revision + 1 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [key.landscapeId, key.versionId, listed[0]])
    expect(await report()).toMatchObject({ outcome: 'blocked', digest: null, reason: `object: ${listed[0]} (unprojected)` })
    expect(await report({ minSealed: 4 })).toMatchObject({ outcome: 'nothing-to-compact', reason: null })
  })

  it('the digest: moved by a late write a forward ACKNOWLEDGED (no row of the segment moves), not by a session time zone', async () => {
    const listed = await age()
    await seedStaticBaseline({ db: database.pool, storage, workspace: key })
    const { digest } = await report()
    const client = await database.pool.connect()
    try {
      await client.query(`SET TIME ZONE 'Asia/Tokyo'`)
      expect((await report({ db: client })).digest).toBe(digest)
    } finally {
      client.release(true)
    }
    await database.pool.query(
      `UPDATE read_model_static_document_queue SET revision = revision + 1, projected_revision = revision + 1
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, listed[1]])
    const moved = await report()
    expect(moved.object!.prefix, 'control: nothing is pending, the plan stands').toEqual(listed.slice(0, 3))
    expect(moved.digest).not.toBe(digest)
  })

  it('stops at a segment whose content is not settled, whatever the reason, and names it', async () => {
    const listed = await age()
    await seedStaticBaseline({ db: database.pool, storage, workspace: key })
    const clean = (await report()).object!
    expect(clean).toMatchObject({ prefix: listed.slice(0, 3), blockedBy: null })
    const target = listed[1]!
    const w = [key.landscapeId, key.versionId, target]
    const cases: Array<[string, string, string]> = [
      ['unprojected',
        `UPDATE read_model_static_document_queue SET revision = revision + 1 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
        `UPDATE read_model_static_document_queue SET revision = revision - 1 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`],
      ['rotation-in-flight',
        `UPDATE read_model_overlay_rotations SET status = 'admitted' WHERE landscape_id = $1 AND version_id = $2 AND old_document_id = $3`,
        `UPDATE read_model_overlay_rotations SET status = 'published' WHERE landscape_id = $1 AND version_id = $2 AND old_document_id = $3`],
      ['foreign-admission',
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($3, $1 || '-x', $2)
           ON CONFLICT (document_id) DO UPDATE SET landscape_id = EXCLUDED.landscape_id`,
        `UPDATE automerge_document_workspace SET landscape_id = $1 WHERE document_id = $3 AND version_id = $2`],
      ['unexpected-kind',
        `UPDATE read_model_static_documents SET kind = 'object-base' WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
        `UPDATE read_model_static_documents SET kind = 'object-overlay' WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`],
      ['forwarding',
        `INSERT INTO read_model_overlay_batch_acks (landscape_id, version_id, collection, document_id, batch_id, status, source_revision)
           VALUES ($1, $2, 'object', $3, 'b-fwd', 'forwarding', 1)`,
        `DELETE FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3 AND batch_id = 'b-fwd'`],
    ]
    for (const [reason, spoil, mend] of cases) {
      expect((await database.pool.query(spoil, w)).rowCount, `control: ${reason} staged`).toBe(1)
      expect((await report()).object, reason).toMatchObject({
        prefix: [listed[0]], blockedBy: { documentId: target, reason },
      })
      await database.pool.query(mend, w)
      expect((await report()).object!.prefix, `${reason} cleared`).toEqual(clean.prefix)
    }
    // The column's default is "never projected", not "empty".
    await database.pool.query(
      `UPDATE read_model_overlay_segments SET last_projected_revision = 0, last_projected_snapshot = '{}'
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, w)
    expect((await report()).object).toMatchObject({ prefix: [listed[0]], blockedBy: { documentId: target, reason: 'no-snapshot' } })
    await database.pool.query(
      `DELETE FROM read_model_overlay_segments WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, w)
    expect((await report()).object).toMatchObject({ prefix: [listed[0]], blockedBy: { documentId: target, reason: 'no-row' } })
  })

  it('a workspace whose baseline cannot receive the plan is NOT READY: unseeded, then a differs of the current seed', async () => {
    await age()
    expect(await report()).toMatchObject({ outcome: 'not-ready', reason: expect.stringContaining('unseeded') })
    await refill({ apply: true })
    const ready = await report()
    expect(ready).toMatchObject({ outcome: 'planned', baselineVerdict: 'complete' })
    await database.pool.query(
      `UPDATE read_model_static_baseline_entities SET data = data || '{"name":"tampered"}'
        WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
      [key.landscapeId, key.versionId, plan.objectAt(20).id])
    expect((await refill()).check.outcome, 'control: the witness sees it').toBe('differs')
    expect(await report()).toMatchObject({ outcome: 'not-ready', reason: expect.stringContaining('--reseed') })
    await refill({ apply: true, reseed: true })
    const again = await report()
    expect(again.outcome).toBe('planned')
    expect(again.digest, 'another seed is another plan').not.toBe(ready.digest)
  })

  it('not applicable, or inconclusive, is said: an ordinary workspace, a sparse draft, a deleted version, an unreadable root', async () => {
    expect(await report({ workspace: { landscapeId: 'nowhere', versionId: 'v' } })).toMatchObject({ outcome: 'not-applicable' })
    await database.pool.query(`UPDATE versions SET root_url = $3 WHERE landscape_id = $1 AND id = $2`,
      [key.landscapeId, key.versionId, 'automerge:4NMNnkMhL8jXrdJ9jamS58PAVdXu'])
    expect(await report({ resolveTimeoutMs: 500 })).toMatchObject({ outcome: 'inconclusive', reason: expect.stringContaining('root') })
    await database.pool.query(`DELETE FROM versions WHERE landscape_id = $1 AND id = $2`, [key.landscapeId, key.versionId])
    expect(await report()).toMatchObject({ outcome: 'not-applicable', reason: expect.stringContaining('deleted') })
    await database.pool.query(`UPDATE read_model_static_workspaces SET base_version_id = 'v0' WHERE landscape_id = $1 AND version_id = $2`,
      [key.landscapeId, key.versionId])
    expect(await report()).toMatchObject({ outcome: 'not-applicable', reason: expect.stringContaining('sparse draft') })
  })

  // ── the operator's refill (owner decision 2026-12-10) ─────────────────────

  const baselineRows = async () => Number((await q(
    `SELECT count(*)::int AS n FROM read_model_static_baseline_entities WHERE landscape_id = $1 AND version_id = $2`))[0]!.n)

  it('refill reports by default and fills with --apply', async () => {
    const dry = await refill()
    expect(dry).toMatchObject({ ok: false, seed: null, check: { outcome: 'unseeded' } })
    expect(await baselineRows()).toBe(0)
    const applied = await refill({ apply: true })
    expect(applied).toMatchObject({ ok: true, seed: { outcome: 'seeded' }, check: { outcome: 'complete' } })
    expect(await baselineRows()).toBe(plan.scale.objects + plan.scale.connections)
    expect(await refill({ apply: true })).toMatchObject({ ok: true, seed: { outcome: 'already-seeded' } })
  })

  it('--reseed repairs a table that differs (missing, extra, changed), never emptying it on the way', async () => {
    await refill({ apply: true })
    const full = await baselineRows()
    await database.pool.query(`DELETE FROM read_model_static_baseline_entities
      WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
    [key.landscapeId, key.versionId, plan.objectAt(1).id])
    await database.pool.query(`INSERT INTO read_model_static_baseline_entities (landscape_id, version_id, collection, entity_id, data, compaction_id)
      VALUES ($1, $2, 'object', 'ghost', '{"id":"ghost"}', 'x')`, [key.landscapeId, key.versionId])
    // Without --reseed the sealed table is left as it is, and said so.
    expect(await refill({ apply: true })).toMatchObject({
      ok: false, seed: { outcome: 'already-seeded' }, check: { outcome: 'differs', missing: 1, extra: 1 },
    })
    const low: number[] = []
    const reseeded = await seedStaticBaseline({
      db: database.pool, storage, workspace: key, reseed: true, onBatch: async () => { low.push(await baselineRows()) },
    })
    expect(reseeded.outcome).toBe('seeded')
    expect(low.length, 'anti-void: the batches were observed').toBeGreaterThan(1)
    expect(Math.min(...low), 'a late forward reads this table as its merge base').toBeGreaterThanOrEqual(full)
    expect(await refill()).toMatchObject({ ok: true, check: { outcome: 'complete' } })
    expect(await baselineRows()).toBe(full)
  })

  it('the performance FINALIZE on a healthy workspace keeps its base documents listed and its baseline complete', async () => {
    await refill({ apply: true })
    const listedKinds = () => q(`SELECT kind, count(*)::int AS n, count(entity_id)::int AS named FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 GROUP BY kind ORDER BY kind`)
    const before = await listedKinds()
    expect(before.map((row) => row.kind), 'control: only the allow-list names the bases').toContain('object-base')
    // What the script passes: the heads and the diagrams, without their ids.
    const id = (url: string) => url.slice('automerge:'.length)
    const documents = [
      { documentId: id(seeded.rootUrl), kind: 'root' },
      { documentId: id(seeded.modelMetaUrl), kind: 'model-meta' },
      { documentId: id(seeded.objectOverlayUrl), kind: 'object-overlay' },
      { documentId: id(seeded.connectionOverlayUrl), kind: 'connection-overlay' },
      ...seeded.diagramDocumentUrls.map((url) => ({ documentId: id(url), kind: 'diagram' })),
    ]
    expect(await finalizePerformanceStatic(database.pool, storage, key, documents)).toMatchObject({
      outcome: 'seeded', entities: { object: plan.scale.objects, connection: plan.scale.connections },
    })
    expect(await listedKinds()).toEqual(before)
    expect(await refill()).toMatchObject({ ok: true, check: { outcome: 'complete' } })
  })

  it('the performance finalize keeps a document registered WHILE it runs, replaces the root and the ModelMeta, and rebuilds a baseline another door just sealed', async () => {
    const on = [key.landscapeId, key.versionId]
    const id = (url: string) => url.slice('automerge:'.length)
    await database.pool.query(
      `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, 'old-root', 'root'), ($1, $2, 'old-meta', 'model-meta')`, on)
    let registration: Promise<void> | undefined
    let early: unknown
    const racing = (target: pg.Pool | pg.PoolClient): never => new Proxy(target, {
      get(object, prop) {
        const value = Reflect.get(object, prop) as unknown
        if (typeof value !== 'function') return value
        if (prop === 'connect') return async () => racing(await (object as pg.Pool).connect())
        if (prop !== 'query') return (value as (...a: unknown[]) => unknown).bind(object)
        return async (...args: unknown[]) => {
          const result: unknown = await (value as (...a: unknown[]) => unknown).apply(object, args)
          if (!registration && /^\s*SELECT document_id, kind, entity_id/.test(String(args[0]))) {
            registration = registerStaticReadModelDocuments(database.pool, key, [{ documentId: 'rotated-head', kind: 'object-overlay' }])
            await Promise.race([registration, new Promise((resolve) => setTimeout(resolve, 300))])
          }
          if (early === undefined && args[0] === 'COMMIT') {
            early = null
            early = (await seedStaticBaseline({ db: database.pool, storage, workspace: key })).outcome
          }
          return result
        }
      },
    }) as never
    await finalizePerformanceStatic(racing(database.pool), storage, key, [
      { documentId: id(seeded.rootUrl), kind: 'root' }, { documentId: id(seeded.modelMetaUrl), kind: 'model-meta' },
    ])
    expect(registration, 'anti-void: the registration raced').toBeDefined()
    expect(early, 'control: the other door did seal').toBe('seeded')
    await registration
    const { rows } = await database.pool.query<{ document_id: string; kind: string }>(
      `SELECT document_id, kind FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2
          AND (kind IN ('root', 'model-meta') OR document_id = 'rotated-head') ORDER BY kind`, on)
    expect(rows).toEqual([
      { document_id: id(seeded.modelMetaUrl), kind: 'model-meta' },
      { document_id: 'rotated-head', kind: 'object-overlay' },
      { document_id: id(seeded.rootUrl), kind: 'root' },
    ])
  })

  it('the performance finalize FAILS when the baseline cannot be filled', async () => {
    await database.pool.query(`DELETE FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND kind LIKE '%-base'`,
      [key.landscapeId, key.versionId])
    await expect(finalizePerformanceStatic(database.pool, storage, key, [])).rejects.toThrow('was not seeded: incomplete')
  })

  it('a reseed that cannot read the ROOT changes nothing: the workspace stays sealed on its seed', async () => {
    await refill({ apply: true })
    const proof = () => q(`SELECT seed_id, seeded_at::text FROM read_model_static_baseline_seeds WHERE landscape_id = $1 AND version_id = $2`)
    const before = await proof()
    expect(before).toHaveLength(1)
    const rootId = seeded.rootUrl.slice('automerge:'.length)
    const blind = new Proxy(storage, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (prop === 'loadRange') return async (k: string[]) => (k[0] === rootId ? [] : value.call(target, k))
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    expect((await seedStaticBaseline({
      db: database.pool, storage: blind, workspace: key, reseed: true, resolveTimeoutMs: 500,
    })).outcome).toBe('incomplete')
    expect(await proof()).toEqual(before)
  })

  it('a reseed that cannot read a base document leaves the rows and an UNSEEDED workspace, never a sealed partial', async () => {
    await refill({ apply: true })
    const full = await baselineRows()
    const hidden = (await q<{ document_id: string }>(`SELECT document_id FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind = 'object-base' ORDER BY document_id LIMIT 1`))[0]!.document_id
    const blind = new Proxy(storage, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (prop === 'loadRange') return async (k: string[]) => (k[0] === hidden ? [] : value.call(target, k))
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const result = await refillStaticBaseline({
      db: database.pool, storage: blind, workspace: key, apply: true, reseed: true, resolveTimeoutMs: 500,
    })
    expect(result).toMatchObject({ ok: false, seed: { outcome: 'incomplete' }, check: { outcome: 'unseeded' } })
    expect(await baselineRows()).toBe(full)
  })
})
