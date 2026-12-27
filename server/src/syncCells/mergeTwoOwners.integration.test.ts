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
 * A MERGE WHOSE PARENT AND DRAFT BELONG TO TWO CELLS.
 *
 * The merge runs on the parent's owner, `live`. That cell forked the draft, so
 * it still holds the draft's documents as they were at the fork. The draft is
 * owned, and edited, by `drafts`. Without a refusal `live` merges its own old
 * copy: the answer is a success, the draft is marked merged, and the edits
 * made on `drafts` are in no live model.
 *
 * Two cells, one durable store, simulated leases: the fixture of
 * `mcpToolRelay.integration.test.ts`. "What is in the live model" is asked of
 * a THIRD, cold repo, never of either cell's memory.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { Repo } from '@automerge/automerge-repo'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import type { WorkspaceKey } from '../rbac/docScope.js'
import type { SyncCellOwnership } from './ownership.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

type Cell = 'live' | 'drafts'

/** The debounced save is ~100 ms; this leaves room for the round trip. */
const SAVE_WINDOW_MS = 700
const LANDSCAPE = 'default'
const PARENT = 'merge-parent'
const OBJECT_ID = 'obj-under-test'
const INITIAL_NAME = 'Before any edit'
const REFUSAL = /held by two different servers.*Nothing was changed/s

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no TCP port')
  return address.port
}

