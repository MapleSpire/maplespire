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
 * T-SUM-1 milestone B: the DURABILITY
 * ORDER of the fold and the rotation, on a repo with REAL storage, and the
 * PLANE and OWNERSHIP fences.
 *
 * `registryInboxFold.integration.test.ts` runs on a storage-less repo, where
 * `flush` is a no-op and every "stored before X" claim holds vacuously. Here
 * the repo saves into `automerge_storage` (with a save debounce longer than
 * any test, so NOTHING is stored unless the code flushes), and the oracle is
 * taken AT THE MOMENT of the statement that must come second: the pool is
 * wrapped so that statement first asks storage whether the document it
 * depends on is already there.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Repo, generateAutomergeUrl, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'
import type { Pool, PoolClient } from 'pg'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const WS = { landscapeId: 'ls-registry-durable', versionId: 'v1' }

type Meta = { id: string; name: string; type: string; docUrl: string }
type Shard = { diagrams: Record<string, Meta>; registryInbox?: number }
type Root = { registrySummaryOnly: boolean; modelMetaUrl: string; shardUrls: string[]; registryWriteUrl?: string }

const meta = (id: string): Meta => ({ id, name: `Diagram ${id}`, type: 'context', docUrl: `automerge:${id}doc` })

/** `onQuery(sql, params)` runs BEFORE the statement, on another connection. */
function interceptingPool(pool: Pool, onQuery: (sql: string, params: unknown[]) => Promise<void>): Pool {
  const wrapClient = (client: PoolClient): PoolClient => new Proxy(client, {
    get(target, property, receiver) {
      if (property !== 'query') return Reflect.get(target, property, receiver)
      return async (sql: unknown, params?: unknown[]) => {
        if (typeof sql === 'string') await onQuery(sql, params ?? [])
        return (target.query as (...args: unknown[]) => unknown).call(target, sql, params)
      }
    },
  })
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property === 'connect') return async () => wrapClient(await target.connect())
      if (property === 'query') {
        return async (sql: unknown, params?: unknown[]) => {
          if (typeof sql === 'string') await onQuery(sql, params ?? [])
          return (target.query as (...args: unknown[]) => unknown).call(target, sql, params)
        }
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

describe.skipIf(!CONNECTION)('T-SUM-1 — durability order and fences of the registry fold and rotation (real storage)', () => {
  let database: IsolatedSchemaDb
  let repo: Repo
  let projector: StaticDeltaProjector | null = null
  let root: DocHandle<Root>
  let head: DocHandle<Shard>
  let modelMeta: DocHandle<{ registryInboxUrls: string[]; deletedDiagramIds: string[] }>
  const previousCeiling = process.env.AM_REGISTRY_HEAD_CEILING

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'registry_inbox_durable')
    await ensureReadModelSchema(database.pool)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version',
      status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB,
      PRIMARY KEY (landscape_id, id))`)
    await database.pool.query('CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq')
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root') ON CONFLICT DO NOTHING`,
      [WS.landscapeId, WS.versionId],
    )
    await database.pool.query(`CREATE TABLE IF NOT EXISTS sync_workspace_ownership (
      landscape_id TEXT NOT NULL, version_id TEXT NOT NULL, cell_id TEXT NOT NULL, fencing_token BIGINT NOT NULL,
      lease_observed_expires_at TIMESTAMPTZ NOT NULL, released_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (landscape_id, version_id))`)
  })
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    process.env.AM_REGISTRY_HEAD_CEILING = '2'
    for (const table of [
      'read_model_static_documents', 'read_model_static_document_queue', 'read_model_static_membership_deltas',
      'automerge_document_workspace', 'read_model_registry_folds', 'read_model_registry_fold_sources',
      'read_model_registry_head_rotations', 'ro_diagrams',
    ]) {
      await database.pool.query(`DELETE FROM ${table} WHERE landscape_id = $1 AND version_id = $2`, [WS.landscapeId, WS.versionId])
    }
    await database.pool.query('DELETE FROM automerge_storage')
    await markStaticReadModelWorkspace(database.pool, WS, 'test')
    // A save debounce longer than any test: nothing reaches storage unless the
    // code under test FLUSHES it.
    repo = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [], saveDebounceRate: 600_000 })
    modelMeta = repo.create({ registryInboxUrls: [], deletedDiagramIds: [] })
    head = repo.create<Shard>({ diagrams: {} })
    root = repo.create<Root>({ registrySummaryOnly: true, modelMetaUrl: modelMeta.url, shardUrls: [head.url], registryWriteUrl: head.url })
    await repo.flush()
    await registerStaticReadModelDocuments(database.pool, WS, [
      { documentId: root.documentId, kind: 'root' },
      { documentId: modelMeta.documentId, kind: 'model-meta' },
      { documentId: head.documentId, kind: 'registry-shard' },
    ])
  })
  afterEach(async () => {
    await projector?.stop()
    projector = null
    if (previousCeiling === undefined) delete process.env.AM_REGISTRY_HEAD_CEILING
    else process.env.AM_REGISTRY_HEAD_CEILING = previousCeiling
  })

  async function boot(db: Pool, ownsWorkspace: () => boolean = () => true): Promise<StaticDeltaProjector> {
    projector = new StaticDeltaProjector(repo, db, 250, 10_000, ownsWorkspace)
    await (projector as unknown as { reloadDescriptors(): Promise<void> }).reloadDescriptors()
    return projector
  }
  async function dispatch(instance: StaticDeltaProjector, handle: DocHandle<unknown>, kind: string): Promise<void> {
    await (instance as unknown as {
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }).project({ ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null }, handle)
  }
  /** An inbox declared and enrolled, with its declaration's own effects done. */
  async function inbox(instance: StaticDeltaProjector, ...metas: Meta[]): Promise<DocHandle<Shard>> {
    const box = repo.create<Shard>({ diagrams: Object.fromEntries(metas.map((m) => [m.id, m])), registryInbox: 1 })
    modelMeta.change((doc) => { doc.registryInboxUrls.push(box.url) })
    await repo.flush()
    await dispatch(instance, modelMeta, 'model-meta')
    return box
  }
  const storedChunks = async (documentId: string) => Number((await database.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM automerge_storage WHERE split_part(key, '/', 1) = $1`, [documentId],
  )).rows[0]?.n ?? 0)
  const storedBytes = async (documentId: string) => Number((await database.pool.query<{ n: string }>(
    `SELECT coalesce(sum(octet_length(data)), 0)::text AS n FROM automerge_storage WHERE split_part(key, '/', 1) = $1`, [documentId],
  )).rows[0]?.n ?? 0)
  const headIds = (handle: DocHandle<Shard>) => Object.keys(handle.doc()?.diagrams ?? {}).sort()

  it('the rotated head is STORED before the admitted row that a later rotation resumes from', async () => {
    let storedAtAdmission: number | null = null
    const db = interceptingPool(database.pool, async (sql, params) => {
      if (sql.includes('INSERT INTO read_model_registry_head_rotations')) {
        storedAtAdmission = await storedChunks(String(params[3]))
      }
    })
    const instance = await boot(db)
    const box = await inbox(instance, meta('dg-1'), meta('dg-2'), meta('dg-3'))
    await dispatch(instance, box, 'registry-inbox')
    expect(root.doc()?.registryWriteUrl).not.toBe(head.url)
    expect(storedAtAdmission, 'the admitted row was written').not.toBeNull()
    expect(storedAtAdmission, 'the child had chunks in storage when its admitted row was written').toBeGreaterThan(0)
  })

  /** The ORDER of flushes and statements, as one timeline: a save can also
   * happen on the repo's own schedule, so "the bytes are there" alone cannot
   * tell a flushed write from a lucky one. */
  function timeline(): { events: string[]; db: Pool } {
    const events: string[] = []
    const flush = repo.flush.bind(repo)
    repo.flush = (async (ids?: string[]) => {
      await flush(ids as never)
      events.push(`flush:${(ids ?? ['*']).join(',')}`)
    }) as typeof repo.flush
    const db = interceptingPool(database.pool, async (sql) => {
      if (sql.includes("SET status = 'published'") && sql.includes('read_model_registry_head_rotations')) events.push('sql:published')
      if (sql.includes('INSERT INTO read_model_registry_fold_sources')) events.push('sql:contributions')
    })
    return { events, db }
  }
  const firstIndex = (events: string[], predicate: (event: string) => boolean) => events.findIndex(predicate)

  it('the root naming the new head is FLUSHED and checked durable before the rotation is recorded published', async () => {
    const { events, db } = timeline()
    const instance = await boot(db)
    const box = await inbox(instance, meta('dg-1'), meta('dg-2'), meta('dg-3'))
    const rootBytesBefore = await storedBytes(root.documentId)
    events.length = 0
    await dispatch(instance, box, 'registry-inbox')
    const published = firstIndex(events, (event) => event === 'sql:published')
    const rootFlush = firstIndex(events, (event) => event.startsWith('flush:') && event.includes(root.documentId))
    expect(published, 'the published update ran').toBeGreaterThan(-1)
    expect(rootFlush, 'the root was flushed').toBeGreaterThan(-1)
    expect(rootFlush, 'before `published`').toBeLessThan(published)
    expect(await storedBytes(root.documentId)).toBeGreaterThan(rootBytesBefore)
  })

  it('the heads are FLUSHED before the inbox contributions are recorded (a crash re-forwards, never skips)', async () => {
    const { events, db } = timeline()
    const instance = await boot(db)
    const box = await inbox(instance, meta('dg-1'))
    events.length = 0
    await dispatch(instance, box, 'registry-inbox')
    expect(headIds(head)).toEqual(['dg-1'])
    const recorded = firstIndex(events, (event) => event === 'sql:contributions')
    const headFlush = firstIndex(events, (event) => event.startsWith('flush:') && event.includes(head.documentId))
    expect(recorded, 'the contributions were recorded').toBeGreaterThan(-1)
    expect(headFlush, 'the head was flushed').toBeGreaterThan(-1)
    expect(headFlush, 'before the contributions').toBeLessThan(recorded)
  })

  it('a workspace that LEFT the static plane is never folded nor rotated (no head write, no new document)', async () => {
    const instance = await boot(database.pool)
    const box = await inbox(instance, meta('dg-1'), meta('dg-2'), meta('dg-3'))
    await database.pool.query(
      'DELETE FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2', [WS.landscapeId, WS.versionId],
    )
    const headsBefore = head.heads()
    await dispatch(instance, box, 'registry-inbox')
    expect(head.heads()).toEqual(headsBefore)
    expect(root.doc()?.registryWriteUrl).toBe(head.url)
    const { rows } = await database.pool.query('SELECT 1 FROM read_model_registry_head_rotations WHERE landscape_id = $1', [WS.landscapeId])
    expect(rows).toEqual([])
  })

  it('a cell that does not OWN the workspace never folds nor rotates', async () => {
    const owner = await boot(database.pool)
    const box = await inbox(owner, meta('dg-1'), meta('dg-2'), meta('dg-3'))
    await owner.stop()
    const stranger = await boot(database.pool, () => false)
    const headsBefore = head.heads()
    await dispatch(stranger, box, 'registry-inbox')
    expect(head.heads()).toEqual(headsBefore)
    expect(root.doc()?.registryWriteUrl).toBe(head.url)
  })

  // Milestone C (M2): the child is STORED first, then claimed, allow-listed,
  // enrolled and admitted in ONE fenced transaction; the rotation's SECOND
  // bounded transaction is the fenced check right before the root is written.
  it('the plane lost INSIDE a rotation (after the admission, before the pointer) aborts it: root untouched, the row stays admitted', async () => {
    let begins = 0
    let rotationSeen = false
    const db = interceptingPool(database.pool, async (sql) => {
      if (sql.includes('claim') && sql.includes('automerge_document_workspace')) rotationSeen = true
      if (sql.startsWith('BEGIN; SET LOCAL lock_timeout')) {
        begins += 1
        // The rotation's SECOND bounded transaction (the check before the
        // pointer): demote the workspace just before it, from another connection.
        if (begins === 2) {
          await database.pool.query(
            'DELETE FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2',
            [WS.landscapeId, WS.versionId],
          )
        }
      }
    })
    const instance = await boot(db)
    const box = await inbox(instance, meta('dg-1'), meta('dg-2'), meta('dg-3'))
    await dispatch(instance, box, 'registry-inbox').catch(() => undefined)
    void rotationSeen
    expect(begins, 'the rotation opened its second transaction').toBeGreaterThanOrEqual(2)
    expect(root.doc()?.registryWriteUrl, 'the root still names the old head').toBe(head.url)
    const { rows } = await database.pool.query<{ status: string }>(
      'SELECT status FROM read_model_registry_head_rotations WHERE landscape_id = $1', [WS.landscapeId],
    )
    // Admitted, its child stored: the recovery publishes it if the plane
    // comes back, and skips it while the workspace is ordinary.
    expect(rows).toEqual([{ status: 'admitted' }])
  })

  it('I4: an enrolled inbox whose document never ARRIVED costs the recovery tick no resolve, every tick', async () => {
    const instance = await boot(database.pool)
    const ghost = generateAutomergeUrl()
    modelMeta.change((doc) => { doc.registryInboxUrls.push(ghost) })
    await repo.flush()
    await dispatch(instance, modelMeta, 'model-meta')
    const ghostId = ghost.replace(/^automerge:/, '')
    const { rows } = await database.pool.query<{ owed: boolean }>(
      `SELECT revision > projected_revision AS owed FROM read_model_static_document_queue
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [WS.landscapeId, WS.versionId, ghostId],
    )
    expect(rows, 'enrolled from its pointer (its arrival is projected)').toEqual([{ owed: true }])
    const find = vi.spyOn(repo, 'find')
    try {
      const recover = (instance as unknown as { recoverChangedDocuments(): Promise<void> })
      await recover.recoverChangedDocuments()
      await recover.recoverChangedDocuments()
      expect(find.mock.calls.filter(([url]) => String(url).includes(ghostId))).toEqual([])
    } finally {
      find.mockRestore()
    }
  })

  // ── B3 (milestone C): two cells, two repos, ownership ON ─────────────────
  // Each cell has its OWN Repo on the shared storage, and the projector is
  // fenced by `sync_workspace_ownership` (the production shape with
  // SYNC_CELL_OWNERSHIP=on). The storage adapter here is unfenced on purpose:
  // the oracle is what the stale cell WRITES (its served copy and storage),
  // not whether a second fence happens to catch it.
  describe('B3 — a stale cell during a takeover', () => {
    const tokens = { a: '1', b: '2' }
    const setOwner = async (token: string) => database.pool.query(
      `INSERT INTO sync_workspace_ownership (landscape_id, version_id, cell_id, fencing_token, lease_observed_expires_at)
       VALUES ($1, $2, 'cell', $3, now() + interval '1 hour')
       ON CONFLICT (landscape_id, version_id) DO UPDATE SET fencing_token = EXCLUDED.fencing_token, released_at = NULL`,
      [WS.landscapeId, WS.versionId, token],
    )
    const cells: StaticDeltaProjector[] = []
    const repos: Repo[] = []
    const cell = async (cellRepo: Repo, token: string): Promise<StaticDeltaProjector> => {
      const instance = new StaticDeltaProjector(cellRepo, database.pool, 250, 10_000, () => true, {
        enabled: true, fencingToken: () => token,
      })
      await (instance as unknown as { reloadDescriptors(): Promise<void> }).reloadDescriptors()
      cells.push(instance)
      return instance
    }
    const freshRepo = () => {
      const created = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [], saveDebounceRate: 600_000 })
      repos.push(created)
      return created
    }
    /** What storage holds for the head, read by a third, cold repo. */
    const storedHeadIds = async () => {
      const cold = freshRepo()
      const loaded = await cold.find<Shard>(head.url)
      return Object.keys(loaded.doc()?.diagrams ?? {}).sort()
    }
    afterEach(async () => {
      for (const instance of cells.splice(0)) await instance.stop()
      repos.splice(0)
      await database.pool.query('DELETE FROM sync_workspace_ownership')
    })

    it('a stale owner whose inbox copy is OLDER than the new owner\'s fold deletes nothing from the head', async () => {
      await setOwner(tokens.a)
      const cellA = await cell(repo, tokens.a)
      const box = await inbox(cellA, meta('dg-a'))
      await dispatch(cellA, box, 'registry-inbox')
      await repo.flush()
      const stale = JSON.parse(JSON.stringify(box.doc())) as Shard
      const staleHeads = box.heads()
      // Ownership moves to B. The client's next write (X) reaches B only.
      await setOwner(tokens.b)
      const repoB = freshRepo()
      const cellB = await cell(repoB, tokens.b)
      const boxB = await repoB.find<Shard>(box.url)
      boxB.change((doc) => { doc.diagrams['dg-x'] = meta('dg-x') })
      await repoB.flush()
      await dispatch(cellB, boxB, 'registry-inbox')
      expect(await storedHeadIds()).toEqual(['dg-a', 'dg-x'])
      // A's head copy hears of B's write (sync), A's inbox copy does not.
      const headB = await repoB.find<Shard>(head.url)
      head.merge(headB)
      expect(headIds(head)).toEqual(['dg-a', 'dg-x'])
      // A, still believing it owns the workspace, runs a pass on its stale copy.
      await (cellA as unknown as {
        foldRegistryInboxNow(descriptor: Record<string, unknown>, doc: unknown, revision: number, heads: string[]): Promise<void>
      }).foldRegistryInboxNow({ ...WS, documentId: box.documentId, kind: 'registry-inbox', entityId: null, orgId: null }, stale, 1, staleHeads)
        .catch(() => undefined)
      await repo.flush()
      expect(headIds(head), 'the stale cell\'s served copy keeps X').toEqual(['dg-a', 'dg-x'])
      expect(await storedHeadIds(), 'and so does storage').toEqual(['dg-a', 'dg-x'])
      const { rows } = await database.pool.query<{ deleted: boolean }>(
        `SELECT deleted FROM read_model_registry_folds WHERE landscape_id = $1 AND version_id = $2 AND diagram_id = 'dg-x'`,
        [WS.landscapeId, WS.versionId],
      )
      expect(rows).toEqual([{ deleted: false }])
    })

    it('a stale owner writes NOTHING into the head, even from an up-to-date inbox copy', async () => {
      await setOwner(tokens.a)
      const cellA = await cell(repo, tokens.a)
      const box = await inbox(cellA, meta('dg-a'))
      await dispatch(cellA, box, 'registry-inbox')
      box.change((doc) => { doc.diagrams['dg-a'].name = 'renamed while the lease moves' })
      await repo.flush()
      await setOwner(tokens.b)
      const headsBefore = head.heads()
      await dispatch(cellA, box, 'registry-inbox').catch(() => undefined)
      await repo.flush()
      expect(head.heads(), 'the stale cell did not change its served head').toEqual(headsBefore)
      const cold = await freshRepo().find<Shard>(head.url)
      expect(cold.doc()?.diagrams['dg-a']?.name).toBe('Diagram dg-a')
    })

    it('control: the OWNER of the same harness folds (the oracles above can see a write)', async () => {
      await setOwner(tokens.a)
      const cellA = await cell(repo, tokens.a)
      const box = await inbox(cellA, meta('dg-a'))
      await dispatch(cellA, box, 'registry-inbox')
      box.change((doc) => { doc.diagrams['dg-a'].name = 'renamed by the owner' })
      await dispatch(cellA, box, 'registry-inbox')
      await repo.flush()
      const cold = await freshRepo().find<Shard>(head.url)
      expect(cold.doc()?.diagrams['dg-a']?.name).toBe('renamed by the owner')
    })
  })

  it('control: on the healthy path the same harness rotates (the oracles above can see a rotation)', async () => {
    const instance = await boot(database.pool)
    const box = await inbox(instance, meta('dg-1'), meta('dg-2'), meta('dg-3'))
    await dispatch(instance, box, 'registry-inbox')
    const next = repo.find<Shard>(root.doc()!.registryWriteUrl as AutomergeUrl)
    expect((await next).documentId).not.toBe(head.documentId)
    expect(headIds(head)).toEqual(['dg-1', 'dg-2'])
  })
})
