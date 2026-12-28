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

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import { Repo, type AutomergeUrl } from '@automerge/automerge-repo'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from './testing/isolatedSchema.js'
import { PostgresStorageAdapter } from './automergeStorage.js'
import { DEMO_SEED } from './demoSeed.gen.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

// Production's own dependencies (`publishRootUrl`, the `entities` read), run
// against an isolated schema.
const holder = vi.hoisted(() => ({ pool: null as unknown }))
vi.mock('./db.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get pool() { return holder.pool as Pool },
}))

describe.skipIf(!TEST_DATABASE_URL)('the default workspace of a fresh database (live Postgres)', () => {
  let db: IsolatedSchemaDb
  const savedSecret = process.env.AUTH_SECRET

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'ensure_root_doc')
    holder.pool = db.pool
    process.env.AUTH_SECRET = 'ensure-root-doc-test-secret'
    const { ensureAuthSchema } = await import('./auth/schema.js')
    const { ensureRbacSchema } = await import('./rbac/schema.js')
    const { ensureSyncCellOwnershipSchema } = await import('./syncCells/ownership.js')
    await ensureAuthSchema(db.pool)
    await db.pool.query(`
      CREATE TABLE entities (id TEXT PRIMARY KEY, type TEXT NOT NULL, data JSONB NOT NULL);
      CREATE TABLE automerge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE landscapes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT, org_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      CREATE TABLE versions (
        id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
        label TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT,
        kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
        base_manifest JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      CREATE TABLE landscape_versions (id TEXT PRIMARY KEY, manifest JSONB NOT NULL);
      CREATE TABLE read_model_document_watermarks (document_id TEXT PRIMARY KEY);
      CREATE TABLE read_model_adopt_watermarks (document_id TEXT PRIMARY KEY);
      CREATE TABLE read_model_sealed_product_extracts (product_document_id TEXT PRIMARY KEY);
      CREATE SEQUENCE automerge_arrival_seq;
      CREATE TABLE automerge_storage (
        key TEXT PRIMARY KEY, data BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await ensureRbacSchema(db.pool)
    await ensureSyncCellOwnershipSchema(db.pool)
  })

  afterAll(async () => {
    if (savedSecret === undefined) delete process.env.AUTH_SECRET
    else process.env.AUTH_SECRET = savedSecret
    await db?.teardown()
  })

  beforeEach(async () => {
    await db.pool.query('TRUNCATE entities, automerge_meta, landscapes, versions, automerge_storage CASCADE')
  })

  const server = () => new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [] })
  const read = async (repo: Repo, url: string) =>
    (await repo.find(url as AutomergeUrl)).doc() as Record<string, unknown>

  it('two servers starting together publish one root, and one landscape pointing at it', async () => {
    const { ensureRootDoc } = await import('./automergeServer.js')
    const { ensureDefaultLandscape } = await import('./landscapes.js')
    // Both must have found no root before either publishes, or this proves nothing.
    const documentsOf: number[] = []
    const boot = async () => {
      const repo = server()
      const rootUrl = await ensureRootDoc(repo)
      documentsOf.push(Object.keys(repo.handles).length)
      await ensureDefaultLandscape(rootUrl)
      return rootUrl
    }

    const [first, second] = await Promise.all([boot(), boot()])

    expect(Math.min(...documentsOf)).toBeGreaterThan(7)
    expect(second).toBe(first)
    const { rows: meta } = await db.pool.query('SELECT key, value FROM automerge_meta')
    expect(meta).toEqual([{ key: 'root_url', value: first }])
    const { rows: versions } = await db.pool.query('SELECT landscape_id, root_url FROM versions')
    expect(versions).toEqual([{ landscape_id: 'default', root_url: first }])
    const root = await read(server(), first)
    expect(root.modelMetaUrl).toMatch(/^automerge:/)
  })

  // The same race, with the slower server's publish landing last for certain.
  it('a server that publishes after another one takes the published root', async () => {
    const { ensureRootDoc, rootBootstrapDeps } = await import('./automergeServer.js')
    const first = await ensureRootDoc(server())

    const late = await ensureRootDoc(server(), { ...rootBootstrapDeps, getMeta: async () => null })

    expect(late).toBe(first)
    const { rows } = await db.pool.query('SELECT value FROM automerge_meta')
    expect(rows).toEqual([{ value: first }])
  })

  it('stopped between root_url and the landscape row, the next boot registers the same root', async () => {
    const { ensureRootDoc } = await import('./automergeServer.js')
    const { ensureDefaultLandscape } = await import('./landscapes.js')
    const rootUrl = await ensureRootDoc(server())

    const again = await ensureRootDoc(server())
    await ensureDefaultLandscape(again)

    expect(again).toBe(rootUrl)
    const { rows } = await db.pool.query('SELECT landscape_id, root_url FROM versions')
    expect(rows).toEqual([{ landscape_id: 'default', root_url: rootUrl }])
  })

  it('reads the legacy entities table instead of seeding the demo', async () => {
    const { ensureRootDoc } = await import('./automergeServer.js')
    await db.pool.query(`INSERT INTO entities (id, type, data) VALUES ('o1', 'object', '{"name":"API"}')`)

    const repo = server()
    const root = await read(repo, await ensureRootDoc(repo)) as { modelMetaUrl: string }
    const meta = await read(repo, root.modelMetaUrl) as { objectShardUrls: string[] }

    expect(await read(repo, meta.objectShardUrls[0])).toEqual({ objects: { o1: { id: 'o1', name: 'API' } } })
  })

  it('reads every row of a large entities table', async () => {
    const { ensureRootDoc } = await import('./automergeServer.js')
    await db.pool.query(`INSERT INTO entities (id, type, data)
      SELECT 'o' || n, 'object', jsonb_build_object('name', 'O' || n) FROM generate_series(1, 1500) n`)

    const repo = server()
    const root = await read(repo, await ensureRootDoc(repo)) as { modelMetaUrl: string }
    const meta = await read(repo, root.modelMetaUrl) as { objectShardUrls: string[] }
    const shards = await Promise.all(meta.objectShardUrls.map((url) => read(repo, url)))

    expect(shards.map((shard) => Object.keys(shard.objects as object).length)).toEqual([512, 512, 476, 0])
  })

  // The server cannot boot without the document `root_url` names, and the
  // 'default' landscape can be deleted once its organisation has another one.
  it('the minted-orphan reaper leaves the root alone after its landscape is deleted', async () => {
    const { createEmptyRoot, ensureRootDoc } = await import('./automergeServer.js')
    const { ensureDefaultLandscape } = await import('./landscapes.js')
    const { openBootstrapScope } = await import('./bootstrapScope.js')
    const { setWorkspaceDocumentsRegistrationForTest } = await import('./rbac/docScope.js')
    const { reapMintedOrphans } = await import('./mintedOrphanReaper.js')
    const restore = setWorkspaceDocumentsRegistrationForTest(async () => {})
    try {
      const repo = server()
      const rootUrl = await ensureRootDoc(repo)
      await ensureDefaultLandscape(rootUrl)
      // Control: the same deletion, for a workspace whose ids name its version.
      const orphan = await createEmptyRoot(repo, openBootstrapScope(
        { landscapeId: 'gone', versionId: 'gone-v' }, { kind: 'unfenced', reason: 'no-forker' }))
      await db.pool.query(`DELETE FROM landscapes WHERE id = 'default'`)

      const result = await reapMintedOrphans(server(), { db: db.pool, minimumAgeMs: 0, now: new Date(Date.now() + 60_000) })

      expect([...result.reapedDocumentIds].sort()).toEqual([...orphan.documentIds].sort())
      const root = await read(server(), rootUrl) as { shardUrls: string[] }
      const registry = await read(server(), root.shardUrls[0]) as { diagrams: object }
      expect(Object.keys(registry.diagrams)).toHaveLength(DEMO_SEED.diagrams.length)
    } finally {
      restore()
    }
  })
})
