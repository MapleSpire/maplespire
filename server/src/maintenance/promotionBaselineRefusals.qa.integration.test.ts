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
 * refused saves around promotion step 5b (the
 * flush of the base documents, then the static baseline seed). Every verdict is
 * read back from durable storage through a fresh Repo, never from the Repo that
 * held the write. Skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { Repo, type AutomergeUrl } from '@automerge/automerge-repo'

import { createEmptyRoot } from '../automergeServer.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { openBootstrapScope } from '../bootstrapScope.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { appendMetaUrl } from '../modelMetaUrls.js'
import { coverWorkspace } from '../rbac/claimCoverage.js'
import { digestOfIds } from '../readModel/contentDigest.js'
import { ensureReadModelSchema } from '../readModel/schema.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { promoteSummaryWorkspace, repairSummaryFlag } from './promoteSummaryWorkspace.js'
import { refillStaticBaseline } from './staticBaselineRefill.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const REFUSED = 'storage pool exhausted (qa)'
type Name = 'o-1' | 'o-2' | 'c-1' | 'meta' | 'root'
type Entities = Record<string, Record<string, { name: string }>>

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const idOf = (url: string) => url.slice('automerge:'.length)

describe.skipIf(!CONNECTION)('promotion step 5b under refused saves (QA)', () => {
  let database: IsolatedSchemaDb
  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'promotionRefusalsQa:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'promotion_refusals_qa')
    await ensureReadModelSchema(database.pool)
    await database.pool.query('CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq')
    for (const ddl of [
      `versions (landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT,
         kind TEXT DEFAULT 'version', status TEXT DEFAULT 'active', base_manifest JSONB, PRIMARY KEY (landscape_id, id))`,
      `automerge_storage (key TEXT PRIMARY KEY, data BYTEA NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`,
      `automerge_document_workspace (document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
         registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `workspace_claim_coverage (landscape_id TEXT NOT NULL, version_id TEXT NOT NULL, covered BOOLEAN NOT NULL,
         protocol INTEGER NOT NULL, invalidations BIGINT NOT NULL DEFAULT 0, covered_at TIMESTAMPTZ,
         invalidated_at TIMESTAMPTZ, invalidated_reason TEXT, PRIMARY KEY (landscape_id, version_id))`,
    ]) await database.pool.query(`CREATE TABLE IF NOT EXISTS ${ddl}`)
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  /** An ordinary workspace with two object bases and one connection base. */
  async function provision(landscapeId: string) {
    const { pool } = database
    const where = [landscapeId, 'V']
    const storage = new PostgresStorageAdapter({ db: pool })
    const writer = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const created = await createEmptyRoot(
        writer, openBootstrapScope({ landscapeId, versionId: 'V' }, { kind: 'unfenced', reason: 'no-forker' }), { starterDiagram: true })
      const root = (await findReadyDocument<{ modelMetaUrl?: string; shardUrls?: string[] }>(writer, created.rootUrl)).doc()!
      const meta = await findReadyDocument<Record<string, unknown>>(writer, root.modelMetaUrl!)
      const bases = {
        'o-1': writer.create({ objects: { 'o-1': { id: 'o-1', type: 'system', name: 'Before' } } }),
        'o-2': writer.create({ objects: { 'o-2': { id: 'o-2', type: 'system', name: 'Before' } } }),
        'c-1': writer.create({ connections: { 'c-1': { id: 'c-1', fromId: 'o-1', toId: 'o-2', name: 'Before' } } }),
      }
      meta.change((doc) => {
        appendMetaUrl(doc, 'objectShardUrls', bases['o-1'].url)
        appendMetaUrl(doc, 'objectShardUrls', bases['o-2'].url)
        appendMetaUrl(doc, 'connectionShardUrls', bases['c-1'].url)
      })
      await writer.flush()
      await pool.query('INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)', [...where, created.rootUrl])
      await pool.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) SELECT id, $1, $2 FROM unnest($3::text[]) id`,
        [...where, [...created.documentIds, ...Object.values(bases).map((base) => base.documentId)]])
      const registry = (await findReadyDocument<{ diagrams: Record<string, { docUrl: string }> }>(writer, root.shardUrls![0]!)).doc()!
      const [diagramId, diagram] = Object.entries(registry.diagrams)[0]!
      await pool.query('INSERT INTO ro_diagrams (landscape_id, version_id, id, data) VALUES ($1, $2, $3, $4::jsonb)',
        [...where, diagramId, JSON.stringify({ id: diagramId, docUrl: diagram.docUrl })])
      for (const id of ['o-1', 'o-2']) {
        await pool.query('INSERT INTO ro_objects (landscape_id, version_id, id, data) VALUES ($1, $2, $3, $4::jsonb)',
          [...where, id, JSON.stringify({ id, type: 'system', name: 'Before' })])
      }
      await pool.query(`INSERT INTO ro_connections (landscape_id, version_id, id, data, from_id, to_id)
        VALUES ($1, $2, 'c-1', $3::jsonb, 'o-1', 'o-2')`,
      [...where, JSON.stringify({ id: 'c-1', fromId: 'o-1', toId: 'o-2', name: 'Before' })])
      await coverWorkspace(pool, { landscapeId, versionId: 'V' }, '0')
      await pool.query(
        `INSERT INTO read_model_projection_state (landscape_id, version_id, observed_generation, projected_generation,
           projector_attached, projector_instance_id, last_projected_at, last_projection_kind, content_digest)
         VALUES ($1, $2, 1, 1, true, 'qa', now(), 'cold_build', $3::jsonb)`,
        [...where, JSON.stringify({
          object: { ...digestOfIds(['o-1', 'o-2']), g: 1 }, connection: { ...digestOfIds(['c-1']), g: 1 },
          group: { ...digestOfIds([]), g: 1 }, diagram: { ...digestOfIds([diagramId]), g: 1 },
        })])
      const urls: Record<Name, AutomergeUrl> = {
        'o-1': bases['o-1'].url, 'o-2': bases['o-2'].url, 'c-1': bases['c-1'].url,
        meta: root.modelMetaUrl as AutomergeUrl, root: created.rootUrl as AutomergeUrl,
      }
      return { key: { landscapeId, versionId: 'V' }, storage, urls }
    } finally {
      await writer.shutdown()
    }
  }
  type Workspace = Awaited<ReturnType<typeof provision>>

  /** A storage that refuses, per document, the next N saves (after `delayMs`). */
  function refusing(workspace: Workspace) {
    const left = new Map<Name, number>()
    const refused: Name[] = []
    const state = { delayMs: 0 }
    const storage = new Proxy(workspace.storage, {
      get(target, prop) {
        const value = Reflect.get(target, prop) as unknown
        if (typeof value !== 'function') return value
        if (prop !== 'save' && prop !== 'saveBatch') return value.bind(target)
        return async (...args: unknown[]) => {
          const keys = JSON.stringify(args[0])
          for (const [name, count] of left) {
            if (count <= 0 || !keys.includes(idOf(workspace.urls[name]))) continue
            left.set(name, count - 1)
            refused.push(name)
            if (state.delayMs) await pause(state.delayMs)
            throw new Error(REFUSED)
          }
          return value.apply(target, args)
        }
      },
    })
    return { storage, left, refused, state }
  }

  async function edit(repo: Repo, workspace: Workspace, name: 'o-1' | 'o-2' | 'c-1', value: string) {
    const handle = await findReadyDocument<Entities>(repo, workspace.urls[name])
    handle.change((doc) => { doc[name === 'c-1' ? 'connections' : 'objects']![name]!.name = value })
  }

  /** What a restarted server would find. */
  async function durable(workspace: Workspace) {
    const { pool } = database
    const where = [workspace.key.landscapeId, workspace.key.versionId]
    const count = async (table: string) => Number((await pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM ${table} WHERE landscape_id = $1 AND version_id = $2`, where)).rows[0]!.n)
    const reader = new Repo({ storage: new PostgresStorageAdapter({ db: pool }), network: [] })
    try {
      const doc = async <T extends object>(name: Name) => (await findReadyDocument<T>(reader, workspace.urls[name])).doc()!
      const { rows } = await pool.query<{ entity_id: string; name: string }>(
        `SELECT entity_id, data->>'name' AS name FROM read_model_static_baseline_entities
          WHERE landscape_id = $1 AND version_id = $2 ORDER BY entity_id`, where)
      return {
        marked: await count('read_model_static_workspaces') === 1,
        sealed: await count('read_model_static_baseline_seeds') === 1,
        baseline: Object.fromEntries(rows.map((row) => [row.entity_id, row.name])),
        stored: {
          'o-1': (await doc<Entities>('o-1')).objects!['o-1']!.name,
          'o-2': (await doc<Entities>('o-2')).objects!['o-2']!.name,
          'c-1': (await doc<Entities>('c-1')).connections!['c-1']!.name,
        },
        metaStatic: (await doc<{ staticBaseline?: boolean }>('meta')).staticBaseline === true,
        rootSummary: (await doc<{ registrySummaryOnly?: boolean }>('root')).registrySummaryOnly === true,
      }
    } finally {
      await reader.shutdown()
    }
  }

  function promote(workspace: Workspace, repo: Repo, onStep: (step: string) => Promise<void>) {
    let now = 1_700_000_000_000
    return promoteSummaryWorkspace({
      db: database.pool, repo, storage: workspace.storage, workspace: workspace.key, apply: true, residency: null,
      connectedPeers: () => 0, expectedProjectorInstanceId: 'qa', clock: () => now, sleep: async (ms) => { now += ms },
      hooks: { onStep: async (step) => { await onStep(step) } },
    })
  }

  const EDITED = { 'o-1': 'Last', 'o-2': 'Last', 'c-1': 'Last' }
  const BEFORE = { 'o-1': 'Before', 'o-2': 'Before', 'c-1': 'Before' }
  const FLIPPED = { marked: true, metaStatic: true, rootSummary: true }

  it.each([
    { label: 'connection base, 2 refusals', refuse: { 'c-1': 2 }, outcome: 'seeded', stored: EDITED },
    { label: 'connection base, exactly 3 refusals', refuse: { 'c-1': 3 }, outcome: 'failed', stored: { ...EDITED, 'c-1': 'Before' } },
    { label: 'one object base of two, every save', refuse: { 'o-2': Infinity }, outcome: 'failed', stored: { ...EDITED, 'o-2': 'Before' } },
    { label: 'all three bases, once each', refuse: { 'o-1': 1, 'o-2': 1, 'c-1': 1 }, outcome: 'seeded', stored: EDITED },
    { label: 'every base, every save', refuse: { 'o-1': Infinity, 'o-2': Infinity, 'c-1': Infinity }, outcome: 'failed', stored: BEFORE },
  ])('flush refused: $label -> $outcome, flipped, and never a sealed partial baseline', async ({ label, refuse, outcome, stored }) => {
    const workspace = await provision(`L-flush ${label}`)
    const store = refusing(workspace)
    const repo = new Repo({ storage: store.storage, network: [], saveDebounceRate: 3_600_000 })
    try {
      const report = await promote(workspace, repo, async (step) => {
        if (step === 'static-committed') for (const name of ['o-1', 'o-2', 'c-1'] as const) await edit(repo, workspace, name, 'Last')
        if (step === 'fence-waited') for (const [name, count] of Object.entries(refuse)) store.left.set(name as Name, count)
      })
      expect(new Set(store.refused), 'anti-void').toEqual(new Set(Object.keys(refuse)))
      expect(report.blockers).toEqual([])
      expect(report.applied!.baselineSeed).toMatchObject({ outcome, reason: outcome === 'failed' ? REFUSED : null })
      await pause(50) // saves of the last wave may still be landing
      expect(await durable(workspace)).toEqual({
        ...FLIPPED, stored, sealed: outcome === 'seeded', baseline: outcome === 'seeded' ? EDITED : {},
      })
    } finally {
      store.left.clear()
      await repo.shutdown()
    }
  }, 60_000)

  it('a BACKGROUND save refused before step 5b is made good by the flush', async () => {
    const workspace = await provision('L-background')
    const store = refusing(workspace)
    const repo = new Repo({ storage: store.storage, network: [], saveDebounceRate: 10 })
    try {
      const report = await promote(workspace, repo, async (step) => {
        if (step === 'static-committed') {
          store.left.set('c-1', Infinity)
          await edit(repo, workspace, 'c-1', 'Last')
          await expect.poll(() => store.refused.length, { timeout: 5_000 }).toBeGreaterThan(0)
          await pause(50)
        }
        if (step === 'fence-waited') {
          expect((await durable(workspace)).stored['c-1'], 'anti-void: not durable yet').toBe('Before')
          store.left.clear()
        }
      })
      expect(report.applied!.baselineSeed).toMatchObject({ outcome: 'seeded' })
      expect(await durable(workspace)).toEqual({
        ...FLIPPED, sealed: true, stored: { ...BEFORE, 'c-1': 'Last' }, baseline: { ...BEFORE, 'c-1': 'Last' },
      })
    } finally {
      store.left.clear()
      await repo.shutdown()
    }
  }, 60_000)

  it('a BACKGROUND save still in flight at step 5b, refused during the flush, is retried', async () => {
    const workspace = await provision('L-inflight')
    const store = refusing(workspace)
    const repo = new Repo({ storage: store.storage, network: [], saveDebounceRate: 10 })
    try {
      const report = await promote(workspace, repo, async (step) => {
        if (step !== 'fence-waited') return
        store.state.delayMs = 200
        store.left.set('o-2', 1)
        await edit(repo, workspace, 'o-2', 'Last')
        await expect.poll(() => store.refused.length, { timeout: 5_000, interval: 5 }).toBe(1)
      })
      expect(report.applied!.baselineSeed).toMatchObject({ outcome: 'seeded' })
      expect(report.applied!.baselineFlushMs, 'anti-void: the flush waited for the save in flight').toBeGreaterThan(50)
      expect(await durable(workspace)).toEqual({
        ...FLIPPED, sealed: true, stored: { ...BEFORE, 'o-2': 'Last' }, baseline: { ...BEFORE, 'o-2': 'Last' },
      })
    } finally {
      store.left.clear()
      await repo.shutdown()
    }
  }, 60_000)

  it.each([
    { label: 'meta', refuse: ['meta'], sealed: true, metaStatic: false },
    { label: 'root', refuse: ['root'], sealed: true, metaStatic: true },
    { label: 'base and meta', refuse: ['o-1', 'meta'], sealed: false, metaStatic: false },
    { label: 'base and root', refuse: ['o-1', 'root'], sealed: false, metaStatic: true },
  ] as { label: string; refuse: Name[]; sealed: boolean; metaStatic: boolean }[])(
    'refused after step 5b too ($label): the promotion THROWS, the root is not flipped, the baseline is whole or absent',
    async ({ label, refuse, sealed, metaStatic }) => {
      const workspace = await provision(`L-after ${label}`)
      const store = refusing(workspace)
      const repo = new Repo({ storage: store.storage, network: [], saveDebounceRate: 3_600_000 })
      let closed = false
      try {
        await expect(promote(workspace, repo, async (step) => {
          if (step === 'static-committed') await edit(repo, workspace, 'o-1', 'Last')
          if (step === 'fence-waited') for (const name of refuse) store.left.set(name, Infinity)
        })).rejects.toThrow(REFUSED)
        expect(new Set(store.refused), 'anti-void').toEqual(new Set(refuse))
        const written = { ...BEFORE, 'o-1': 'Last' }
        expect(await durable(workspace)).toEqual({
          marked: true, rootSummary: false, metaStatic, sealed,
          stored: sealed ? written : BEFORE, baseline: sealed ? written : {},
        })
        // Storage answers again. The documented way out, by the operator's own
        // process: the flag repair, then the refill; nothing here is stuck.
        store.left.clear()
        await repo.shutdown()
        closed = true
        const operator = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [], saveDebounceRate: 0 })
        try {
          const repaired = await repairSummaryFlag({ db: database.pool, repo: operator, workspace: workspace.key, apply: true, sleep: async () => undefined })
          // The shutdown flush lands the root flip this Repo still held.
          expect(repaired.blockers.map((blocker) => blocker.code)).toEqual(refuse.includes('root') ? ['not-hybrid'] : [])
        } finally {
          await operator.shutdown()
        }
        const refilled = await refillStaticBaseline({
          db: database.pool, storage: workspace.storage, workspace: workspace.key, apply: true })
        expect({ ok: refilled.ok, seed: refilled.seed?.outcome }).toEqual({
          // The flag repair seeds too, when there was a flag to repair.
          ok: true, seed: sealed || !refuse.includes('root') ? 'already-seeded' : 'seeded' })
        expect(await durable(workspace)).toEqual({ ...FLIPPED, sealed: true, stored: written, baseline: written })
      } finally {
        store.left.clear()
        if (!closed) await repo.shutdown()
      }
    }, 60_000)

  it('the operator refill run while the server still holds the refused write: what it seals, and what puts it right', async () => {
    const workspace = await provision('L-refill')
    const store = refusing(workspace)
    const repo = new Repo({ storage: store.storage, network: [], saveDebounceRate: 3_600_000 })
    const refill = (options: { apply?: boolean; reseed?: boolean } = {}) => refillStaticBaseline({
      db: database.pool, storage: new PostgresStorageAdapter({ db: database.pool }), workspace: workspace.key, ...options,
    })
    let closed = false
    try {
      const report = await promote(workspace, repo, async (step) => {
        if (step !== 'fence-waited') return
        await edit(repo, workspace, 'o-1', 'Last')
        store.left.set('o-1', Infinity)
      })
      expect(report.applied!.baselineSeed).toMatchObject({ outcome: 'failed' })
      store.left.clear()

      const early = await refill({ apply: true })
      expect({ ok: early.ok, seed: early.seed?.outcome, check: early.check.outcome }, 'the command exits 0 on it')
        .toEqual({ ok: true, seed: 'seeded', check: 'complete' })
      const sealedEarly = await durable(workspace)
      expect(sealedEarly.sealed).toBe(true)
      expect(sealedEarly.baseline['o-1'], 'the sealed baseline lacks the write').toBe('Before')

      // The server stops cleanly: its shutdown flush makes the write durable.
      await repo.shutdown()
      closed = true
      const late = await refill()
      expect((await durable(workspace)).stored['o-1']).toBe('Last')
      expect({ ok: late.ok, check: late.check.outcome }).toEqual({ ok: false, check: 'differs' })
      const applyOnly = await refill({ apply: true })
      expect(applyOnly.ok, '--apply alone does not repair a sealed table').toBe(false)
      expect((await refill({ apply: true, reseed: true })).ok).toBe(true)
      expect((await durable(workspace)).baseline['o-1']).toBe('Last')
    } finally {
      store.left.clear()
      if (!closed) await repo.shutdown()
    }
  }, 60_000)

  // The real adapter, refused by its own lock ceiling: it retries the save by
  // itself on a backoff, so the write lands with no edit, flush or restart.
  it('a ceiling refusal: the refill seals the old value, then the adapter lands the write by itself and the witness sees it', async () => {
    const { pool, schema } = database
    const workspace = await provision('L-ceiling')
    const writeDb = guardIdleClientErrors(new pg.Pool({
      connectionString: CONNECTION, max: 4, options: `-c search_path=${schema} -c lock_timeout=150ms`,
    }), 'promotionRefusalsQa:write')
    const adapter = new PostgresStorageAdapter({ db: pool, writeDb, ceilingRetryDelaysMs: [3_000] })
    const repo = new Repo({ storage: adapter, network: [], saveDebounceRate: 3_600_000 })
    const refill = (options: { apply?: boolean; reseed?: boolean } = {}) => refillStaticBaseline({
      db: pool, storage: new PostgresStorageAdapter({ db: pool }), workspace: workspace.key, ...options,
    })
    const blocker = await pool.connect()
    try {
      const report = await promote(workspace, repo, async (step) => {
        if (step === 'fence-waited') {
          await edit(repo, workspace, 'o-1', 'Last')
          await blocker.query('BEGIN')
          await blocker.query('LOCK TABLE automerge_storage IN SHARE MODE') // reads pass, writes wait
        }
        if (step === 'baseline-seeded') await blocker.query('COMMIT')
      })
      expect(report.applied!.baselineSeed).toMatchObject({ outcome: 'failed', reason: expect.stringContaining('lock timeout') })
      expect(report.applied!.baselineFlushMs, 'the failed tries are timed').toBeGreaterThanOrEqual(400)
      expect(adapter.hasUnsavedWrite(idOf(workspace.urls['o-1'])), 'the server knows the write is held').toBe(true)
      expect(await refill({ apply: true })).toMatchObject({ ok: true, seed: { outcome: 'seeded' } })
      expect((await durable(workspace)).baseline['o-1']).toBe('Before')
      await expect.poll(async () => (await durable(workspace)).stored['o-1'], { timeout: 10_000, interval: 200 }).toBe('Last')
      expect(await refill()).toMatchObject({ ok: false, check: { outcome: 'differs' } })
      expect((await refill({ apply: true, reseed: true })).ok).toBe(true)
      expect((await durable(workspace)).baseline['o-1']).toBe('Last')
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined)
      blocker.release()
      await repo.shutdown()
      adapter.close()
      await writeDb.end()
    }
  }, 60_000)
})