describe.skipIf(!TEST_DATABASE_URL)('a merge whose parent and draft have two owners (live Postgres, two cells)', () => {
  let db: IsolatedSchemaDb
  const cells = new AsyncLocalStorage<Cell>()
  const servers: Server[] = []
  const ports: Record<Cell, number> = { live: 0, drafts: 0 }
  let repos: Record<Cell, Repo>
  let uninstall: (() => void) | null = null
  const previousAuth = process.env.AUTH

  /** Which cell holds the PARTITION of a version, and which one the LEASE.
   *  They differ for real between `create_draft` and the next reconcile. */
  const partitionHolder = new Map<string, Cell>()
  const leaseHolder = new Map<string, Cell>()
  const tokens = new Map<string, string>()
  /** The slot of this version leaves after being asked about `asks` times. */
  let leaving: { versionId: string; asks: number } | null = null

  const ownershipOf = (cell: () => Cell | undefined) => {
    const owns = (key: WorkspaceKey): boolean => leaseHolder.get(key.versionId) === cell()
    return {
      enabled: true,
      owns,
      ownsPartition: (key: WorkspaceKey): boolean => {
        if (leaving?.versionId === key.versionId && leaving.asks-- <= 0) return false
        return partitionHolder.get(key.versionId) === cell()
      },
      fencingToken: (key: WorkspaceKey): string | null => (owns(key) ? tokens.get(key.versionId) ?? '7' : null),
    }
  }

  const routerOwnership = (cell: Cell): SyncCellOwnership => ({
    ...ownershipOf(() => cell),
    partitionFor: (key: WorkspaceKey) => (partitionHolder.get(key.versionId) === 'drafts' ? 1 : 0),
    resolveOwner: async (key: WorkspaceKey) => {
      const holder = leaseHolder.get(key.versionId)
      return holder ? { cellId: holder, token: '7', partition: 0, advertiseUrl: `http://127.0.0.1:${ports[holder]}` } : null
    },
    onOwnershipLost: () => () => undefined,
    snapshot: () => ({ cellId: cell, partitionIndex: cell === 'live' ? 0 : 1 } as never),
    readSnapshot: () => ({ cellId: cell, partitionIndex: cell === 'live' ? 0 : 1 } as never),
  })

  const storageFor = (cell: Cell): PostgresStorageAdapter =>
    new PostgresStorageAdapter({ db: db.pool, ownership: ownershipOf(() => cell) })

  /** Give a version to a cell, durably (the storage fence reads the row). */
  async function give(versionId: string, cell: Cell): Promise<void> {
    partitionHolder.set(versionId, cell)
    leaseHolder.set(versionId, cell)
    await db.pool.query(
      `INSERT INTO sync_workspace_ownership (
         landscape_id, version_id, cell_id, fencing_token, lease_observed_expires_at, released_at
       ) VALUES ($1, $2, $3, '7', NOW() + INTERVAL '1 hour', NULL)
       ON CONFLICT (landscape_id, version_id) DO UPDATE SET cell_id = EXCLUDED.cell_id`,
      [LANDSCAPE, versionId, cell])
  }

  beforeAll(async () => {
    process.env.AUTH = 'off'
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'merge_two_owners')
    vi.doMock('../db.js', () => ({ pool: db.pool }))
    vi.resetModules()

    const authSchema = await import('../auth/schema.js')
    const rbacSchema = await import('../rbac/schema.js')
    await authSchema.ensureAuthSchema(db.pool)
    await rbacSchema.ensureRbacSchema(db.pool)
    await db.pool.query(`
      CREATE TABLE IF NOT EXISTS landscapes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT, org_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`)
    await db.pool.query(`
      CREATE TABLE IF NOT EXISTS versions (
        id TEXT PRIMARY KEY,
        landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
        label TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT,
        kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
        base_manifest JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`)
    await db.pool.query('CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq')
    await db.pool.query(`
      CREATE TABLE IF NOT EXISTS automerge_storage (
        key TEXT PRIMARY KEY, data BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq')
      )`)
    const ownershipSchema = await import('./ownership.js')
    await ownershipSchema.ensureSyncCellOwnershipSchema(db.pool)
    const readModelSchema = await import('../readModel/schema.js')
    await readModelSchema.ensureReadModelSchema(db.pool)
    const aiSchema = await import('../ai/core/schema.js')
    await aiSchema.ensureAiSchema(db.pool)
    const orgId = await authSchema.ensureDefaultOrg(db.pool)

    const docScope = await import('../rbac/docScope.js')
    const bootstrapScope = await import('../bootstrapScope.js')
    const { registerAiFeature } = await import('../ai/index.js')
    const { requireAuth } = await import('../auth/middleware.js')
    const { createWorkspaceHttpRouting } = await import('./workspaceHttpRoute.js')

    repos = { live: new Repo({ storage: storageFor('live') }), drafts: new Repo({ storage: storageFor('drafts') }) }
    new docScope.WorkspaceDocIndex(repos.live, db.pool)

    const model = repos.live.create<Record<string, unknown>>({
      objects: {
        [OBJECT_ID]: {
          id: OBJECT_ID, type: 'system', name: INITIAL_NAME,
          tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live',
          properties: {}, position: { x: 0, y: 0 }, size: { width: 160, height: 100 },
        },
      },
      connections: {}, groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
    })
    const shard = repos.live.create<Record<string, unknown>>({ diagrams: {} })
    const root = repos.live.create<Record<string, unknown>>({ modelUrl: model.url, shardUrls: [shard.url] })
    await db.pool.query('INSERT INTO landscapes (id, name, default_version_id, org_id) VALUES ($1, $2, $3, $4)',
      [LANDSCAPE, 'Two owners', PARENT, orgId])
    await db.pool.query('INSERT INTO versions (id, landscape_id, label, root_url) VALUES ($1, $2, $3, $4)',
      [PARENT, LANDSCAPE, 'Main', root.url])
    for (const handle of [root, model, shard]) {
      await db.pool.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id)
         VALUES ($1, $2, $3) ON CONFLICT (document_id) DO NOTHING`,
        [handle.documentId, LANDSCAPE, PARENT])
    }
    await give(PARENT, 'live')
    await repos.live.flush()

    uninstall = bootstrapScope.installBootstrapOwnership({
      required: () => true,
      current: () => (cells.getStore() ? ownershipOf(() => cells.getStore()) : null),
    })

    for (const cell of ['live', 'drafts'] as const) {
      const app = express()
      app.use((_request, _response, next) => cells.run(cell, next))
      app.use(express.json())
      app.use('/api', requireAuth())
      app.use(createWorkspaceHttpRouting({
        db: db.pool, ownership: () => routerOwnership(cell), ownershipRequired: () => true,
      }))
      await registerAiFeature(app, {
        repo: repos[cell], rootUrl: root.url, pool: db.pool,
        ownership: () => routerOwnership(cell), ownershipRequired: () => true,
      })
      const server = createServer(app)
      servers.push(server)
      ports[cell] = await listen(server)
    }
  }, 120_000)

  afterAll(async () => {
    while (servers.length) {
      const server = servers.pop()!
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    uninstall?.()
    if (previousAuth === undefined) delete process.env.AUTH
    else process.env.AUTH = previousAuth
    await db?.teardown()
    vi.doUnmock('../db.js')
    vi.resetModules()
  })

  beforeEach(async () => { leaving = null; await give(PARENT, 'live') })

  interface ToolAnswer { status: number; route: string | null; result: Record<string, unknown>; body: Record<string, unknown> }

  async function tool(cell: Cell, name: string, input: Record<string, unknown>, versionId = PARENT): Promise<ToolAnswer> {
    const response = await fetch(`http://127.0.0.1:${ports[cell]}/api/ai/tools/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ landscapeId: LANDSCAPE, versionId, input }),
    })
    const body = (await response.json()) as Record<string, unknown>
    return {
      status: response.status,
      route: response.headers.get('x-maplespire-sync-route'),
      result: (body.result ?? {}) as Record<string, unknown>,
      body,
    }
  }

  async function mcpMerge(cell: Cell, draftId: string): Promise<Record<string, unknown>> {
    const response = await fetch(`http://127.0.0.1:${ports[cell]}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'merge_draft', arguments: { landscapeId: LANDSCAPE, versionId: PARENT, draftId } },
      }),
    })
    const body = (await response.json()) as { result?: { content?: Array<{ text?: string }> } }
    return JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
  }

  const status = async (versionId: string): Promise<unknown> =>
    (await db.pool.query('SELECT status FROM versions WHERE id = $1', [versionId])).rows[0]?.status
  const versionCount = async (): Promise<number> =>
    Number((await db.pool.query('SELECT count(*) AS n FROM versions')).rows[0].n)

  async function nameIn(repo: Repo, versionId: string): Promise<unknown> {
    const { rows } = await db.pool.query('SELECT root_url FROM versions WHERE id = $1', [versionId])
    const root = (await findReadyDocument<Record<string, unknown>>(repo, rows[0].root_url)).doc()
    const model = (await findReadyDocument<Record<string, unknown>>(repo, root!.modelUrl as never)).doc()
    return (model?.objects as Record<string, { name?: unknown }>)[OBJECT_ID]?.name
  }
  /** What a cell that starts now would read. */
  const durableName = (versionId: string): Promise<unknown> => nameIn(new Repo({ storage: storageFor('live') }), versionId)

  async function newDraft(): Promise<string> {
    const created = await tool('live', 'create_draft', { label: 'Under test' })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    return (created.result.draft as { id: string }).id
  }

  /** A draft forked by `live`, then owned and edited by `drafts`. */
  async function draftEditedElsewhere(name: string): Promise<string> {
    const draftId = await newDraft()
    const before = await nameIn(repos.live, draftId)
    await give(draftId, 'drafts')
    const edit = await tool('drafts', 'update_model_object', { id: OBJECT_ID, name }, draftId)
    expect(edit, JSON.stringify(edit.body)).toMatchObject({ status: 200, route: 'owner' })
    await sleep(SAVE_WINDOW_MS)
    expect(await durableName(draftId), 'the premise: the edit is durable').toBe(name)
    expect(await nameIn(repos.live, draftId), 'the premise: `live` still holds the old draft').toBe(before)
    return draftId
  }

  it('CONTROL — one owner for both: the merge carries the edit', async () => {
    const draftId = await newDraft()
    await give(draftId, 'live')
    await tool('live', 'update_model_object', { id: OBJECT_ID, name: 'Edited beside the parent' }, draftId)
    const merged = await tool('live', 'merge_draft', { draftId })
    expect(merged.result, JSON.stringify(merged.body)).toMatchObject({ merged: true })
    await sleep(SAVE_WINDOW_MS)
    expect(await durableName(PARENT)).toBe('Edited beside the parent')
  }, 60_000)

  it.each(['direct door', '/mcp'] as const)('S12 — two owners: refused, nothing written, the draft intact (%s)', async (door) => {
    const liveBefore = await durableName(PARENT)
    const edited = `Edited on the other cell, ${door}`
    const draftId = await draftEditedElsewhere(edited)
    const versionsBefore = await versionCount()

    const answer = door === '/mcp' ? await mcpMerge('live', draftId) : (await tool('live', 'merge_draft', { draftId })).result
    await sleep(SAVE_WINDOW_MS)

    expect({
      merged: answer.merged, draft: await status(draftId), live: await durableName(PARENT), versions: await versionCount(),
    }).toEqual({ merged: false, draft: 'active', live: liveBefore, versions: versionsBefore })
    expect(answer.blocked).toMatch(REFUSAL)
    expect(answer).toMatchObject({ code: 'merge-two-owners', retryable: false })
    expect(await durableName(draftId), 'the draft keeps its edit').toBe(edited)
  }, 60_000)

  it('the same draft merges, edit included, once one cell holds both', async () => {
    const draftId = await draftEditedElsewhere('Edited, then brought together')
    expect((await tool('live', 'merge_draft', { draftId })).result.merged).toBe(false)

    // The parent moves to the cell that has the draft: that cell reads both.
    await give(PARENT, 'drafts')
    const merged = await tool('live', 'merge_draft', { draftId })
    expect(merged, JSON.stringify(merged.body)).toMatchObject({ route: 'proxied', result: { merged: true } })
    await sleep(SAVE_WINDOW_MS)
    expect(await durableName(PARENT)).toBe('Edited, then brought together')
  }, 60_000)

  it('a draft whose lease is not taken yet, on a partition held here, merges: one slot never refuses', async () => {
    const draftId = await newDraft()
    partitionHolder.set(draftId, 'live')
    expect(leaseHolder.has(draftId), 'the premise: no lease yet').toBe(false)
    const merged = await tool('live', 'merge_draft', { draftId })
    expect(merged.result, JSON.stringify(merged.body)).toMatchObject({ merged: true })
  }, 60_000)

  it.each(['direct door', '/mcp'] as const)('a slot taken BACK, the draft’s lease not yet: refused, retryable, the edit not lost (%s)', async (door) => {
    const edited = `Edited while the slot was away, ${door}`
    const draftId = await draftEditedElsewhere(edited)
    // The other cell is gone. This one holds the slot again and has admitted
    // the parent; the draft is still to come, so its old copy is still cached.
    partitionHolder.set(draftId, 'live')
    leaseHolder.delete(draftId)
    const { bootstrapScopeSnapshot } = await import('../bootstrapScope.js')
    const counted = bootstrapScopeSnapshot()

    if (door === '/mcp') expect(await mcpMerge('live', draftId).catch(() => ({ merged: false }))).not.toMatchObject({ merged: true })
    else expect(await tool('live', 'merge_draft', { draftId })).toMatchObject({ status: 503, body: { code: 'sync-cell-not-owner', retryable: true } })
    expect(await status(draftId)).toBe('active')
    expect(await durableName(draftId)).toBe(edited)
    // The metric watches for the PARENT's writes on the wrong cell.
    expect(bootstrapScopeSnapshot()).toMatchObject({ opened: counted.opened, refusedAtOpen: counted.refusedAtOpen })
  }, 60_000)

  it('the draft’s slot leaves while the merge reads: refused before the first write, naming the draft', async () => {
    const draftId = await newDraft()
    await give(draftId, 'live')
    await tool('live', 'update_model_object', { id: OBJECT_ID, name: 'Never merged' }, draftId)
    const [liveBefore, versionsBefore] = [await durableName(PARENT), await versionCount()]
    leaving = { versionId: draftId, asks: 1 }
    const answer = await tool('live', 'merge_draft', { draftId })
    expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 503, body: { code: 'sync-cell-write-authority-lost', retryable: true } })
    expect(JSON.stringify(answer.body)).toContain(draftId)
    await sleep(SAVE_WINDOW_MS)
    expect({ draft: await status(draftId), live: await durableName(PARENT), versions: await versionCount() })
      .toEqual({ draft: 'active', live: liveBefore, versions: versionsBefore })
  }, 60_000)

  it('a draft already merged, or discarded, keeps its own answer whoever holds its slot', async () => {
    const mergedDraft = await newDraft()
    partitionHolder.set(mergedDraft, 'live')
    expect((await tool('live', 'merge_draft', { draftId: mergedDraft })).result.merged).toBe(true)
    partitionHolder.set(mergedDraft, 'drafts')
    expect((await tool('live', 'merge_draft', { draftId: mergedDraft })).result, 'a retry stays a success').toMatchObject({ merged: true })

    const discarded = await newDraft()
    partitionHolder.set(discarded, 'drafts')
    await db.pool.query(`UPDATE versions SET status = 'discarded' WHERE id = $1`, [discarded])
    expect((await tool('live', 'merge_draft', { draftId: discarded })).status).toBe(404)
  }, 60_000)
})
