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
 * the edges of the seed and its witness that
 * the author's suite (`staticBaselineSeed.integration.test.ts`) did not pin,
 * each found by a mutant that survived it:
 *  - the seed lock (a held lock is `busy`; the lock never outlives a run,
 *    clean or thrown);
 *  - the superseded cleanup (a re-mark landing MID-composition, so rows
 *    written after the re-mark's own DELETE must go with the run);
 *  - the initial DELETE of an earlier failed seed's rows;
 *  - a refused storage write is `incomplete`, never sealed;
 *  - the empty-base guard (and its control);
 *  - a copy still being prepared is not applicable;
 *  - the projector's unseeded keep rule does NOT apply to a sparse draft;
 *  - a demotion during the witness records nothing and does not throw;
 *  - fsck's gather reads THIS version's witness, never a sibling's;
 *  - `seedAfterMark` never throws.
 *
 * Real Automerge storage and PostgreSQL in an isolated schema; skips without
 * TEST_DATABASE_URL (except the `seedAfterMark` case, which needs no DB).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { Repo } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE, type PerformanceTagSnapshot } from '../performanceSeed/types.js'
import type { PerformanceWorkspaceResult } from '../performanceSeed/workspace.js'
import { createSeededWorkspaceRoot } from '../testing/seededWorkspace.js'
import { materializePerformanceReadModel, performanceWorkspaceTransportDocuments } from '../performanceSeed/readModel.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace } from './staticWorkspace.js'
import { withStaticBaselineFallback } from './staticBaselineStore.js'
import { seedAfterMark, seedStaticBaseline, witnessStaticBaseline } from './staticBaselineSeed.js'
import type { WorkspaceKey } from './projector.js'
import { gatherStaticPlaneFacts } from '../maintenance/workspaceFsck.js'

// A refused storage write cannot be provoked through a real read-only load
// (a repo that only loads saves nothing), so the refusal branch is driven by
// making the reader attempt one write, on demand, through the very storage
// the seed hands it.
const forceRefusal = vi.hoisted(() => ({ on: false }))
vi.mock('./storedDocuments.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./storedDocuments.js')>()
  return {
    ...actual,
    readStoredDocuments: async function* (storage: Parameters<typeof actual.readStoredDocuments>[0], ...rest: [readonly string[], number, number]) {
      if (forceRefusal.on) await storage.save(['qa-forced-write'], new Uint8Array([1])).catch(() => undefined)
      yield* actual.readStoredDocuments(storage, ...rest)
    },
  }
})

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-baseline-seed-qa'

const tags = (): PerformanceTagSnapshot[] => Array.from({ length: 6 }, (_, index) => ({
  tagId: `tag-${index}`,
  value: `Tag ${index}`,
  color: '#336699',
  groupId: `group-${index % 2}`,
  groupName: `Group ${index % 2}`,
  catalogRevision: 1,
}))

describe('seedAfterMark (QA)', () => {
  it('REPORTS a failure as `failed`, never throws (the mark is committed; the door must go on)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const pool = { connect: async () => { throw new Error('qa: pool down') } }
      const result = await seedAfterMark(pool as never, {} as never, { landscapeId: 'ls', versionId: 'v' }, 'qa')
      expect(result).toMatchObject({ outcome: 'failed', reason: 'qa: pool down', entities: { object: 0, connection: 0 } })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(JSON.parse(String(warn.mock.calls[0]![0]))).toMatchObject({
        event: 'read_model.static_baseline_seed_unfinished', door: 'qa', outcome: 'failed',
      })
    } finally {
      warn.mockRestore()
    }
  })
})

