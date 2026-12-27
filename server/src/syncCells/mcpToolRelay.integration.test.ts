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
 * AN MCP TOOL CALL THAT LANDS ON A CELL THAT DOES NOT OWN THE WORKSPACE.
 *
 * `/mcp` names its workspace inside the JSON-RPC message, so the HTTP router
 * cannot place it: the call runs on whichever cell nginx reached. Two failures
 * follow when that cell holds no lease and nothing relays the tool:
 *
 *  - a WRITE answers success, then the debounced Automerge save is refused by
 *    the storage fence: the agent was told its change exists, and it does not;
 *  - a READ answers from documents that cell cached before the owner changed
 *    them: the agent re-reads the state from before its own write.
 *
 * The fixture is the one of `aiToolModelWriteLost.integration.test.ts` (two
 * cells, one durable store, one fencing token), driven through the real
 * `/mcp` door. "Was it written" is asked of a THIRD, cold repo: either cell's
 * memory keeps a change whose save was refused.
 *
 * The relay cell's cache is warmed EXPLICITLY, by loading the documents into
 * its repo, rather than by an MCP read: a read that is relayed warms nothing,
 * and the stale arm would then pass without a stale document to serve.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { Repo } from '@automerge/automerge-repo'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { observeAutomergeBackgroundSaveErrors } from '../automergeBackgroundSave.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { holdMutatingRoutes, InFlightHandlers } from '../httpShutdown.js'
import type { SyncCellOwnership } from './ownership.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

type Cell = 'owner' | 'relay'

/** The debounced save is ~100 ms; this leaves room for the round trip to
 *  Postgres and for the refusal to come back. */
const SAVE_WINDOW_MS = 700

/** The landscape an MCP call means when it names none. */
const LANDSCAPE = 'default'
const VERSION = 'mcp-relay-version'
const MERGED_DRAFT = 'mcp-relay-merged-draft'
const OBJECT_ID = 'obj-under-test'
const INITIAL_NAME = 'Before any write'

interface McpAnswer {
  httpStatus: number
  isError: boolean
  text: string
}

interface DoorRequest {
  tool: string
  authorization: string | undefined
  cookie: string | undefined
}

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no TCP port')
  return address.port
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

