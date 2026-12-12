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
 * what the author's suite
 * (`staticBaselineCompaction.integration.test.ts`) did not pin, each found by
 * a mutant that survived it. That suite drives the real projector on the
 * OBJECT side; this one builds the rows by hand, so both collections, every
 * blocker and every precondition are reachable:
 *  - the connection side (its head field, its map, the digest, the run's sums);
 *  - the blockers `current`, a rotation INTO a segment, `forwarding_conflict`,
 *    an admission to another version, the other collection's overlay kind;
 *  - `no-snapshot` is asked last, and an UNREADABLE document is not an empty one;
 *  - the effect is counted by inner id;
 *  - a copy in preparation, an unreadable ModelMeta, a verdict of another seed,
 *    no usable head; the production threshold; what a later run records;
 *  - a reseed touches its own version only, and drops stale rows inside the
 *    seal's transaction; `--reseed` without `--apply` writes nothing;
 *  - an inconclusive unit is handed back with its retry delay.
 *
 * Real PostgreSQL and Automerge storage; skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'
import { Repo } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { ensureMaintenanceSchema } from '../maintenance/schema.js'
import { createStaticBaselineCompactionQueue, staticBaselineCompactionDueWorkSeam } from '../maintenance/staticBaselineCompactionQueue.js'
import { refillStaticBaseline } from '../maintenance/staticBaselineRefill.js'
import { ensureReadModelSchema } from './schema.js'
import { planStaticBaselineCompaction, reportStaticBaselineCompaction } from './staticBaselineCompaction.js'
import { seedStaticBaseline } from './staticBaselineSeed.js'
import type { WorkspaceKey } from './projector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
type Json = Record<string, unknown>
type Side = 'object' | 'connection'

describe('planStaticBaselineCompaction (QA)', () => {
  const facts = (entities: number, blocker: 'unprojected' | null = null) => ({ entities, revision: 1, acknowledged: 1, blocker })
  const limits = { sealedAt: 10, minSealed: 2, entryBudget: 1_000 }

  it('a threshold of 0 still waits for one product: nothing sealed is below the threshold, not blocked', () => {
    expect(planStaticBaselineCompaction({
      listed: ['a', 'h'], current: 'h', segments: new Map([['a', facts(3)], ['h', facts(3)]]), ...limits, minSealed: 0,
    })).toMatchObject({ skippedReason: 'below-threshold', prefix: [] })
  })

  it('an unsealed segment carried along is charged to the budget like a product', () => {
    const chain = {
      listed: ['s1', 'u1', 'u2', 's2', 'h'], current: 'h',
      segments: new Map([['s1', facts(10)], ['u1', facts(3)], ['u2', facts(3)], ['s2', facts(10)], ['h', facts(1)]]),
    }
    expect(planStaticBaselineCompaction({ ...chain, ...limits, entryBudget: 25 })).toMatchObject({ prefix: ['s1'], entries: 10 })
    expect(planStaticBaselineCompaction({ ...chain, ...limits, entryBudget: 26 })).toMatchObject({ prefix: ['s1', 'u1', 'u2', 's2'], entries: 26 })
  })

  it('`entries` is what the prefix holds, not what the scan saw before a blocker', () => {
    expect(planStaticBaselineCompaction({
      listed: ['s1', 'u', 'x', 's2', 'h'], current: 'h',
      segments: new Map([['s1', facts(10)], ['u', facts(3)], ['x', facts(3, 'unprojected')], ['s2', facts(10)], ['h', facts(1)]]),
      ...limits,
    })).toMatchObject({ prefix: ['s1'], entries: 10, blockedBy: { documentId: 'x', reason: 'unprojected' } })
  })
})

describe.skipIf(!CONNECTION)('QA — the compaction report, reseed and queue edges (Postgres)', () => {
  let database: IsolatedSchemaDb
  let storage: PostgresStorageAdapter
  let run = 0
  let key: WorkspaceKey

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'compactionQa:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_compaction_qa')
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
    await ensureMaintenanceSchema(database.pool)
    storage = new PostgresStorageAdapter({ db: database.pool })
  }, 120_000)
  afterAll(async () => { await database?.teardown() })
  beforeEach(() => { key = { landscapeId: 'ls-qa', versionId: `v${run += 1}` } })

  const q = async <R extends Json>(sql: string, params: unknown[] = [key.landscapeId, key.versionId]) =>
    (await database.pool.query<R>(sql, params)).rows
  const report = (extra: Partial<Parameters<typeof reportStaticBaselineCompaction>[0]> = {}) =>
    reportStaticBaselineCompaction({ db: database.pool, storage, workspace: key, sealedAt: 2, minSealed: 2, ...extra })

  const entitiesOf = (prefix: string, n: number): Json =>
    Object.fromEntries(Array.from({ length: n }, (_, at) => [`${prefix}-${at}`, { id: `${prefix}-${at}`, name: prefix }]))

  /** One static workspace: a base document per side, then `chain` retired
   * segments of two entities and an empty head on each side, all projected. */
  async function build(options: { object?: number; connection?: number; meta?: boolean; heads?: boolean } = {}) {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const ids: Record<Side, string[]> = { object: [], connection: [] }
    const meta: Json = {}
    const where = [key.landscapeId, key.versionId]
    try {
      await q(`INSERT INTO read_model_static_workspaces (landscape_id, version_id, source) VALUES ($1, $2, 'qa')`)
      for (const [side, map, base, list, head] of [
        ['object', 'objects', 'objectShardUrls', 'editsObjectShardUrls', 'editsObjectShardUrl'],
        ['connection', 'connections', 'connectionShardUrls', 'editsConnectionShardUrls', 'editsConnectionShardUrl'],
      ] as const) {
        const baseDoc = repo.create<Json>({ [map]: entitiesOf(`base-${side}`, 3) })
        meta[base] = [baseDoc.url]
        await q(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, $4)`,
          [...where, baseDoc.documentId, `${side}-base`])
        const urls: string[] = []
        const retired = options[side] ?? 0
        for (let at = 0; at <= retired; at += 1) {
          const isHead = at === retired
          const values = isHead ? {} : entitiesOf(`${side}-${at}`, 2)
          const doc = repo.create<Json>({ [map]: values })
          urls.push(doc.url)
          ids[side].push(doc.documentId)
          await q(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, $4)`,
            [...where, doc.documentId, `${side}-overlay`])
          await q(`INSERT INTO read_model_overlay_segments (landscape_id, version_id, collection, document_id, segment_url, is_current,
              last_projected_revision, last_projected_snapshot) VALUES ($1, $2, $3, $4, $5, $6, 1, $7::jsonb)`,
          [...where, side, doc.documentId, doc.url, isHead, JSON.stringify(values)])
          await q(`INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision)
             VALUES ($1, $2, $3, 1, 1)`, [...where, doc.documentId])
        }
        meta[list] = urls
        if (options.heads !== false) meta[head] = urls.at(-1)
      }
      const metaDoc = repo.create<Json>(meta)
      const root = repo.create<Json>({
        modelMetaUrl: options.meta === false ? 'automerge:4NMNnkMhL8jXrdJ9jamS58PAVdXu' : metaDoc.url,
      })
      await repo.flush()
      await q(`INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`, [...where, root.url])
    } finally {
      await repo.shutdown()
    }
    return ids
  }
  const seed = () => seedStaticBaseline({ db: database.pool, storage, workspace: key })

  it('plans the CONNECTION chain too: its own head, its digest, and both sides summed in the recorded run', async () => {
    const ids = await build({ object: 3, connection: 2 })
    expect((await seed()).outcome).toBe('seeded')
    const both = await report()
    expect(both).toMatchObject({
      outcome: 'planned',
      object: { prefix: ids.object.slice(0, 3), remaining: [ids.object[3]], entries: 6 },
      connection: { prefix: ids.connection.slice(0, 2), remaining: [ids.connection[2]], entries: 4, distinct: 4, replaces: 0, adds: 4 },
    })
    expect(await q(`SELECT prefix_segments, prefix_entries FROM read_model_static_compaction_runs WHERE landscape_id = $1 AND version_id = $2`))
      .toEqual([{ prefix_segments: 5, prefix_entries: 10 }])
    // A late write on a connection segment is another plan, like an object's.
    await q(`UPDATE read_model_static_document_queue SET revision = 9, projected_revision = 9
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, ids.connection[0]])
    expect((await report()).digest).not.toBe(both.digest)
    // Connections alone are a plan.
    key = { landscapeId: 'ls-qa', versionId: `v${run += 1}` }
    await build({ connection: 2 })
    await seed()
    expect(await report()).toMatchObject({ outcome: 'planned', digest: expect.stringMatching(/^[0-9a-f]{64}$/) })
  })

  it('every unsettled state of a segment stops the prefix, on both sides', async () => {
    const ids = await build({ object: 3, connection: 3 })
    const cases: Array<[string, string, string]> = [
      ['rotation-in-flight',
        `INSERT INTO read_model_overlay_rotations (landscape_id, version_id, collection, old_document_id, new_document_id, new_segment_url, status)
           VALUES ($1, $2, 'object', 'elsewhere', $3, 'automerge:x', 'admitted')`,
        `DELETE FROM read_model_overlay_rotations WHERE landscape_id = $1 AND version_id = $2 AND new_document_id = $3`],
      ['forwarding',
        `INSERT INTO read_model_overlay_batch_acks (landscape_id, version_id, collection, document_id, batch_id, status)
           VALUES ($1, $2, 'object', $3, 'b', 'forwarding_conflict')`,
        `DELETE FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`],
      ['foreign-admission',
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($3, $1, $2 || '-other')`,
        `DELETE FROM automerge_document_workspace WHERE document_id = $3 AND landscape_id = $1 AND version_id = $2 || '-other'`],
      ['unexpected-kind',
        `UPDATE read_model_static_documents SET kind = CASE kind WHEN 'object-overlay' THEN 'connection-overlay' ELSE 'object-overlay' END
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
        `UPDATE read_model_static_documents SET kind = CASE kind WHEN 'object-overlay' THEN 'connection-overlay' ELSE 'object-overlay' END
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`],
    ]
    for (const side of ['object', 'connection'] as const) {
      const target = ids[side][1]!
      const w = [key.landscapeId, key.versionId, target]
      for (const [reason, spoil, mend] of cases) {
        expect((await database.pool.query(spoil, w)).rowCount, `control: ${side} ${reason} staged`).toBe(1)
        expect((await report())[side], `${side} ${reason}`).toMatchObject({
          prefix: [ids[side][0]], blockedBy: { documentId: target, reason },
        })
        expect((await database.pool.query(mend, w)).rowCount, `control: ${side} ${reason} mended`).toBe(1)
      }
      // Two causes at once: the queued write is the one named (it clears first).
      await q(`UPDATE read_model_static_document_queue SET revision = 2 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, w)
      await database.pool.query(cases[1]![1], w)
      expect((await report())[side]!.blockedBy, `${side} precedence`).toEqual({ documentId: target, reason: 'unprojected' })
      await database.pool.query(cases[1]![2], w)
      await q(`UPDATE read_model_static_document_queue SET revision = 1 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, w)
      // The row SQL still calls current while the ModelMeta names another head.
      await q(`UPDATE read_model_overlay_segments SET is_current = false WHERE landscape_id = $1 AND version_id = $2 AND collection = $3`,
        [key.landscapeId, key.versionId, side])
      await q(`UPDATE read_model_overlay_segments SET is_current = true WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, w)
      expect((await report())[side], `${side} current`).toMatchObject({ blockedBy: { documentId: target, reason: 'current' } })
      await q(`UPDATE read_model_overlay_segments SET is_current = false WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, w)
      expect((await report())[side]!.prefix, 'control: settled again').toEqual(ids[side].slice(0, 3))
    }
  })

  it('a never projected segment whose document HOLDS entities blocks, on both sides', async () => {
    const ids = await build({ object: 3, connection: 3 })
    for (const side of ['object', 'connection'] as const) {
      await q(`UPDATE read_model_overlay_segments SET last_projected_revision = 0, last_projected_snapshot = '{}'
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, ids[side][0]])
      expect((await report())[side], side).toMatchObject({
        prefix: [], blockedBy: { documentId: ids[side][0], reason: 'no-snapshot' },
      })
    }
  })

  it('an empty, never projected segment with a queued revision or an inbound forward is NOT excused, and an unreadable document is not an empty one', async () => {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const ids = await build({ object: 3 })
    const oldest = ids.object[0]!
    const w = [key.landscapeId, key.versionId, oldest]
    try {
      const handle = await repo.find<{ objects: Json }>(`automerge:${oldest}` as never)
      await handle.whenReady()
      handle.change((doc) => { for (const id of Object.keys(doc.objects)) delete doc.objects[id] })
      await repo.flush()
    } finally {
      await repo.shutdown()
    }
    await q(`UPDATE read_model_overlay_segments SET last_projected_revision = 0, last_projected_snapshot = '{}'
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, w)
    expect((await report()).object!.prefix, 'control: empty and settled, it is carried').toEqual(ids.object.slice(0, 3))

    await q(`UPDATE read_model_static_document_queue SET revision = 5 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, w)
    expect((await report()).object!.blockedBy).toEqual({ documentId: oldest, reason: 'unprojected' })
    await q(`UPDATE read_model_static_document_queue SET projected_revision = 5 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, w)

    await q(`INSERT INTO read_model_overlay_batch_acks (landscape_id, version_id, collection, document_id, batch_id, status)
      VALUES ($1, $2, 'object', $3, 'b', 'forwarding')`, w)
    expect((await report()).object!.blockedBy).toEqual({ documentId: oldest, reason: 'forwarding' })
    await q(`DELETE FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, w)

    await database.pool.query(`DELETE FROM automerge_storage WHERE split_part(key, '/', 1) = $1`, [oldest])
    expect((await report({ resolveTimeoutMs: 500 })).object!.blockedBy).toEqual({ documentId: oldest, reason: 'no-snapshot' })
  })

  it('counts what the baseline would replace by INNER id, the table key, not by overlay map key', async () => {
    const ids = await build({ object: 2 })
    await seed()
    await q(`UPDATE read_model_overlay_segments SET last_projected_snapshot = '{"map-key-a":{"id":"base-object-0"},"map-key-b":{"id":"new"}}'
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, ids.object[0]])
    expect((await report()).object).toMatchObject({ entries: 4, distinct: 4, replaces: 1, adds: 3 })
  })

  it('a copy in preparation is not applicable; an unreadable ModelMeta is inconclusive (retried); a missing head is blocked', async () => {
    await build({ object: 2 })
    await seed()
    await q(`INSERT INTO read_model_version_copies (landscape_id, version_id, source_version_id, mode, state, root_document_id)
      VALUES ($1, $2, 'src', 'version', 'preparing', 'r')`)
    expect(await report()).toMatchObject({ outcome: 'not-applicable', reason: expect.stringContaining('preparing') })
    await q(`UPDATE read_model_version_copies SET state = 'published' WHERE landscape_id = $1 AND version_id = $2`)
    expect((await report()).outcome, 'control: published, it is planned').toBe('planned')

    key = { landscapeId: 'ls-qa', versionId: `v${run += 1}` }
    await build({ object: 2, meta: false })
    expect(await report({ resolveTimeoutMs: 500 })).toMatchObject({ outcome: 'inconclusive', reason: expect.stringContaining('ModelMeta') })

    key = { landscapeId: 'ls-qa', versionId: `v${run += 1}` }
    await build({ object: 2, heads: false })
    expect(await report()).toMatchObject({ outcome: 'blocked', reason: 'object: no-current-head; connection: no-current-head' })
  })

  it('a verdict about ANOTHER seed says nothing of this one: neither `differs` nor `complete` is carried over', async () => {
    await build({ object: 2 })
    await seed()
    const record = (outcome: string) => q(
      `INSERT INTO read_model_static_baseline_checks (landscape_id, version_id, outcome, seed_id, checked_at, attempt_outcome)
       VALUES ($1, $2, $3, 'seed:previous', now(), $3)
       ON CONFLICT (landscape_id, version_id) DO UPDATE SET outcome = EXCLUDED.outcome`, [key.landscapeId, key.versionId, outcome])
    for (const outcome of ['differs', 'complete']) {
      await record(outcome)
      expect(await report(), outcome).toMatchObject({ outcome: 'planned', baselineVerdict: null })
    }
  })

  it('the PRODUCTION defaults: 8 products of 1 024 entities are a plan, 7 are not', async () => {
    const ids = await build({ object: 8 })
    await seed()
    await q(`UPDATE read_model_overlay_segments SET last_projected_snapshot =
        (SELECT jsonb_object_agg('k' || n, jsonb_build_object('id', 'k' || n)) FROM generate_series(1, 1024) n)
      WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND NOT is_current`)
    const defaults = { sealedAt: undefined, minSealed: undefined }
    expect(await report(defaults)).toMatchObject({ outcome: 'planned', object: { sealed: 8, entries: 8_192, distinct: 1_024 } })
    await q(`UPDATE read_model_overlay_segments SET last_projected_snapshot = last_projected_snapshot - 'k1'
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, ids.object[3]])
    expect(await report(defaults)).toMatchObject({ outcome: 'nothing-to-compact', object: { sealed: 7 } })
  })

  it('the recorded row is the LAST run: its outcome, reason, digest, sums and report all move', async () => {
    const ids = await build({ object: 2 })
    await seed()
    const first = await report()
    expect(first.outcome).toBe('planned')
    await q(`UPDATE read_model_static_document_queue SET revision = 7 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [key.landscapeId, key.versionId, ids.object[0]])
    const second = await report()
    const rows = await q(`SELECT run_id, outcome, reason, digest, prefix_segments, prefix_entries, report->>'outcome' AS reported
      FROM read_model_static_compaction_runs WHERE landscape_id = $1 AND version_id = $2`)
    expect(rows).toEqual([{
      run_id: second.runId, outcome: 'blocked', reason: `object: ${ids.object[0]} (unprojected)`, digest: null,
      prefix_segments: 0, prefix_entries: 0, reported: 'blocked',
    }])
  })

  // ── the reseed and the refill ─────────────────────────────────────────────

  const baseline = (workspace: WorkspaceKey) => q(
    `SELECT collection, entity_id, compaction_id FROM read_model_static_baseline_entities
      WHERE landscape_id = $1 AND version_id = $2 ORDER BY 1, 2`, [workspace.landscapeId, workspace.versionId])
  const proof = (workspace: WorkspaceKey) => q(
    `SELECT seed_id FROM read_model_static_baseline_seeds WHERE landscape_id = $1 AND version_id = $2`, [workspace.landscapeId, workspace.versionId])

  it('a reseed of one version leaves a SIBLING version its rows and its proof', async () => {
    await build()
    await seed()
    const sibling = key
    const before = { rows: await baseline(sibling), proof: await proof(sibling) }
    expect(before.rows).toHaveLength(6)
    expect(before.proof).toHaveLength(1)
    key = { landscapeId: 'ls-qa', versionId: `v${run += 1}` }
    await build()
    await seed()
    expect((await seedStaticBaseline({ db: database.pool, storage, workspace: key, reseed: true })).outcome).toBe('seeded')
    expect({ rows: await baseline(sibling), proof: await proof(sibling) }).toEqual(before)
  })

  it('the stale rows go INSIDE the seal transaction: no reader sees a sealed table that still holds them', async () => {
    await build()
    await seed()
    await q(`INSERT INTO read_model_static_baseline_entities (landscape_id, version_id, collection, entity_id, data, compaction_id)
      VALUES ($1, $2, 'object', 'ghost', '{"id":"ghost"}', 'x')`)
    const seen: Array<{ sealed: boolean; ghost: boolean }> = []
    const watched = new Proxy(database.pool, {
      get(target, prop) {
        if (prop !== 'connect') {
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        }
        return async () => {
          const client = await target.connect()
          return new Proxy(client, {
            get(inner, name) {
              const value = Reflect.get(inner, name)
              if (name !== 'query') return typeof value === 'function' ? value.bind(inner) : value
              return async (...args: unknown[]) => {
                const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(inner, args)
                // What another session sees after each statement.
                const [row] = await q<{ sealed: boolean; ghost: boolean }>(
                  `SELECT EXISTS (SELECT 1 FROM read_model_static_baseline_seeds WHERE landscape_id = $1 AND version_id = $2) AS sealed,
                          EXISTS (SELECT 1 FROM read_model_static_baseline_entities
                                   WHERE landscape_id = $1 AND version_id = $2 AND entity_id = 'ghost') AS ghost`)
                seen.push(row!)
                return result
              }
            },
          })
        }
      },
    })
    expect((await seedStaticBaseline({ db: watched, storage, workspace: key, reseed: true })).outcome).toBe('seeded')
    const unsealedAt = seen.findIndex((state) => !state.sealed)
    expect(unsealedAt, 'control: the window was observed').toBeGreaterThan(0)
    const after = seen.slice(unsealedAt)
    expect(after.some((state) => state.sealed), 'control: so was the seal').toBe(true)
    expect(after.filter((state) => state.sealed && state.ghost)).toEqual([])
  })

  it('refill: `reseed` without `apply` writes nothing, and a workspace the witness does not apply to is never ok', async () => {
    await build()
    await seed()
    const before = await proof(key)
    const result = await refillStaticBaseline({ db: database.pool, storage, workspace: key, reseed: true })
    expect(result).toMatchObject({ ok: true, seed: null })
    expect(await proof(key)).toEqual(before)
    expect(await refillStaticBaseline({ db: database.pool, storage, workspace: { landscapeId: 'nowhere', versionId: 'v' }, apply: true }))
      .toMatchObject({ ok: false, seed: { outcome: 'not-applicable' }, check: { outcome: null } })
  })

  it('refill: a seed that says `seeded` is not `ok` when the witness after it could not conclude', async () => {
    const ids = await build()
    const [base] = await q<{ document_id: string }>(
      `SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND kind = 'object-base'`)
    expect(ids.object).toHaveLength(1)
    let reads = 0
    // Readable for the seed, gone for the witness.
    const fading = new Proxy(storage, {
      get(target, prop) {
        const value = Reflect.get(target, prop)
        if (prop === 'loadRange') {
          return async (k: string[]) => {
            if (k[0] !== base!.document_id) return value.call(target, k)
            const sealed = (await proof(key)).length > 0
            if (sealed) reads += 1
            return sealed ? [] : value.call(target, k)
          }
        }
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    expect(await refillStaticBaseline({ db: database.pool, storage: fading, workspace: key, apply: true, resolveTimeoutMs: 500 }))
      .toMatchObject({ ok: false, seed: { outcome: 'seeded' }, check: { outcome: 'inconclusive' } })
    expect(reads, 'anti-void: the witness asked for it').toBeGreaterThan(0)
  })

  it('the digest of an unseeded workspace moves with its mark', async () => {
    await build({ object: 2 })
    const before = await report()
    expect(before).toMatchObject({ outcome: 'not-ready', digest: expect.any(String) })
    expect((await report()).digest, 'control').toBe(before.digest)
    await q(`UPDATE read_model_static_workspaces SET created_at = created_at + interval '1 microsecond' WHERE landscape_id = $1 AND version_id = $2`)
    expect((await report()).digest).not.toBe(before.digest)
  })

  it('the queue hands an inconclusive unit back WITH its delay: the next window does not claim it again at once', async () => {
    await build()
    let ran = 0
    const build1 = () => createStaticBaselineCompactionQueue({
      queue: {
        ...staticBaselineCompactionDueWorkSeam(database.pool, 'cell-qa'),
        summaryWorkspaces: async () => [key],
        maintainable: async () => [key],
      },
      mode: () => 'report',
      run: async () => { ran += 1; return { ran: true, outcome: 'inconclusive', summary: 'root unreadable', retry: true } },
      log: () => undefined, warn: () => undefined,
    })
    expect(await build1().tick()).toMatchObject({ claimed: 1, completed: 0, skipped: 1 })
    expect(await build1().tick()).toMatchObject({ claimed: 0 })
    expect(ran).toBe(1)
    const rows = await q(`SELECT job_name FROM maintenance_due_work WHERE landscape_id = $1 AND version_id = $2`)
    expect(rows).toEqual([{ job_name: 'static_baseline_compaction' }])
  })
})