describe.skipIf(!CONNECTION)('QA — seed and witness edges (Postgres)', () => {
  let database: IsolatedSchemaDb
  let storage: PostgresStorageAdapter
  let plan: PerformanceSeedPlan
  let seeded: PerformanceWorkspaceResult
  let run = 0
  let key: WorkspaceKey

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'staticBaselineSeedQa:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_baseline_seed_qa')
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
      tags: tags(),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 11,
    })
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    forceRefusal.on = false
    run += 1
    key = { landscapeId: 'ls-baseline-seed-qa', versionId: `v${run}` }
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

  const lockKey = (k: WorkspaceKey) => `static-baseline-seed:${JSON.stringify([k.landscapeId, k.versionId])}`
  const seed = (extra: Partial<Parameters<typeof seedStaticBaseline>[0]> = {}) =>
    seedStaticBaseline({ db: database.pool, storage, workspace: key, ...extra })
  const baselineCount = async (collection?: 'object' | 'connection', k: WorkspaceKey = key): Promise<number> => Number((await database.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM read_model_static_baseline_entities
      WHERE landscape_id = $1 AND version_id = $2 AND ($3::text IS NULL OR collection = $3)`,
    [k.landscapeId, k.versionId, collection ?? null],
  )).rows[0]?.n)
  const seededAt = async (k: WorkspaceKey = key): Promise<string | null> => (await database.pool.query<{ at: string | null }>(
    `SELECT seeds.seeded_at::text AS at FROM read_model_static_workspaces workspace
       JOIN read_model_static_baseline_seeds seeds ON seeds.landscape_id = workspace.landscape_id
        AND seeds.version_id = workspace.version_id AND seeds.mark = workspace.created_at
      WHERE workspace.landscape_id = $1 AND workspace.version_id = $2`,
    [k.landscapeId, k.versionId],
  )).rows[0]?.at ?? null
  const allowList = async () => (await database.pool.query<{ document_id: string; kind: string; entity_id: string | null }>(
    `SELECT document_id, kind, entity_id FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 ORDER BY document_id`,
    [key.landscapeId, key.versionId])).rows.map((row) => ({ documentId: row.document_id, kind: row.kind as 'object-base', entityId: row.entity_id }))
  const baseIds = async (kind: 'object-base' | 'connection-base'): Promise<string[]> => (await database.pool.query<{ document_id: string }>(
    `SELECT document_id FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind = $3 ORDER BY document_id`,
    [key.landscapeId, key.versionId, kind])).rows.map((row) => row.document_id)

  /** Can a session OUTSIDE the pool take the seed lock right now? Polls
   * briefly: a destroyed session's lock ends when its backend exits, which
   * is asynchronous to `release(error)`. */
  const lockFree = async (k: WorkspaceKey = key, waitMs = 3_000): Promise<boolean> => {
    const outsider = new pg.Client({ connectionString: CONNECTION })
    await outsider.connect()
    try {
      const deadline = Date.now() + waitMs
      for (;;) {
        const { rows } = await outsider.query<{ held: boolean }>(
          'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held', [lockKey(k)])
        if (rows[0]?.held) {
          await outsider.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey(k)])
          return true
        }
        if (Date.now() >= deadline) return false
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    } finally {
      await outsider.end().catch(() => undefined)
    }
  }

  // ── THE LOCK ───────────────────────────────────────────────────────────────

  it('a seed finding the lock HELD is `busy`: nothing written, nothing marked', async () => {
    const holder = new pg.Client({ connectionString: CONNECTION })
    await holder.connect()
    try {
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey(key)])
      const report = await seed()
      expect(report.outcome).toBe('busy')
      expect(await baselineCount()).toBe(0)
      expect(await seededAt()).toBeNull()
    } finally {
      await holder.end().catch(() => undefined)
    }
    expect((await seed()).outcome).toBe('seeded') // control: the same seed, lock free
  }, 120_000)

  it('a clean seed gives the lock back AT ONCE (it is not left on a pooled session)', async () => {
    expect((await seed()).outcome).toBe('seeded')
    // No wait: an explicit unlock is synchronous with the run's end.
    expect(await lockFree(key, 0)).toBe(true)
  }, 120_000)

  it('a seed that THROWS under the lock does not leave the lock behind (its session is destroyed)', async () => {
    await expect(seed({ onPhase: () => { throw new Error('qa: throw under the lock') } })).rejects.toThrow(/throw under the lock/)
    expect(await lockFree()).toBe(true)
    // And the pool is still usable for the next seed, which completes.
    expect((await seed()).outcome).toBe('seeded')
  }, 120_000)

  // ── SUPERSEDED, INITIAL DELETE ─────────────────────────────────────────────

  it('a re-mark landing MID-composition supersedes the run, and the rows it wrote AFTER the re-mark go with it', async () => {
    const connectionBases = new Set(await baseIds('connection-base'))
    expect(connectionBases.size).toBeGreaterThan(0) // anti-void
    const list = await allowList()
    let remarked = false
    // The re-mark lands while the first connection base is being read: the
    // object rows are already written (the re-mark's DELETE takes them), the
    // connection rows are written AFTER it — only the superseded cleanup can
    // remove them.
    const remarkingStorage = new Proxy(storage, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (prop === 'load' || prop === 'loadRange') {
          return async (k: string[]) => {
            if (!remarked && connectionBases.has(k[0]!)) {
              remarked = true
              await markStaticReadModelWorkspace(database.pool, key, 'performance-seed-editable', list)
            }
            return value.call(target, k)
          }
        }
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const report = await seed({ storage: remarkingStorage as never })
    expect(remarked).toBe(true)
    expect(report.outcome).toBe('superseded')
    expect(await seededAt()).toBeNull()
    expect(await baselineCount('connection')).toBe(0)
    expect(await baselineCount()).toBe(0)
    expect((await seed()).outcome).toBe('seeded')
  }, 120_000)

  it('rows an earlier failed seed of THIS mark left (any tag) are rewritten: a stray row does not survive the next seed', async () => {
    await database.pool.query(
      `INSERT INTO read_model_static_baseline_entities (landscape_id, version_id, collection, entity_id, data, compaction_id)
       VALUES ($1, $2, 'object', 'stray-from-a-failed-run', '{"id":"stray-from-a-failed-run"}', 'seed:earlier')`,
      [key.landscapeId, key.versionId])
    const report = await seed()
    expect(report.outcome).toBe('seeded')
    expect((await database.pool.query(
      `SELECT 1 FROM read_model_static_baseline_entities
        WHERE landscape_id = $1 AND version_id = $2 AND entity_id = 'stray-from-a-failed-run'`,
      [key.landscapeId, key.versionId])).rowCount).toBe(0)
    expect((await witnessStaticBaseline({ db: database.pool, storage, workspace: key })).outcome).toBe('complete')
  }, 120_000)

  // ── INCOMPLETE ─────────────────────────────────────────────────────────────

  it('a REFUSED storage write during the composition is `incomplete`, never sealed', async () => {
    forceRefusal.on = true
    const report = await seed()
    forceRefusal.on = false
    expect(report.documents.unreadable).toBe(0) // the refusal alone decides
    expect(report.outcome).toBe('incomplete')
    expect(report.reason).toMatch(/[1-9]\d* storage write\(s\) refused/)
    expect(await seededAt()).toBeNull()
  }, 120_000)

  describe('the empty-base guard', () => {
    /** A workspace whose ModelMeta lists no base shard and whose allow-list
     * names none: the composition is EMPTY. */
    const emptyBaseWorkspace = async (k: WorkspaceKey) => {
      const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
      try {
        const meta = repo.create<Record<string, unknown>>({ schemaVersion: 1 })
        const root = repo.create<Record<string, unknown>>({ modelMetaUrl: meta.url })
        await repo.flush([meta.documentId, root.documentId])
        await database.pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`,
          [k.landscapeId, k.versionId, root.url])
        await markStaticReadModelWorkspace(database.pool, k, 'qa', [{ documentId: meta.documentId, kind: 'model-meta' }])
      } finally {
        await repo.shutdown().catch(() => undefined)
      }
    }

    it('rows exist but no base document is listed: REFUSED (`incomplete`), never sealed as an empty complete table', async () => {
      const k = { landscapeId: key.landscapeId, versionId: `${key.versionId}-empty-base` }
      await emptyBaseWorkspace(k)
      await database.pool.query(`INSERT INTO ro_objects (landscape_id, version_id, id, data) VALUES ($1, $2, 'held-row', '{"id":"held-row"}')`,
        [k.landscapeId, k.versionId])
      const report = await seedStaticBaseline({ db: database.pool, storage, workspace: k })
      expect(report.outcome).toBe('incomplete')
      expect(report.reason).toMatch(/no base document is listed/)
      expect(await seededAt(k)).toBeNull()
    }, 120_000)

    it('control: no rows and no base document — an empty baseline IS complete', async () => {
      const k = { landscapeId: key.landscapeId, versionId: `${key.versionId}-empty-none` }
      await emptyBaseWorkspace(k)
      const report = await seedStaticBaseline({ db: database.pool, storage, workspace: k })
      expect(report.outcome).toBe('seeded')
      expect(report.entities).toEqual({ object: 0, connection: 0 })
    }, 120_000)
  })

  // ── NOT APPLICABLE ─────────────────────────────────────────────────────────

  it('a summary copy still being PREPARED is not applicable: nothing written, nothing marked', async () => {
    await database.pool.query(
      `INSERT INTO read_model_version_copies (landscape_id, version_id, source_version_id, mode, root_document_id)
       VALUES ($1, $2, 'v-source', 'version', 'root-doc')`,
      [key.landscapeId, key.versionId])
    const report = await seed()
    expect(report.outcome).toBe('not-applicable')
    expect(report.reason).toMatch(/preparing/)
    expect(await baselineCount()).toBe(0)
    expect(await seededAt()).toBeNull()
  }, 120_000)

  // ── THE PROJECTOR'S KEEP RULE AND THE SPARSE DRAFT ─────────────────────────

  it('the unseeded KEEP rule does not apply to a sparse draft (its delete stands); it does to its unseeded base', async () => {
    const draft = { landscapeId: key.landscapeId, versionId: `${key.versionId}-draft` }
    await database.pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`,
      [draft.landscapeId, draft.versionId, seeded.rootUrl])
    await markStaticReadModelWorkspace(database.pool, draft, 'sparse-draft', [], key.versionId)
    expect(await seededAt(draft)).toBeNull() // the draft is "unseeded" by its column…
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const onDraft = await withStaticBaselineFallback<{ id: string }>(database.pool, draft, 'object', [], ['gone'], new Set())
      expect(onDraft.deleteIds).toEqual(['gone']) // …yet its delete stands
      // Control: the unseeded summary workspace itself keeps the row.
      const onBase = await withStaticBaselineFallback<{ id: string }>(database.pool, key, 'object', [], ['gone'], new Set())
      expect(onBase.deleteIds).toEqual([])
    } finally {
      warn.mockRestore()
    }
  }, 120_000)

  // ── FSCK'S GATHER ──────────────────────────────────────────────────────────

  it('fsck gather: another version\'s witness never stands for this one (no check of its own = lastCheck null)', async () => {
    const other = { landscapeId: key.landscapeId, versionId: `${key.versionId}-other` }
    await database.pool.query(`INSERT INTO read_model_static_workspaces (landscape_id, version_id, source) VALUES ($1, $2, 'qa')`,
      [other.landscapeId, other.versionId])
    await database.pool.query(
      `INSERT INTO read_model_static_baseline_checks (landscape_id, version_id, outcome, seed_id, missing, attempt_outcome)
       VALUES ($1, $2, 'differs', 'seed:other', 7, 'differs')`,
      [other.landscapeId, other.versionId])
    const facts = await gatherStaticPlaneFacts(database.pool, key, { workspaceAgeMs: 0 })
    expect(facts.baseline).toEqual({ seeded: false, workspaceAgeMs: 0, seededAgeMs: null, verdict: null, lastAttempt: null })
  }, 120_000)

  // ── THE WITNESS ────────────────────────────────────────────────────────────

  it('witness: a DEMOTION landing between the shadow and the comparison is inconclusive and records nothing (no throw)', async () => {
    expect((await seed()).outcome).toBe('seeded')
    const report = await witnessStaticBaseline({
      db: database.pool, storage, workspace: key,
      onPhase: async () => {
        await database.pool.query(`DELETE FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2`,
          [key.landscapeId, key.versionId])
      },
    })
    expect(report.outcome).toBe('inconclusive')
    expect((await database.pool.query(
      `SELECT 1 FROM read_model_static_baseline_checks WHERE landscape_id = $1 AND version_id = $2`,
      [key.landscapeId, key.versionId])).rowCount).toBe(0)
  }, 120_000)
})