describe.skipIf(!TEST_DATABASE_URL)('an MCP tool call on a NON-OWNER cell (live Postgres, two cells)', () => {
  let db: IsolatedSchemaDb
  const cells = new AsyncLocalStorage<Cell>()
  const servers: Server[] = []
  const ports: Record<Cell, number> = { owner: 0, relay: 0 }
  /** What reached each cell's own tool door, i.e. the hops a relay made. */
  const door: Record<Cell, DoorRequest[]> = { owner: [], relay: [] }
  const relayWarnings: string[] = []
  /** The shutdown's census of each cell, wired as `index.ts` wires it. */
  const inFlight: Record<Cell, InFlightHandlers> = { owner: new InFlightHandlers(), relay: new InFlightHandlers() }
  /** The relay cell is booting: its ownership coordinator does not exist yet. */
  let relayStarting = false
  /** Runs at the owner's door, before its handler. */
  let atOwnerDoor: (() => Promise<void>) | null = null
  let repos: Record<Cell, Repo>
  let rootUrl: string
  let modelUrl: string
  let orgId: string
  let tokens: typeof import('../ai/core/tokens.js')
  let uninstall: (() => void) | null = null
  let unobserve: (() => void) | null = null
  const previousAuth = process.env.AUTH

  const storageFor = (cell: Cell): PostgresStorageAdapter => new PostgresStorageAdapter({
    db: db.pool,
    ownership: { fencingToken: () => (cell === 'owner' ? '7' : null) },
  })

  const routerOwnership = (cell: Cell): SyncCellOwnership => ({
    enabled: true,
    partitionFor: () => 1,
    ownsPartition: () => cell === 'owner',
    owns: () => cell === 'owner',
    fencingToken: () => (cell === 'owner' ? '7' : null),
    resolveOwner: async () => ({ cellId: 'owner', token: '7', partition: 1, advertiseUrl: `http://127.0.0.1:${ports.owner}` }),
    onOwnershipLost: () => () => undefined,
    snapshot: () => ({ cellId: cell, partitionIndex: cell === 'owner' ? 1 : 0 } as never),
    readSnapshot: () => ({ cellId: cell, partitionIndex: cell === 'owner' ? 1 : 0 } as never),
  })

  beforeAll(async () => {
    process.env.AUTH = 'off'
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'mcp_tool_relay')
    vi.doMock('../db.js', () => ({ pool: db.pool }))
    vi.resetModules()

    const authSchema = await import('../auth/schema.js')
    const rbacSchema = await import('../rbac/schema.js')
    await authSchema.ensureAuthSchema(db.pool)
    await rbacSchema.ensureRbacSchema(db.pool)
    await db.pool.query(`
      CREATE TABLE IF NOT EXISTS landscapes (
        id                 TEXT PRIMARY KEY,
        name               TEXT NOT NULL,
        default_version_id TEXT,
        org_id             TEXT,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)
    await db.pool.query(`
      CREATE TABLE IF NOT EXISTS versions (
        id                TEXT PRIMARY KEY,
        landscape_id      TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
        label             TEXT NOT NULL,
        root_url          TEXT NOT NULL,
        parent_version_id TEXT,
        kind              TEXT NOT NULL DEFAULT 'version',
        status            TEXT NOT NULL DEFAULT 'active',
        base_manifest     JSONB,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)
    await db.pool.query('CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq')
    await db.pool.query(`
      CREATE TABLE IF NOT EXISTS automerge_storage (
        key         TEXT PRIMARY KEY,
        data        BYTEA NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq')
      )
    `)
    const ownership = await import('./ownership.js')
    await ownership.ensureSyncCellOwnershipSchema(db.pool)
    const readModelSchema = await import('../readModel/schema.js')
    await readModelSchema.ensureReadModelSchema(db.pool)
    const aiSchema = await import('../ai/core/schema.js')
    await aiSchema.ensureAiSchema(db.pool)
    orgId = await authSchema.ensureDefaultOrg(db.pool)

    tokens = await import('../ai/core/tokens.js')
    const docScope = await import('../rbac/docScope.js')
    const bootstrapScope = await import('../bootstrapScope.js')
    const { registerAiFeature, aiBearerBridge } = await import('../ai/index.js')
    const { requireAuth } = await import('../auth/middleware.js')
    const { createWorkspaceHttpRouting } = await import('./workspaceHttpRoute.js')

    repos = {
      owner: new Repo({ storage: storageFor('owner') }),
      relay: new Repo({ storage: storageFor('relay') }),
    }
    new docScope.WorkspaceDocIndex(repos.owner, db.pool)
    unobserve = observeAutomergeBackgroundSaveErrors(repos.relay, {
      warn: (message: string) => { relayWarnings.push(message) },
      error: (message: string, error: unknown) => { relayWarnings.push(`${message} ${String(error)}`) },
    })

    const model = repos.owner.create<Record<string, unknown>>({
      objects: {
        [OBJECT_ID]: {
          id: OBJECT_ID, type: 'system', name: INITIAL_NAME,
          tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live',
          properties: {}, position: { x: 0, y: 0 }, size: { width: 160, height: 100 },
        },
      },
      connections: {}, groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
    })
    await model.whenReady()
    const shard = repos.owner.create<Record<string, unknown>>({ diagrams: {} })
    await shard.whenReady()
    const root = repos.owner.create<Record<string, unknown>>({ modelUrl: model.url, shardUrls: [shard.url] })
    await root.whenReady()
    rootUrl = root.url
    modelUrl = model.url

    await db.pool.query('INSERT INTO landscapes (id, name, default_version_id, org_id) VALUES ($1, $2, $3, $4)',
      [LANDSCAPE, 'MCP relay', VERSION, orgId])
    await db.pool.query(
      'INSERT INTO versions (id, landscape_id, label, root_url) VALUES ($1, $2, $3, $4)',
      [VERSION, LANDSCAPE, 'Main', rootUrl])
    // A merged draft: readable, and leased by NO cell, since ownable workspaces
    // are the active ones. It shares the root, which is enough for a read.
    await db.pool.query(
      `INSERT INTO versions (id, landscape_id, label, root_url, parent_version_id, kind, status)
       VALUES ($1, $2, 'Merged', $3, $4, 'draft', 'merged')`,
      [MERGED_DRAFT, LANDSCAPE, rootUrl, VERSION])
    for (const handle of [root, model, shard]) {
      await db.pool.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id)
         VALUES ($1, $2, $3) ON CONFLICT (document_id) DO NOTHING`,
        [handle.documentId, LANDSCAPE, VERSION])
    }
    await db.pool.query(
      `INSERT INTO sync_workspace_ownership (
         landscape_id, version_id, cell_id, fencing_token, lease_observed_expires_at, released_at
       ) VALUES ($1, $2, 'cell-owner', '7', NOW() + INTERVAL '1 hour', NULL)`,
      [LANDSCAPE, VERSION])
    await repos.owner.flush()

    uninstall = bootstrapScope.installBootstrapOwnership({
      required: () => true,
      current: () => {
        const cell = cells.getStore()
        if (!cell) return null
        const owns = cell === 'owner'
        return { enabled: true, owns: () => owns, ownsPartition: () => owns, fencingToken: () => (owns ? '7' : null) }
      },
    })

    // THE REAL WIRING: `registerAiFeature` is what `index.ts` calls, so a
    // dependency it forgets to hand to the MCP adapter goes red here.
    const cellApp = async (cell: Cell): Promise<express.Express> => {
      const app = express()
      app.use((_request, _response, next) => cells.run(cell, next))
      app.use(inFlight[cell].middleware())
      holdMutatingRoutes(app, inFlight[cell])
      app.use(express.json())
      app.use('/api', aiBearerBridge())
      app.use('/api', requireAuth())
      app.use(createWorkspaceHttpRouting({
        db: db.pool, ownership: () => routerOwnership(cell), ownershipRequired: () => true,
      }))
      app.use('/api/ai/tools', (request, _response, next) => {
        door[cell].push({
          tool: request.path.replace(/^\//, ''),
          authorization: request.headers.authorization,
          cookie: request.headers.cookie,
        })
        if (cell === 'owner' && atOwnerDoor) void atOwnerDoor().then(() => next(), next)
        else next()
      })
      await registerAiFeature(app, {
        repo: repos[cell], rootUrl, pool: db.pool,
        ownership: () => (cell === 'relay' && relayStarting ? null : routerOwnership(cell)),
        ownershipRequired: () => true,
      })
      return app
    }

    const owner = createServer(await cellApp('owner'))
    servers.push(owner)
    ports.owner = await listen(owner)
    const relay = createServer(await cellApp('relay'))
    servers.push(relay)
    ports.relay = await listen(relay)
  }, 120_000)

  afterAll(async () => {
    while (servers.length) {
      const server = servers.pop()!
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    unobserve?.()
    uninstall?.()
    if (previousAuth === undefined) delete process.env.AUTH
    else process.env.AUTH = previousAuth
    await db?.teardown()
    vi.doUnmock('../db.js')
    vi.resetModules()
  })

  beforeEach(() => {
    process.env.AUTH = 'off'
    door.owner.length = 0
    door.relay.length = 0
    relayWarnings.length = 0
    atOwnerDoor = null
    relayStarting = false
  })
  afterEach(() => { process.env.AUTH = 'off' })

  /** One `tools/call`, as a stateless Streamable HTTP client sends it. */
  async function mcp(
    cell: Cell,
    tool: string,
    args: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<McpAnswer> {
    const response = await fetch(`http://127.0.0.1:${ports[cell]}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: tool, arguments: { landscapeId: LANDSCAPE, versionId: VERSION, ...args } },
      }),
    })
    const body = (await response.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> }
    }
    return {
      httpStatus: response.status,
      isError: body.result?.isError === true,
      text: body.result?.content?.[0]?.text ?? `(no result) ${JSON.stringify(body)}`,
    }
  }

  /** Load the workspace into a cell's own repo, as earlier traffic would have. */
  async function warm(cell: Cell): Promise<unknown> {
    await findReadyDocument(repos[cell], rootUrl)
    const model = (await findReadyDocument<Record<string, unknown>>(repos[cell], modelUrl)).doc()
    return (model?.objects as Record<string, { name?: unknown }>)[OBJECT_ID]?.name
  }

  async function durableObjectName(): Promise<unknown> {
    const cold = new Repo({ storage: storageFor('owner') })
    const model = (await findReadyDocument<Record<string, unknown>>(cold, modelUrl)).doc()
    return (model?.objects as Record<string, { name?: unknown }> | undefined)?.[OBJECT_ID]?.name
  }

  it('CONTROL — on the OWNER, an MCP write is durable and an MCP read sees it', async () => {
    expect(await durableObjectName()).toBe(INITIAL_NAME)
    expect(await warm('relay'), 'the relay caches the workspace BEFORE the owner writes').toBe(INITIAL_NAME)

    const write = await mcp('owner', 'update_model_object', { id: OBJECT_ID, name: 'Written by the owner' })
    expect(write, write.text).toMatchObject({ httpStatus: 200, isError: false })
    expect(door.owner, 'the owner executes it, it does not call its own door').toEqual([])

    await sleep(SAVE_WINDOW_MS)
    expect(await durableObjectName()).toBe('Written by the owner')
    const read = await mcp('owner', 'get_model_object', { id: OBJECT_ID })
    expect(read.text).toContain('Written by the owner')
  }, 30_000)

  it('STALE READ — an MCP read on the RELAY answers what the owner wrote, not what the relay cached', async () => {
    expect(await warm('relay'), 'the premise: the relay really holds the old document').toBe(INITIAL_NAME)

    const read = await mcp('relay', 'get_model_object', { id: OBJECT_ID })

    expect(read.isError, read.text).toBe(false)
    expect(read.text).toContain('Written by the owner')
    expect(read.text).not.toContain(INITIAL_NAME)
  }, 30_000)

  it('LOST WRITE — an MCP write on the RELAY that answers success is durable', async () => {
    const write = await mcp('relay', 'update_model_object', { id: OBJECT_ID, name: 'Written through the relay' })
    expect(write, write.text).toMatchObject({ httpStatus: 200, isError: false })

    await sleep(SAVE_WINDOW_MS)
    const fenced = relayWarnings.filter((line) => line.includes('automerge.background_save_fenced'))
    expect({ durable: await durableObjectName(), fenced: fenced.length })
      .toEqual({ durable: 'Written through the relay', fenced: 0 })
    expect(door.owner.map((hop) => hop.tool), 'one hop, to the owner').toEqual(['update_model_object'])

    const reread = await mcp('relay', 'get_model_object', { id: OBJECT_ID })
    expect(reread.text, 'the agent re-reads its own write').toContain('Written through the relay')
  }, 30_000)

  it('a tool that MINTS a document works through the relay too', async () => {
    const created = await mcp('relay', 'create_diagram', { name: 'Minted through MCP', type: 'context' })
    expect(created.isError, created.text).toBe(false)
    expect(door.owner.map((hop) => hop.tool)).toEqual(['create_diagram'])
  }, 30_000)

  it('an agent that names no workspace, or half of one, is relayed as well', async () => {
    for (const named of [{ landscapeId: undefined, versionId: undefined }, { landscapeId: undefined }, { versionId: undefined }, { versionId: 'current' }]) {
      door.owner.length = 0
      const read = await mcp('relay', 'get_model_object', { id: OBJECT_ID, ...named })
      expect(read.isError, read.text).toBe(false)
      expect(door.owner.map((hop) => hop.tool), JSON.stringify(named)).toEqual(['get_model_object'])
    }
  }, 30_000)

  it('drafts and versions are created, merged and deleted at the owner', async () => {
    const draft = await mcp('relay', 'create_draft', { label: 'Through MCP' })
    expect(draft.isError, draft.text).toBe(false)
    const { draft: { id: draftId } } = JSON.parse(draft.text) as { draft: { id: string } }
    const merged = await mcp('relay', 'merge_draft', { draftId })
    expect(merged.isError, merged.text).toBe(false)
    const version = await mcp('relay', 'create_version', { label: 'Through MCP' })
    expect(version.isError, version.text).toBe(false)
    // Refused by the owner, which is the point: it was asked.
    await mcp('relay', 'delete_model_object', { id: 'no-such-object' })
    expect(door.owner.map((hop) => hop.tool)).toEqual(['create_draft', 'merge_draft', 'create_version', 'delete_model_object'])
  }, 60_000)

  it('a cell that is still booting refuses, reads included: nothing runs on a cell that cannot say who owns', async () => {
    relayStarting = true
    for (const [tool, args] of [['get_model_object', { id: OBJECT_ID }], ['update_model_object', { id: OBJECT_ID, name: 'too early' }]] as const) {
      expect(await mcp('relay', tool, args), tool)
        .toMatchObject({ isError: true, text: 'sync-cell ownership warming up — try again in a few seconds' })
    }
    expect(door.owner).toEqual([])
  }, 30_000)

  it('a merged draft, which no cell leases, stays readable through either cell; a write to it is refused', async () => {
    for (const cell of ['owner', 'relay'] as const) {
      const read = await mcp(cell, 'get_model_object', { id: OBJECT_ID, versionId: MERGED_DRAFT })
      expect(read.isError, `${cell}: ${read.text}`).toBe(false)
      expect(read.text).toContain(OBJECT_ID)
      const write = await mcp(cell, 'update_model_object', { id: OBJECT_ID, name: 'nowhere', versionId: MERGED_DRAFT })
      expect(write, cell).toMatchObject({ isError: true, text: 'workspace not found' })
    }
    expect(door.owner, 'nothing hopped').toEqual([])
  }, 30_000)

  it('a request that already crossed a cell is not sent on: the write fails, it is not lost', async () => {
    const write = await mcp('relay', 'update_model_object', { id: OBJECT_ID, name: 'looped' }, { 'x-maplespire-sync-http-routed': 'other' })
    expect(write).toMatchObject({ isError: true, text: 'workspace owner unavailable — try again in a few seconds' })
    expect(door.owner).toEqual([])
  }, 30_000)

  it('AUTH on — the bearer crosses and the owner applies the SAME user’s rights; a cookie never crosses', async () => {
    process.env.AUTH = 'on'
    await db.pool.query(
      `INSERT INTO users (id, issuer, subject, email, name, status, is_platform_admin) VALUES
         ('mcp-admin', 'test', 'mcp-admin', 'mcp-admin@example.com', 'Admin', 'active', TRUE),
         ('mcp-stranger', 'test', 'mcp-stranger', 'mcp-stranger@example.com', 'Stranger', 'active', FALSE)`)
    const admin = (await tokens.createAiToken(db.pool, { userId: 'mcp-admin', orgId, name: 'admin' })).token
    const stranger = (await tokens.createAiToken(db.pool, { userId: 'mcp-stranger', orgId, name: 'stranger' })).token

    const write = await mcp('relay', 'update_model_object', { id: OBJECT_ID, name: 'Written with a token' },
      { authorization: `Bearer ${admin}`, cookie: 'session=someone-else' })
    expect(write.isError, write.text).toBe(false)
    expect(door.owner).toEqual([{ tool: 'update_model_object', authorization: `Bearer ${admin}`, cookie: undefined }])
    await sleep(SAVE_WINDOW_MS)
    expect(await durableObjectName()).toBe('Written with a token')

    door.owner.length = 0
    const refused = await mcp('relay', 'update_model_object', { id: OBJECT_ID, name: 'stolen' }, { authorization: `Bearer ${stranger}` })
    expect(refused.isError).toBe(true)
    expect(door.owner, 'refused before any hop').toEqual([])
    const anonymous = await mcp('relay', 'update_model_object', { id: OBJECT_ID, name: 'anonymous' })
    expect(anonymous.httpStatus).toBe(401)
  }, 30_000)

  /** Every tool resolves its workspace from `versions`, and the door verifies
   *  a token in `ai_api_tokens`: a lock stops either. Returns the release. */
  async function blockTools(table: 'versions' | 'ai_api_tokens' | 'teams' = 'versions'): Promise<() => Promise<void>> {
    const client = await db.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`)
    } catch (error) {
      client.release(true)
      throw error
    }
    let held = true
    return async () => {
      if (!held) return
      held = false
      try { await client.query('ROLLBACK') } finally { client.release() }
    }
  }

  async function until(what: string, condition: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 10_000
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
      await sleep(10)
    }
  }

  /** A tool is stopped on the lock. Asked on a connection outside the tools'. */
  const toolIsBlocked = async (table = 'versions'): Promise<boolean> => {
    const { rows } = await db.pool.query(
      'SELECT 1 FROM pg_locks WHERE NOT granted AND relation = to_regclass($1)', [table])
    return rows.length > 0
  }

  const leftEarly = {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: {
      name: 'update_model_object',
      arguments: { landscapeId: LANDSCAPE, versionId: VERSION, id: OBJECT_ID, name: 'Left early' },
    },
  }

  function callThenLeave(cell: Cell, message: unknown = leftEarly): { leave: () => void; settled: Promise<unknown> } {
    const client = new AbortController()
    const settled = fetch(`http://127.0.0.1:${ports[cell]}/mcp`, {
      method: 'POST',
      signal: client.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(message),
    }).catch((error: unknown) => error)
    return { leave: () => client.abort(), settled }
  }

  it('a client that leaves mid-tool: the shutdown still counts the tool, then nothing is left held', async () => {
    const release = await blockTools()
    try {
      const call = callThenLeave('owner')
      await until('the tool to be running', () => toolIsBlocked())
      call.leave()
      await call.settled
      await sleep(200)
      expect(inFlight.owner.describe().join()).toContain('POST /mcp')
    } finally {
      await release()
    }
    expect(await inFlight.owner.idle(10_000)).toBe(true)
  })

  it('a client that leaves mid-batch: the count waits for every tool, not for the first to end', async () => {
    const releaseVersions = await blockTools('versions')
    let releaseTeams: (() => Promise<void>) | null = null
    try {
      releaseTeams = await blockTools('teams')
      const listTeams = {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'list_teams', arguments: { landscapeId: LANDSCAPE, versionId: VERSION } },
      }
      const call = callThenLeave('owner', [leftEarly, listTeams])
      await until('the batch to be running', () => toolIsBlocked())
      call.leave()
      await call.settled
      await releaseVersions()
      await until('one tool to be left, stopped on teams', async () => await toolIsBlocked('teams') && !(await toolIsBlocked()))
      await sleep(SAVE_WINDOW_MS)
      expect(inFlight.owner.describe().join()).toContain('POST /mcp')
    } finally {
      await releaseVersions()
      await releaseTeams?.()
    }
    expect(await inFlight.owner.idle(10_000)).toBe(true)
  }, 30_000)

  it.each(['GET', 'POST'])('a client that leaves while its token is verified leaves nothing held, and runs nothing (%s)', async (method) => {
    const { token } = await tokens.createAiToken(db.pool, { userId: 'mcp-admin', orgId, name: `leaves-${method}` })
    const release = await blockTools('ai_api_tokens')
    const client = new AbortController()
    try {
      const settled = fetch(`http://127.0.0.1:${ports.relay}/mcp`, {
        method,
        signal: client.signal,
        headers: {
          'content-type': 'application/json',
          accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        ...(method === 'POST' ? {
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'get_model_object', arguments: { landscapeId: LANDSCAPE, versionId: VERSION, id: OBJECT_ID } },
          }),
        } : {}),
      }).catch((error: unknown) => error)
      await until('the token to be under verification', () => toolIsBlocked('ai_api_tokens'))
      client.abort()
      await settled
      await sleep(200)
    } finally {
      await release()
    }
    expect(await inFlight.relay.idle(5_000)).toBe(true)
    expect(door.owner, 'a tool for nobody').toEqual([])
  }, 30_000)

  it('a client that leaves mid-hop: the relay lets go, and the owner counts the tool until it ends', async () => {
    await warm('owner')
    const { aiToolRelaySnapshot } = await import('./aiToolCallRelay.js')
    const abortedBefore = aiToolRelaySnapshot().aborted
    let release: (() => Promise<void>) | null = null
    atOwnerDoor = async () => { release = await blockTools() }
    try {
      const call = callThenLeave('relay')
      await until('the owner to be running the tool', async () => release !== null && await toolIsBlocked())
      call.leave()
      await call.settled
      expect(await inFlight.relay.idle(5_000)).toBe(true)
      expect(aiToolRelaySnapshot().aborted - abortedBefore, 'the hop was cut, not left to its 45 s').toBe(1)
      await sleep(200)
      expect(inFlight.owner.describe().join()).toContain('POST /api/ai/tools/update_model_object')
    } finally {
      await (release as (() => Promise<void>) | null)?.()
    }
    expect(await inFlight.owner.idle(10_000)).toBe(true)
  })
})
