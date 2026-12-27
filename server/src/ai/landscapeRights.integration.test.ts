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
 * WHO MAY CHANGE A WHOLE LANDSCAPE THROUGH AN AI TOOL, and which workspace an
 * MCP call means when the tool owns a `versionId` of its own.
 *
 * `create_draft`, `create_version` and `set_default_version` restructure the
 * landscape; their REST routes ask for write on the LANDSCAPE. A write grant on
 * one version or one draft must not be enough through a tool either, on any
 * door: the direct door, `/mcp`, the agent loops, the stdio proxy, and the
 * owner cell behind a relay.
 *
 * Every refusal is followed by a comparison of the rows the tool would have
 * changed: a 403 that arrives after the write is not a refusal.
 *
 * The REST side is asked through the two gates the routes stack
 * (`requireLandscapeInOrg`, `requireLandscapeWrite`), composed here by hand so
 * the oracle does not share the code under test. `index.ts`'s four handlers
 * call `refuseLandscapeMutation`, the function the tools reach through
 * `landscapeWriteRefusal`; `index.ts` exports nothing, so that its handlers
 * really call it is NOT covered here.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { fileURLToPath } from 'node:url'
import express, { type Request, type Response } from 'express'
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test'
import type { LanguageModel, UIMessage, UIMessageChunk } from 'ai'
import { Repo } from '@automerge/automerge-repo'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client as PgClient } from 'pg'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import type { SyncCellOwnership } from '../syncCells/ownership.js'
import type { AiToolCtx } from './core/toolContext.js'
import type { ResolvedAiConfig } from './core/config.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

type Cell = 'owner' | 'relay'

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
}
const MODEL_CONFIG: ResolvedAiConfig = { provider: 'openai-compatible', model: 'mock', baseUrl: null, apiKey: null }

const rid = (prefix: string): string => `${prefix}_${randomBytes(6).toString('hex')}`

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no TCP port')
  return address.port
}

/** Who a caller is. The comment is the WHOLE of their rights. */
type Who =
  | 'orgAdmin' // admin of the landscape's org
  | 'landscapeWriter' // write on the landscape
  | 'platformAdmin' // platform admin, bound to another org
  | 'versionWriter' // write on the second version, nothing else
  | 'defaultWriter' // write on the default version, nothing else
  | 'draftWriter' // write on one draft, nothing else
  | 'readerPlusVersion' // read on the landscape, write on the second version
  | 'reader' // read on the landscape
  | 'otherOrgAdmin' // admin of another org
  | 'boundElsewhere' // write on the landscape, but the session is bound to another org

const ALLOWED: readonly Who[] = ['orgAdmin', 'landscapeWriter', 'platformAdmin']
const REFUSED: readonly Who[] = [
  'versionWriter', 'defaultWriter', 'draftWriter', 'readerPlusVersion', 'reader', 'otherOrgAdmin', 'boundElsewhere',
]

interface Caller { userId: string; orgId: string; isPlatformAdmin: boolean; token: string }

interface World {
  orgId: string
  landscapeId: string
  defaultVersionId: string
  /** A second version: the target `set_default_version` is asked for. */
  versionId: string
  draftId: string
  callers: Record<Who, Caller>
}

const LANDSCAPE_TOOLS = ['create_draft', 'create_version', 'set_default_version'] as const
type LandscapeTool = (typeof LANDSCAPE_TOOLS)[number]

describe.skipIf(!TEST_DATABASE_URL)('AI tools that change a whole landscape (live Postgres, two cells)', () => {
  let db: IsolatedSchemaDb
  let repo: Repo
  const cells = new AsyncLocalStorage<Cell>()
  const servers: Server[] = []
  const ports: Record<Cell, number> = { owner: 0, relay: 0 }
  /** What reached each cell's own tool door, relayed hops included. */
  const door: Record<Cell, Array<{ tool: string; body: Record<string, unknown> }>> = { owner: [], relay: [] }
  let uninstall: (() => void) | null = null
  const previousAuth = process.env.AUTH

  let landscapes: typeof import('../landscapes.js')
  let bootstrapScope: typeof import('../bootstrapScope.js')
  let placement: typeof import('../rbac/serverCreationPlacement.js')
  let gate: typeof import('../rbac/workspaceGate.js')
  let rbacSchema: typeof import('../rbac/schema.js')
  let tokens: typeof import('./core/tokens.js')
  let toolContext: typeof import('./core/toolContext.js')
  let toolRegistry: typeof import('./core/toolRegistry.js')
  let agent: typeof import('./core/agent.js')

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
    process.env.AUTH = 'on'
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'ai_landscape_rights')
    vi.doMock('../db.js', () => ({ pool: db.pool, syncCellPool: db.pool }))
    vi.resetModules()

    const authSchema = await import('../auth/schema.js')
    rbacSchema = await import('../rbac/schema.js')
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
    await (await import('../syncCells/ownership.js')).ensureSyncCellOwnershipSchema(db.pool)
    await (await import('../readModel/schema.js')).ensureReadModelSchema(db.pool)
    // The incomplete documents are asked of storage.
    await db.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    const aiSchema = await import('./core/schema.js')
    await aiSchema.ensureAiSchema(db.pool)
    await aiSchema.ensureAiOperationsSchema(db.pool)

    landscapes = await import('../landscapes.js')
    bootstrapScope = await import('../bootstrapScope.js')
    placement = await import('../rbac/serverCreationPlacement.js')
    gate = await import('../rbac/workspaceGate.js')
    tokens = await import('./core/tokens.js')
    toolContext = await import('./core/toolContext.js')
    toolRegistry = await import('./core/toolRegistry.js')
    agent = await import('./core/agent.js')
    const docScope = await import('../rbac/docScope.js')
    const { registerAiFeature, aiBearerBridge } = await import('./index.js')
    const { requireAuth } = await import('../auth/middleware.js')
    const { createWorkspaceHttpRouting } = await import('../syncCells/workspaceHttpRoute.js')

    repo = new Repo({})
    new docScope.WorkspaceDocIndex(repo, db.pool)
    uninstall = bootstrapScope.installBootstrapOwnership({
      required: () => true,
      current: () => {
        const cell = cells.getStore()
        if (!cell) return null
        const owns = cell === 'owner'
        return { enabled: true, owns: () => owns, ownsPartition: () => owns, fencingToken: () => (owns ? '7' : null) }
      },
    })

    // `index.ts`'s order: body, bearer bridge, auth gate, router, handlers.
    const cellApp = async (cell: Cell): Promise<express.Express> => {
      const app = express()
      app.use((_request, _response, next) => cells.run(cell, next))
      app.use(express.json())
      app.use('/api', aiBearerBridge())
      app.use('/api', requireAuth())
      app.use(createWorkspaceHttpRouting({
        db: db.pool, ownership: () => routerOwnership(cell), ownershipRequired: () => true,
      }))
      app.use('/api/ai/tools', (request, _response, next) => {
        if (request.method === 'POST') door[cell].push({ tool: request.path.slice(1), body: request.body as Record<string, unknown> })
        next()
      })
      await registerAiFeature(app, {
        repo, rootUrl: 'automerge:unused-fallback-root', pool: db.pool,
        ownership: () => routerOwnership(cell), ownershipRequired: () => true,
      })
      return app
    }
    for (const cell of ['owner', 'relay'] as const) {
      const server = createServer(await cellApp(cell))
      servers.push(server)
      ports[cell] = await listen(server)
    }
  }, 120_000)

  afterAll(async () => {
    while (servers.length) {
      const server = servers.pop()!
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    uninstall?.()
    placement?.resetServerCreationPlacementForTest()
    if (previousAuth === undefined) delete process.env.AUTH
    else process.env.AUTH = previousAuth
    await db?.teardown()
    vi.doUnmock('../db.js')
    vi.resetModules()
  })

  beforeEach(() => {
    process.env.AUTH = 'on'
    door.owner.length = 0
    door.relay.length = 0
  })
  afterEach(() => { vi.restoreAllMocks() })

  // ── Fixtures ───────────────────────────────────────────────────────────

  async function makeOrg(): Promise<string> {
    const id = rid('org')
    await db.pool.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)', [id])
    return id
  }

  async function makeUser(opts: { admin?: string; platformAdmin?: boolean; memberOf?: string[] } = {}): Promise<string> {
    const id = rid('user')
    await db.pool.query(
      `INSERT INTO users (id, issuer, subject, email, name, status, is_platform_admin) VALUES ($1, 'test', $1, $2, $1, 'active', $3)`,
      [id, `${id}@example.com`, opts.platformAdmin === true])
    if (opts.admin) await db.pool.query(`INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [opts.admin, id])
    for (const org of opts.memberOf ?? []) {
      await db.pool.query(`INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, 'member')`, [org, id])
    }
    return id
  }

  async function grant(orgId: string, userId: string, scopeId: string, canWrite: boolean): Promise<void> {
    const teamId = rid('team')
    await db.pool.query(`INSERT INTO teams (id, org_id, name) VALUES ($1, $2, 'T')`, [teamId, orgId])
    await db.pool.query('INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)', [teamId, userId])
    await db.pool.query(
      `INSERT INTO team_scope_permissions (team_id, scope_id, resource_type, can_read, can_write) VALUES ($1, $2, '*', true, $3)`,
      [teamId, scopeId, canWrite])
  }

  /** `aiToolLoopRelay.integration.test.ts`'s `holdDefault`, for any version. */
  async function holdOnOwner(landscapeId: string, versionId: string): Promise<void> {
    await db.pool.query(
      `INSERT INTO sync_workspace_ownership (landscape_id, version_id, cell_id, fencing_token, lease_observed_expires_at)
       VALUES ($1, $2, 'owner', 7, now() + interval '1 minute') ON CONFLICT DO NOTHING`,
      [landscapeId, versionId],
    )
  }

  async function makeWorld(): Promise<World> {
    const [orgId, otherOrgId] = [await makeOrg(), await makeOrg()]
    const { landscapeId, defaultVersionId, versionId, draftId } = await cells.run('owner', async () => {
      const landscape = await landscapes.createLandscape(repo, 'Rights', orgId)
      const version = await landscapes.createVersion(repo, landscape.id, 'Second')
      const draft = await landscapes.createDraft(repo, landscape.id, 'Draft')
      return { landscapeId: landscape.id, defaultVersionId: landscape.defaultVersionId!, versionId: version!.id, draftId: draft!.id }
    })
    // The durable half of the owner's lease on the default: a change of
    // default holds that row.
    await holdOnOwner(landscapeId, defaultVersionId)
    const landscapeScope = await rbacSchema.upsertLandscapeScope(db.pool, orgId, landscapeId)
    const scopeOf = (id: string) => rbacSchema.upsertVersionScope(db.pool, orgId, landscapeId, id)

    const member = () => makeUser({ memberOf: [orgId] })
    const users: Record<Who, string> = {
      orgAdmin: await makeUser({ admin: orgId }),
      landscapeWriter: await member(),
      platformAdmin: await makeUser({ platformAdmin: true, memberOf: [otherOrgId] }),
      versionWriter: await member(),
      defaultWriter: await member(),
      draftWriter: await member(),
      readerPlusVersion: await member(),
      reader: await member(),
      otherOrgAdmin: await makeUser({ admin: otherOrgId }),
      boundElsewhere: await makeUser({ memberOf: [orgId, otherOrgId] }),
    }
    await grant(orgId, users.landscapeWriter, landscapeScope, true)
    await grant(orgId, users.boundElsewhere, landscapeScope, true)
    await grant(orgId, users.reader, landscapeScope, false)
    await grant(orgId, users.readerPlusVersion, landscapeScope, false)
    await grant(orgId, users.readerPlusVersion, await scopeOf(versionId), true)
    await grant(orgId, users.versionWriter, await scopeOf(versionId), true)
    await grant(orgId, users.defaultWriter, await scopeOf(defaultVersionId), true)
    await grant(orgId, users.draftWriter, await scopeOf(draftId), true)

    const elsewhere: readonly Who[] = ['platformAdmin', 'otherOrgAdmin', 'boundElsewhere']
    const callers = {} as Record<Who, Caller>
    for (const who of Object.keys(users) as Who[]) {
      const bound = elsewhere.includes(who) ? otherOrgId : orgId
      const { token } = await tokens.createAiToken(db.pool, { userId: users[who], orgId: bound, name: who })
      callers[who] = { userId: users[who], orgId: bound, isPlatformAdmin: who === 'platformAdmin', token }
    }
    return { orgId, landscapeId, defaultVersionId, versionId, draftId, callers }
  }

  /** The workspace each caller really works in: one their grants open. */
  function homeOf(world: World, who: Who): string {
    if (who === 'versionWriter' || who === 'readerPlusVersion') return world.versionId
    if (who === 'draftWriter') return world.draftId
    return world.defaultVersionId
  }

  const inputOf = (world: World, tool: LandscapeTool): Record<string, unknown> =>
    tool === 'set_default_version' ? { versionId: world.versionId } : { label: `by ${tool}` }

  /** Everything these tools can change: the default pointer, the versions and
   *  drafts with their status, the documents claimed, the scopes opened. */
  async function state(landscapeId: string): Promise<unknown> {
    const [landscape, versions, claims] = await Promise.all([
      db.pool.query('SELECT default_version_id, name FROM landscapes WHERE id = $1', [landscapeId]),
      db.pool.query('SELECT id, label, kind, status, parent_version_id, root_url FROM versions WHERE landscape_id = $1 ORDER BY id', [landscapeId]),
      db.pool.query('SELECT count(*)::int AS n FROM automerge_document_workspace WHERE landscape_id = $1', [landscapeId]),
    ])
    return {
      landscape: landscape.rows, versions: versions.rows, claims: claims.rows,
      scopesOpened: bootstrapScope.bootstrapScopeSnapshot().opened,
    }
  }

  async function expectApplied(world: World, tool: LandscapeTool, before: unknown): Promise<void> {
    const { rows: [{ default_version_id: current }] } = await db.pool.query<{ default_version_id: string }>(
      'SELECT default_version_id FROM landscapes WHERE id = $1', [world.landscapeId])
    if (tool === 'set_default_version') {
      expect(current).toBe(world.versionId)
      await db.pool.query('UPDATE landscapes SET default_version_id = $2 WHERE id = $1', [world.landscapeId, world.defaultVersionId])
      return
    }
    expect(current).toBe(world.defaultVersionId)
    const count = (snapshot: unknown) => (snapshot as { versions: unknown[] }).versions.length
    expect(count(await state(world.landscapeId)) - count(before)).toBe(1)
  }

  // ── Doors ──────────────────────────────────────────────────────────────

  const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` })

  async function direct(cell: Cell, token: string | null, tool: string, body: Record<string, unknown>): Promise<{ status: number; body: { error?: string; result?: unknown } }> {
    const response = await fetch(`http://127.0.0.1:${ports[cell]}/api/ai/tools/${tool}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? bearer(token) : {}) },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: (await response.json()) as { error?: string; result?: unknown } }
  }

  async function rpc(cell: Cell, token: string | null, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await fetch(`http://127.0.0.1:${ports[cell]}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(token ? bearer(token) : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const body = (await response.json()) as { result?: Record<string, unknown> }
    expect(body.result, JSON.stringify(body)).toBeTruthy()
    return body.result!
  }

  /** One `tools/call`. The arguments are EXACTLY what the client sends. */
  async function mcp(cell: Cell, token: string | null, tool: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
    const result = await rpc(cell, token, 'tools/call', { name: tool, arguments: args })
    return { isError: result.isError === true, text: (result.content as Array<{ text: string }>)[0]!.text }
  }

  const mcpArgs = (world: World, who: Who, tool: LandscapeTool): Record<string, unknown> =>
    tool === 'set_default_version'
      ? { landscapeId: world.landscapeId, versionId: world.versionId }
      : { landscapeId: world.landscapeId, versionId: homeOf(world, who), ...inputOf(world, tool) }

  /** The REST routes' answer, from the gates they stack. */
  async function restAllows(world: World, caller: Caller): Promise<boolean> {
    const request = { auth: { userId: caller.userId, orgId: caller.orgId, isPlatformAdmin: caller.isPlatformAdmin, epoch: 1 } } as unknown as Request
    const sink = { status: () => sink, json: () => sink } as unknown as Response
    return await gate.requireLandscapeInOrg(db.pool, request, sink, world.landscapeId)
      && await gate.requireLandscapeWrite(db.pool, request, sink, world.landscapeId)
  }

  async function ctxFor(cell: Cell, world: World, who: Who, versionId = homeOf(world, who)): Promise<AiToolCtx> {
    const caller = world.callers[who]
    return cells.run(cell, () => toolContext.resolveAiToolCtx({
      repo, fallbackRootUrl: 'automerge:unused-fallback-root',
      identity: { userId: caller.userId, orgId: caller.orgId, isPlatformAdmin: caller.isPlatformAdmin, via: 'session', scopes: ['mcp'] },
      landscapeId: world.landscapeId, versionId,
    }))
  }

  /** One turn of an agent loop with a scripted model: what it was offered and
   *  told, and what the one tool call it makes (if any) answered. */
  async function turn(
    loop: 'run' | 'chat',
    ctx: AiToolCtx,
    call?: { name: string; input: unknown; meanwhile?: () => Promise<unknown> },
  ): Promise<{ offered: string[]; system: string; outputs: unknown[] }> {
    const first: { offered: string[]; system: string }[] = []
    /** The provider's side of a step; null once there is no call left to make. */
    const step = async (options: { tools?: Array<{ name: string }>; prompt: Array<{ role: string; content: unknown }> }) => {
      first.push({
        offered: (options.tools ?? []).map((tool) => tool.name),
        system: String(options.prompt.find((message) => message.role === 'system')?.content),
      })
      if (!call || first.length > 1) return null
      await call.meanwhile?.()
      return { type: 'tool-call' as const, toolCallId: 'c1', toolName: call.name, input: JSON.stringify(call.input) }
    }
    const model = new MockLanguageModelV3({
      doGenerate: async (options: never) => {
        const made = await step(options)
        return {
          content: [made ?? { type: 'text', text: 'done' }],
          finishReason: made ? 'tool-calls' : 'stop', usage: USAGE, warnings: [],
        }
      },
      doStream: async (options: never) => {
        const made = await step(options)
        const body = made
          ? [made]
          : [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'ok' }, { type: 'text-end', id: 't' }]
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] }, ...body,
              { type: 'finish', finishReason: made ? 'tool-calls' : 'stop', usage: USAGE },
            ],
          }),
        }
      },
    } as never) as unknown as LanguageModel
    const common = { ctx, cfg: MODEL_CONFIG, model, maxSteps: 2, maxRounds: 1 }
    const outputs: unknown[] = []
    await cells.run('owner', async () => {
      if (loop === 'run') {
        const result = await agent.runAgentSequence({ ...common, prompt: 'go' })
        outputs.push(...result.steps.flatMap((s) => s.toolResults.map((r) => r.output)))
        return
      }
      const reader = (agent.runAgentStream({
        ...common, uiMessages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'go' }] }] as UIMessage[],
      }) as ReadableStream<UIMessageChunk>).getReader()
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        if (next.value.type === 'tool-output-available') outputs.push(next.value.output)
      }
    })
    expect(first.length, 'the model was asked').toBeGreaterThan(0)
    return { ...first[0]!, outputs }
  }

  // ── The rights ─────────────────────────────────────────────────────────

  describe('the rights', () => {
    let world: World
    beforeAll(async () => { world = await makeWorld() }, 60_000)

    it('THE PREMISE: the version-scoped callers really can write in the workspace they call from', async () => {
      for (const who of ['versionWriter', 'defaultWriter', 'draftWriter', 'readerPlusVersion', 'boundElsewhere'] as const) {
        expect((await ctxFor('owner', world, who)).canWrite, who).toBe(true)
      }
      expect((await ctxFor('owner', world, 'reader')).canWrite).toBe(false)
    })

    describe.each(LANDSCAPE_TOOLS)('%s', (tool) => {
      it.each(ALLOWED)('CONTROL — direct door: %s succeeds', async (who) => {
        const before = await state(world.landscapeId)
        const answer = await direct('owner', world.callers[who].token, tool, {
          landscapeId: world.landscapeId, versionId: homeOf(world, who), input: inputOf(world, tool),
        })
        expect(answer.status, JSON.stringify(answer.body)).toBe(200)
        await expectApplied(world, tool, before)
      }, 30_000)

      it.each(REFUSED)('direct door: %s is refused and nothing is written', async (who) => {
        const before = await state(world.landscapeId)
        const answer = await direct('owner', world.callers[who].token, tool, {
          landscapeId: world.landscapeId, versionId: homeOf(world, who), input: inputOf(world, tool),
        })
        expect({ status: answer.status, state: await state(world.landscapeId) }, JSON.stringify(answer.body))
          .toEqual({ status: 403, state: before })
      }, 30_000)

      // QA lens, 2026-12-18 (survivor R3): the right is asked BEFORE the input
      // is read, so a refused caller learns nothing from the schema's text.
      // `defaultWriter`: the router places the call in its own workspace, so
      // the tool's gate, not the router, is what answers.
      it('direct door: a refused caller with malformed input gets 403, not the schema error', async () => {
        const answer = await direct('owner', world.callers.defaultWriter.token, tool, {
          landscapeId: world.landscapeId, versionId: homeOf(world, 'defaultWriter'), input: {},
        })
        expect(answer.status, JSON.stringify(answer.body)).toBe(403)
        expect(answer.body.error).not.toMatch(/invalid input/)
      }, 30_000)

      it.each(ALLOWED)('CONTROL — /mcp: %s succeeds', async (who) => {
        const before = await state(world.landscapeId)
        const answer = await mcp('owner', world.callers[who].token, tool, mcpArgs(world, who, tool))
        expect(answer.isError, answer.text).toBe(false)
        await expectApplied(world, tool, before)
      }, 30_000)

      it.each(REFUSED)('/mcp: %s is refused for its rights, and nothing is written', async (who) => {
        const before = await state(world.landscapeId)
        const answer = await mcp('owner', world.callers[who].token, tool, mcpArgs(world, who, tool))
        expect({ isError: answer.isError, state: await state(world.landscapeId) }, answer.text)
          .toEqual({ isError: true, state: before })
        expect(answer.text).toMatch(/write access|read-only access|do not have access|does not own/)
      }, 30_000)

      it('through the RELAY: a version-only writer is refused without a hop; a landscape writer’s call runs on the owner', async () => {
        const before = await state(world.landscapeId)
        const refused = await mcp('relay', world.callers.readerPlusVersion.token, tool, mcpArgs(world, 'readerPlusVersion', tool))
        expect(refused.isError, refused.text).toBe(true)
        expect(door.owner).toEqual([])
        // The router places the direct door before any tool code runs, so this
        // one is refused BY THE OWNER, after the hop.
        const routed = await direct('relay', world.callers.readerPlusVersion.token, tool, {
          landscapeId: world.landscapeId, versionId: world.versionId, input: inputOf(world, tool),
        })
        expect(routed.status, JSON.stringify(routed.body)).toBe(403)
        expect(door.owner.map((hop) => hop.tool)).toEqual([tool])
        expect(door.relay).toEqual([])
        expect(await state(world.landscapeId)).toEqual(before)

        door.owner.length = 0
        const allowed = await mcp('relay', world.callers.landscapeWriter.token, tool, mcpArgs(world, 'landscapeWriter', tool))
        expect(allowed.isError, allowed.text).toBe(false)
        expect(door.owner.map((hop) => hop.tool)).toEqual([tool])
        await expectApplied(world, tool, before)
      }, 30_000)

      it.each(['run', 'chat'] as const)('the %s loop: a right lost after the tool was offered is refused, and nothing is written', async (loop) => {
        // Its own world: taking a right away revokes the tokens of the others' tests.
        const own = await makeWorld()
        const before = await state(own.landscapeId)
        const seen = await turn(loop, await ctxFor('owner', own, 'landscapeWriter'), {
          name: tool,
          input: inputOf(own, tool),
          meanwhile: () => db.pool.query(
            `UPDATE team_scope_permissions SET can_write = FALSE
             WHERE team_id IN (SELECT team_id FROM team_members WHERE user_id = $1)`,
            [own.callers.landscapeWriter.userId]),
        })
        expect(seen.offered, 'the premise: the model was offered the tool').toContain(tool)
        expect(seen.outputs).toEqual([{ error: expect.stringContaining('write access to the landscape') }])
        expect(await state(own.landscapeId)).toEqual(before)
      }, 30_000)
    })

    it.each(['run', 'chat'] as const)('the %s loop offers and recommends the landscape tools only to who may use them', async (loop) => {
      for (const who of ['landscapeWriter', 'versionWriter', 'boundElsewhere'] as const) {
        const { offered, system } = await turn(loop, await ctxFor('owner', world, who))
        const allowed = who === 'landscapeWriter'
        expect(LANDSCAPE_TOOLS.filter((name) => offered.includes(name)), who).toEqual(allowed ? [...LANDSCAPE_TOOLS] : [])
        expect(offered, 'the other write tools stay').toEqual(expect.arrayContaining(['create_model_object', 'merge_draft']))
        expect(LANDSCAPE_TOOLS.filter((name) => system.includes(name)), who).toEqual(allowed ? ['create_draft', 'set_default_version'] : [])
        expect(system.includes('needs write access to the whole landscape'), who).toBe(!allowed)
      }
    }, 30_000)

    it('AUTH=dual: everything is offered, and offering logs no refusal; the attempt does', async () => {
      process.env.AUTH = 'dual'
      const ctx = await ctxFor('owner', world, 'versionWriter')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const gateLines = () => warn.mock.calls.filter(([line]) => String(line).startsWith('[workspace-gate] dual'))
      const { offered } = await turn('run', ctx)
      expect(offered).toEqual(expect.arrayContaining([...LANDSCAPE_TOOLS]))
      expect(gateLines()).toEqual([])
      await turn('run', ctx, { name: 'create_draft', input: { label: 'dual' } })
      expect(gateLines().length).toBeGreaterThan(0)
    }, 30_000)

    it('a caller bound to another organization reads that, not that they lack a write they have', async () => {
      const refusal = async (who: Who, tool: string, input: Record<string, unknown>) => (await direct('owner', world.callers[who].token, tool, {
        landscapeId: world.landscapeId, versionId: homeOf(world, who), input,
      })).body.error
      for (const [tool, input] of [...LANDSCAPE_TOOLS.map((name) => [name, inputOf(world, name)] as const), ['merge_draft', { draftId: world.draftId }] as const]) {
        expect(await refusal('boundElsewhere', tool, input), tool)
          .toBe(`the organization of this session or token does not own the landscape ${world.landscapeId}`)
        // Who cannot read the workspace learns nothing about its landscape.
        expect(await refusal('otherOrgAdmin', tool, input), tool).not.toContain(world.landscapeId)
      }
      expect(await refusal('readerPlusVersion', 'create_draft', { label: 'x' })).toContain('you do not have write access to the landscape')
    }, 30_000)

    it.each(['off', 'dual', 'on'])('AUTH=%s: every caller gets the REST routes’ decision on every tool', async (stage) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      process.env.AUTH = stage
      const rest: Record<string, boolean> = {}
      const tools: Record<string, boolean> = {}
      for (const who of [...ALLOWED, ...REFUSED]) {
        const caller = world.callers[who]
        for (const tool of LANDSCAPE_TOOLS) {
          rest[`${who} ${tool}`] = await restAllows(world, caller)
          const answer = await direct('owner', caller.token, tool, {
            landscapeId: world.landscapeId, versionId: homeOf(world, who), input: inputOf(world, tool),
          })
          expect([200, 403], JSON.stringify(answer.body)).toContain(answer.status)
          tools[`${who} ${tool}`] = answer.status === 200
        }
      }
      await db.pool.query('UPDATE landscapes SET default_version_id = $2 WHERE id = $1', [world.landscapeId, world.defaultVersionId])
      expect(tools).toEqual(rest)
      const expected = stage === 'on' ? ALLOWED.length : ALLOWED.length + REFUSED.length
      expect(Object.values(rest).filter(Boolean), 'the matrix is not vacuous').toHaveLength(expected * LANDSCAPE_TOOLS.length)
    }, 120_000)

    it('a token with reduced scopes stays reduced, on both doors', async () => {
      const { userId, orgId } = world.callers.landscapeWriter
      const tokenWith = async (scopes: string[]) =>
        (await tokens.createAiToken(db.pool, { userId, orgId, name: scopes.join(), scopes })).token
      const readOnly = await tokenWith(['model:read'])
      const draftsOnly = await tokenWith(['drafts:write'])
      for (const tool of LANDSCAPE_TOOLS) {
        for (const [token, allowed] of [[readOnly, false], [draftsOnly, tool === 'create_draft']] as const) {
          const before = await state(world.landscapeId)
          const answer = await direct('owner', token, tool, { landscapeId: world.landscapeId, input: inputOf(world, tool) })
          expect(answer.status, `${tool}: ${JSON.stringify(answer.body)}`).toBe(allowed ? 200 : 403)
          if (allowed) await expectApplied(world, tool, before)
          else {
            expect(answer.body.error).toContain('insufficient_scope')
            expect(await state(world.landscapeId)).toEqual(before)
          }
        }
      }
      // `/mcp` does not register a tool the token can never call; what matters
      // is that the repaired arguments did not open a way around it.
      const before = await state(world.landscapeId)
      for (const token of [readOnly, draftsOnly]) {
        const answer = await mcp('owner', token, 'set_default_version', mcpArgs(world, 'landscapeWriter', 'set_default_version'))
        expect(answer.isError, answer.text).toBe(true)
      }
      expect(await state(world.landscapeId)).toEqual(before)
    }, 30_000)
  })

  /** The tool call itself, on a context the caller built: what a loop does. */
  const run = (ctx: AiToolCtx, tool: string, input: unknown) =>
    cells.run('owner', () => toolRegistry.executeAiTool(ctx, tool, input)).then(
      () => ({ status: 200, message: '' }),
      (error: { status?: number; message: string }) => ({ status: error.status, message: error.message }),
    )

  // QA lens, 2026-12-18 (survivor G7): through the direct door the router
  // refuses this caller before any tool code runs, so only a loop's context
  // reaches the gate with BOTH of its refusals due. The org one is said first.
  it('a caller who fails both gates reads the organization refusal, not the missing write', async () => {
    const world = await makeWorld()
    const elsewhere = world.callers.boundElsewhere.orgId
    const userId = await makeUser({ memberOf: [world.orgId, elsewhere] })
    await grant(world.orgId, userId, await rbacSchema.upsertVersionScope(db.pool, world.orgId, world.landscapeId, world.defaultVersionId), true)
    const ctx = await cells.run('owner', () => toolContext.resolveAiToolCtx({
      repo, fallbackRootUrl: 'automerge:unused-fallback-root',
      identity: { userId, orgId: elsewhere, isPlatformAdmin: false, via: 'session', scopes: ['mcp'] },
      landscapeId: world.landscapeId, versionId: world.defaultVersionId,
    }))
    // The premise: a context that lets the tool be reached at all.
    expect(ctx.canWrite).toBe(true)
    const before = await state(world.landscapeId)
    expect(await run(ctx, 'create_draft', { label: 'x' })).toEqual({
      status: 403, message: `the organization of this session or token does not own the landscape ${world.landscapeId}`,
    })
    expect(await state(world.landscapeId)).toEqual(before)
  }, 60_000)

  describe('rights that change while a conversation runs', () => {
    it('an org suspended after the context was built is refused', async () => {
      const world = await makeWorld()
      const ctx = await ctxFor('owner', world, 'landscapeWriter')
      await db.pool.query(`UPDATE orgs SET status = 'suspended' WHERE id = $1`, [world.orgId])
      const before = await state(world.landscapeId)
      for (const tool of LANDSCAPE_TOOLS) {
        expect((await run(ctx, tool, inputOf(world, tool))).status, tool).toBe(403)
      }
      expect(await restAllows(world, world.callers.landscapeWriter)).toBe(false)
      expect(await state(world.landscapeId)).toEqual(before)
    }, 60_000)

    it('a landscape deleted meanwhile reads the tool’s own 404, as on REST', async () => {
      const world = await makeWorld()
      const ctx = await ctxFor('owner', world, 'landscapeWriter')
      await db.pool.query('DELETE FROM landscapes WHERE id = $1', [world.landscapeId])
      for (const tool of LANDSCAPE_TOOLS) {
        expect((await run(ctx, tool, inputOf(world, tool))).status, tool).toBe(404)
      }
    }, 60_000)

    it('a check that cannot be made refuses, though the tools stay offered: nothing runs', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const world = await makeWorld()
      const ctx = await ctxFor('owner', world, 'landscapeWriter')
      const broken = { ...ctx, db: { query: async () => { throw new Error('connection terminated') } } as never }
      const before = await state(world.landscapeId)
      for (const tool of LANDSCAPE_TOOLS) {
        expect(await run(broken, tool, inputOf(world, tool)), tool).toEqual({ status: 500, message: 'access check failed' })
      }
      expect((await turn('run', broken)).offered, 'unknown is not "no"').toEqual(expect.arrayContaining([...LANDSCAPE_TOOLS]))
      expect(await state(world.landscapeId)).toEqual(before)
    }, 60_000)
  })

  describe('merge_draft', () => {
    const merge = (world: World, who: Who, versionId = homeOf(world, who)) =>
      direct('owner', world.callers[who].token, 'merge_draft', {
        landscapeId: world.landscapeId, versionId, input: { draftId: world.draftId },
      })

    it('needs write on the PARENT, which a version-scoped grant gives; not on another version, nor from another org', async () => {
      const world = await makeWorld()
      const before = await state(world.landscapeId)
      for (const who of ['readerPlusVersion', 'draftWriter', 'reader', 'boundElsewhere'] as const) {
        const answer = await merge(world, who)
        expect({ who, status: answer.status, state: await state(world.landscapeId) }, JSON.stringify(answer.body))
          .toEqual({ who, status: 403, state: before })
      }
      const merged = await merge(world, 'defaultWriter')
      expect(merged.body.result, JSON.stringify(merged.body)).toMatchObject({ merged: true })
    }, 60_000)

    it('a draft WITHOUT a parent asks for write on the landscape, as the REST route does', async () => {
      const world = await makeWorld()
      await db.pool.query('UPDATE versions SET parent_version_id = NULL WHERE id = $1', [world.draftId])
      const before = await state(world.landscapeId)
      // Not through the door: on a cell, the router answers 404 for a draft it
      // cannot place, before any tool code runs. A process without cells, and a
      // loop on it, reach the tool.
      const mergeAs = async (who: Who) =>
        (await run(await ctxFor('owner', world, who), 'merge_draft', { draftId: world.draftId })).status
      for (const who of ['defaultWriter', 'versionWriter', 'draftWriter'] as const) {
        expect(await mergeAs(who), who).toBe(403)
      }
      // Authorised, then refused for what it is: not mergeable.
      expect(await mergeAs('landscapeWriter')).toBe(404)
      expect(await state(world.landscapeId)).toEqual(before)
    }, 60_000)
  })

  // ── Owner decision: a draft is never the default ──────────────────────────────────

  describe('Owner decision: set_default_version refuses a draft on every AI door', () => {
    const DRAFT_REFUSAL = /is a draft, and a draft cannot become the default version: merge it into a version first/

    it('direct door and /mcp, on both cells, for an org admin: 409, the merge-first text, and nothing moves', async () => {
      const world = await makeWorld()
      const before = await state(world.landscapeId)
      for (const cell of ['owner', 'relay'] as const) {
        const answer = await direct(cell, world.callers.orgAdmin.token, 'set_default_version', {
          landscapeId: world.landscapeId, input: { versionId: world.draftId },
        })
        expect(answer.status, `${cell}: ${JSON.stringify(answer.body)}`).toBe(409)
        expect(answer.body.error).toMatch(DRAFT_REFUSAL)
        const viaMcp = await mcp(cell, world.callers.orgAdmin.token, 'set_default_version',
          { landscapeId: world.landscapeId, versionId: world.draftId })
        expect(viaMcp, cell).toMatchObject({ isError: true, text: expect.stringMatching(DRAFT_REFUSAL) })
      }
      expect(await state(world.landscapeId)).toEqual(before)
    }, 60_000)

    it.each(['run', 'chat'] as const)('the %s loop: the model reads the merge-first refusal, and nothing moves', async (loop) => {
      const world = await makeWorld()
      const before = await state(world.landscapeId)
      const seen = await turn(loop, await ctxFor('owner', world, 'landscapeWriter'), {
        name: 'set_default_version', input: { versionId: world.draftId },
      })
      expect(seen.outputs).toEqual([{ error: expect.stringMatching(DRAFT_REFUSAL) }])
      expect(await state(world.landscapeId)).toEqual(before)
    }, 60_000)

    it('a landscape already on a draft is not touched by anything else, and /mcp brings it back to a real version', async () => {
      const world = await makeWorld()
      // The state the no-draft-default rule no longer lets anyone reach, as an older landscape may be.
      await db.pool.query('UPDATE landscapes SET default_version_id = $2 WHERE id = $1', [world.landscapeId, world.draftId])
      await holdOnOwner(world.landscapeId, world.draftId)
      const answer = await mcp('relay', world.callers.landscapeWriter.token, 'set_default_version',
        { landscapeId: world.landscapeId, versionId: world.versionId })
      expect(answer.isError, answer.text).toBe(false)
      const { rows: [row] } = await db.pool.query<{ default_version_id: string }>(
        'SELECT default_version_id FROM landscapes WHERE id = $1', [world.landscapeId])
      expect(row!.default_version_id).toBe(world.versionId)
      // It ran in the draft, the landscape's default at the time of the call.
      expect(door.owner.at(-1)?.body).toMatchObject({ versionId: world.draftId, input: { versionId: world.versionId } })
    }, 60_000)

    // Kept on purpose (decided 2026-12-18): the no-draft-default rule refuses
    // PROMOTING a draft. An explicit copy of one is a real version, and both
    // steps already need write on the whole landscape. Pinned so that a change
    // either way is a decision, not an accident.
    it('a COPY of a draft is a real version and may become the default; the draft itself is still refused', async () => {
      const world = await makeWorld()
      const token = world.callers.landscapeWriter.token
      const copied = await direct('owner', token, 'create_version', {
        landscapeId: world.landscapeId, input: { label: 'Copy of the draft', forkFromVersionId: world.draftId },
      })
      expect(copied.status, JSON.stringify(copied.body)).toBe(200)
      const copyId = (copied.body.result as { version: { id: string } }).version.id
      const { rows: [kind] } = await db.pool.query<{ kind: string }>('SELECT kind FROM versions WHERE id = $1', [copyId])
      expect(kind!.kind).toBe('version')

      const draft = await direct('owner', token, 'set_default_version', {
        landscapeId: world.landscapeId, input: { versionId: world.draftId },
      })
      expect(draft.status, JSON.stringify(draft.body)).toBe(409)
      expect(draft.body.error).toMatch(DRAFT_REFUSAL)

      const copy = await direct('owner', token, 'set_default_version', {
        landscapeId: world.landscapeId, input: { versionId: copyId },
      })
      expect(copy.status, JSON.stringify(copy.body)).toBe(200)
      const { rows: [row] } = await db.pool.query<{ default_version_id: string }>(
        'SELECT default_version_id FROM landscapes WHERE id = $1', [world.landscapeId])
      expect(row!.default_version_id).toBe(copyId)
    }, 60_000)
  })

  // ── The /mcp arguments ─────────────────────────────────────────────────

  describe('the /mcp arguments of a tool that owns a versionId', () => {
    let world: World
    beforeAll(async () => { world = await makeWorld() }, 60_000)
    afterEach(async () => {
      await db.pool.query('UPDATE landscapes SET default_version_id = $2 WHERE id = $1', [world.landscapeId, world.defaultVersionId])
    })

    interface Listed { name: string; inputSchema: { properties: Record<string, { description?: string }>; required?: string[] } }
    const workspaceArgsOf = (tool: Listed) => ({
      landscapeId: 'landscapeId' in tool.inputSchema.properties,
      versionId: 'versionId' in tool.inputSchema.properties,
      required: (tool.inputSchema.required ?? []).filter((name) => name === 'landscapeId' || name === 'versionId'),
    })

    it('tools/list says versionId is required where the tool needs it, and optional everywhere else', async () => {
      const { tools } = await rpc('owner', world.callers.orgAdmin.token, 'tools/list', {}) as unknown as { tools: Listed[] }
      expect(tools.length).toBeGreaterThan(30)
      for (const tool of tools) {
        const owns = tool.name === 'set_default_version' || tool.name === 'switch_workspace'
        expect(workspaceArgsOf(tool), tool.name).toEqual({ landscapeId: true, versionId: true, required: owns ? ['versionId'] : [] })
        if (owns) expect(tool.inputSchema.properties.versionId!.description, tool.name).not.toContain("default: the landscape's default version")
        if (tool.name === 'set_default_version') expect(tool.inputSchema.properties.versionId!.description).toContain('not a draft')
      }
      // The listing the stdio proxy republishes says the same.
      const response = await fetch(`http://127.0.0.1:${ports.owner}/api/ai/tools?format=mcp`, { headers: bearer(world.callers.orgAdmin.token) })
      const exported = ((await response.json()) as { tools: Listed[] }).tools
      expect(exported.map((tool) => [tool.name, workspaceArgsOf(tool)])).toEqual(tools.map((tool) => [tool.name, workspaceArgsOf(tool)]))
    })

    it('set_default_version runs in the landscape’s DEFAULT workspace, on the owner of that workspace, and receives its target', async () => {
      const answer = await mcp('relay', world.callers.landscapeWriter.token, 'set_default_version',
        { landscapeId: world.landscapeId, versionId: world.versionId })
      expect(answer.isError, answer.text).toBe(false)
      expect(JSON.parse(answer.text)).toEqual({ defaultVersionId: world.versionId })
      expect(door.owner).toEqual([{
        tool: 'set_default_version',
        body: { landscapeId: world.landscapeId, versionId: world.defaultVersionId, input: { versionId: world.versionId } },
      }])
    })

    it('the target never chooses the landscape: a version of another landscape is refused, and neither landscape moves', async () => {
      const other = await makeWorld()
      const before = [await state(world.landscapeId), await state(other.landscapeId)]
      // Write on `world`, nothing on `other`: the target names `other`'s version.
      const foreignTarget = await mcp('owner', world.callers.landscapeWriter.token, 'set_default_version',
        { landscapeId: world.landscapeId, versionId: other.versionId })
      expect(foreignTarget, foreignTarget.text).toMatchObject({ isError: true })
      expect(foreignTarget.text).toContain('not found in this landscape')
      // The other way round: the landscape is `other`, the version is one they may write.
      const foreignLandscape = await mcp('owner', world.callers.landscapeWriter.token, 'set_default_version',
        { landscapeId: other.landscapeId, versionId: world.versionId })
      expect(foreignLandscape.isError, foreignLandscape.text).toBe(true)
      expect([await state(world.landscapeId), await state(other.landscapeId)]).toEqual(before)
    }, 60_000)

    it('a missing target is refused by the schema, and nothing moves', async () => {
      const before = await state(world.landscapeId)
      const answer = await mcp('owner', world.callers.landscapeWriter.token, 'set_default_version', { landscapeId: world.landscapeId })
      expect(answer.isError, answer.text).toBe(true)
      expect(answer.text).toContain('versionId')
      expect(await state(world.landscapeId)).toEqual(before)
    })

    it.each(['owner', 'relay'] as const)('switch_workspace names its target: whoever may open it gets the switch, others are refused (%s)', async (cell) => {
      for (const [who, versionId] of [['landscapeWriter', world.versionId], ['draftWriter', world.draftId], ['reader', world.draftId]] as const) {
        const answer = await mcp(cell, world.callers[who].token, 'switch_workspace', { landscapeId: world.landscapeId, versionId })
        expect(answer.isError, `${who}: ${answer.text}`).toBe(false)
        expect(JSON.parse(answer.text)).toMatchObject({ action: 'switch-workspace', landscapeId: world.landscapeId, versionId })
      }
      const refused = await mcp(cell, world.callers.versionWriter.token, 'switch_workspace',
        { landscapeId: world.landscapeId, versionId: world.draftId })
      expect(refused).toEqual({ isError: true, text: 'you do not have access to this workspace' })
    }, 30_000)

    it('switch_workspace refuses a blank target instead of handing the client an empty switch', async () => {
      for (const args of [
        { landscapeId: world.landscapeId, versionId: '' },
        { landscapeId: '', versionId: world.versionId },
        // Whitespace is blank too (correctness lens, 2026-12-18).
        { landscapeId: world.landscapeId, versionId: '   ' },
        { landscapeId: ' \t', versionId: world.versionId },
      ]) {
        const answer = await mcp('owner', world.callers.landscapeWriter.token, 'switch_workspace', args)
        expect(answer.isError, `${JSON.stringify(args)}: ${answer.text}`).toBe(true)
        expect(answer.text).not.toContain('switch-workspace')
        const viaDoor = await direct('owner', world.callers.landscapeWriter.token, 'switch_workspace', {
          landscapeId: world.landscapeId, input: args,
        })
        expect(viaDoor.status, JSON.stringify(viaDoor.body)).toBe(400)
      }
    })

    it('the stdio proxy splits the arguments the same way', async () => {
      const client = new Client({ name: 'rights-test', version: '1.0.0' })
      const serverRoot = fileURLToPath(new URL('../../', import.meta.url))
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ['--import', 'tsx', 'src/ai/adapters/mcp/stdio.ts'],
        cwd: serverRoot,
        env: {
          PATH: process.env.PATH ?? '',
          MAPLESPIRE_URL: `http://127.0.0.1:${ports.owner}`,
          MAPLESPIRE_TOKEN: world.callers.landscapeWriter.token,
        },
        stderr: 'ignore',
      }))
      try {
        const call = async (name: string, args: Record<string, unknown>) => {
          const answer = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> }
          return { isError: answer.isError === true, text: answer.content[0]!.text }
        }
        const moved = await call('set_default_version', { landscapeId: world.landscapeId, versionId: world.versionId })
        expect(moved.isError, moved.text).toBe(false)
        expect(door.owner.at(-1)).toEqual({
          tool: 'set_default_version', body: { landscapeId: world.landscapeId, input: { versionId: world.versionId } },
        })
        const switched = await call('switch_workspace', { landscapeId: world.landscapeId, versionId: world.draftId })
        expect(switched.isError, switched.text).toBe(false)
        expect(JSON.parse(switched.text)).toMatchObject({ landscapeId: world.landscapeId, versionId: world.draftId })
        // An ordinary tool: still the workspace, and not part of its input.
        await call('list_versions', { landscapeId: world.landscapeId, versionId: world.versionId })
        expect(door.owner.at(-1)).toEqual({
          tool: 'list_versions', body: { landscapeId: world.landscapeId, versionId: world.versionId, input: {} },
        })
      } finally {
        await client.close()
      }
    }, 60_000)
  })

  // The other creations: `core/operations.test.ts`.
  describe('a draft or a version asked for twice under one operationId', () => {
    let world: World
    beforeAll(async () => { world = await makeWorld() }, 60_000)

    const rows = async (label: string) => (await db.pool.query<{ id: string }>(
      'SELECT id FROM versions WHERE landscape_id = $1 AND label = $2', [world.landscapeId, label])).rows.map(({ id }) => id)
    const createdId = (result: unknown) => {
      const { draft, version } = result as { draft?: { id: string }; version?: { id: string } }
      return (draft ?? version)!.id
    }
    const ask = async (cell: Cell, tool: string, input: Record<string, unknown>) => {
      const answer = await direct(cell, world.callers.landscapeWriter.token, tool, {
        landscapeId: world.landscapeId, versionId: world.defaultVersionId, input,
      })
      expect(answer.status, JSON.stringify(answer.body)).toBe(200)
      return answer.body.result as Record<string, unknown>
    }

    it.each(['create_draft', 'create_version'])('%s: one, on both cells and both doors', async (tool) => {
      const input = { label: rid('once'), operationId: rid('operation') }
      const first = await ask('owner', tool, input)
      expect(await ask('relay', tool, input)).toEqual({ ...first, replayed: true })
      const { isError, text } = await mcp('relay', world.callers.landscapeWriter.token, tool, {
        landscapeId: world.landscapeId, versionId: world.defaultVersionId, ...input,
      })
      expect({ isError, answer: JSON.parse(text) as unknown }).toEqual({ isError: false, answer: { ...first, replayed: true } })
      expect(await rows(input.label)).toEqual([createdId(first)])
    }, 30_000)

    it.each(['create_draft', 'create_version'])('%s: a repeat after an answer that never came finds the first one', async (tool) => {
      const input = { label: rid('lost'), operationId: rid('operation') }
      const id = createdId(await ask('owner', tool, input))
      // The process stopped between the version's row and the operation's.
      await db.pool.query('UPDATE ai_operations SET outcome = NULL')
      const before = await state(world.landscapeId)
      expect(createdId(await ask('owner', tool, input))).toBe(id)
      expect(await rows(input.label)).toEqual([id])
      expect(await state(world.landscapeId), 'the workspace was forked again for nothing').toEqual(before)
    }, 30_000)

    // The limit written in the tool's description.
    it.each(['create_draft', 'create_version'])('%s: a repeat after its row was pruned, seven days later, makes another', async (tool) => {
      const input = { label: rid('pruned'), operationId: rid('operation') }
      const id = createdId(await ask('owner', tool, input))
      await db.pool.query('DELETE FROM ai_operations')
      expect(createdId(await ask('owner', tool, input))).not.toBe(id)
      expect(await rows(input.label)).toHaveLength(2)
    }, 30_000)

    // The first call published, then stopped before its answer; then a deletion.
    it.each(['create_draft', 'create_version'] as const)('%s: deleted before it was ever answered, every door says to choose a new operationId, and not to retry', async (tool) => {
      const input = { label: rid('vanished'), operationId: rid('operation') }
      const id = createdId(await ask('owner', tool, input))
      await db.pool.query('UPDATE ai_operations SET outcome = NULL WHERE made_version_id = $1', [id])
      await db.pool.query('DELETE FROM versions WHERE id = $1', [id])
      const at = { landscapeId: world.landscapeId, versionId: world.defaultVersionId }
      const { token } = world.callers.landscapeWriter
      const said = (await direct('owner', token, tool, { ...at, input })).body.error!
      expect(said).toMatch(/not created again.*repeating this call will not help.*wait one minute.*choose a new operationId/)
      for (const cell of ['owner', 'relay'] as const) {
        const response = await fetch(`http://127.0.0.1:${ports[cell]}/api/ai/tools/${tool}`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...bearer(token) }, body: JSON.stringify({ ...at, input }),
        })
        expect({ status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.json() as unknown }, cell)
          .toEqual({ status: 409, retryAfter: null, body: { error: said } })
        const answer = await mcp(cell, token, tool, { ...at, ...input })
        expect(answer.isError, cell).toBe(true)
        expect(answer.text, cell).toContain(said)
        expect(answer.text, cell).not.toMatch(/try again|Repeat the same call|may have been applied/i)
      }
      for (const loop of ['run', 'chat'] as const) {
        const { outputs } = await turn(loop, await ctxFor('owner', world, 'landscapeWriter'), { name: tool, input })
        expect(JSON.stringify(outputs), loop).toContain(said)
      }
      expect(await rows(input.label)).toEqual([])
    }, 60_000)

    it.each(['create_draft', 'create_version'])('%s: two calls at once make one', async (tool) => {
      const input = { label: rid('both'), operationId: rid('operation') }
      const [left, right] = await Promise.all([ask('owner', tool, input), ask('owner', tool, input)])
      expect(createdId(right)).toBe(createdId(left))
      expect(await rows(input.label)).toHaveLength(1)
    }, 30_000)

    // Nothing the process sends afterwards reaches PostgreSQL, and no cell
    // starts again: a start registers the missing rights of every version.
    describe.each(['before', 'after'] as const)('the process stops right %s the row of the version is written', (moment) => {
      it.each(['create_draft', 'create_version'])('%s: what is there can be used, and the repeat makes one', async (tool) => {
        const input = { label: rid('stopped'), operationId: rid('operation') }
        const query = PgClient.prototype.query as (...args: unknown[]) => unknown
        const gone = new Error('the process stopped')
        let dead = false
        vi.spyOn(PgClient.prototype, 'query').mockImplementation(function (this: PgClient, ...args: unknown[]) {
          const callback = args.findLast((arg) => typeof arg === 'function') as ((error: Error) => void) | undefined
          const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text ?? ''
          const row = text.includes('INSERT INTO versions')
          if (row && moment === 'before') dead = true
          if (dead) return callback ? process.nextTick(callback, gone) : Promise.reject(gone)
          const answer = query.apply(this, args)
          if (row) dead = true
          return answer
        } as never)
        const answer = await direct('owner', world.callers.landscapeWriter.token, tool, {
          landscapeId: world.landscapeId, versionId: world.defaultVersionId, input,
        }).catch(() => null)
        vi.restoreAllMocks()
        expect(dead).toBe(true)
        expect(answer?.status).not.toBe(200)

        const usable = async (id: string) => {
          await holdOnOwner(world.landscapeId, id)
          const read = await direct('owner', world.callers.landscapeWriter.token, 'list_diagrams', {
            landscapeId: world.landscapeId, versionId: id, input: {},
          })
          expect(read.status, JSON.stringify(read.body)).toBe(200)
          const other = await direct('owner', world.callers.otherOrgAdmin.token, 'list_diagrams', {
            landscapeId: world.landscapeId, versionId: id, input: {},
          })
          expect(other.status).toBe(403)
        }
        for (const id of await rows(input.label)) await usable(id)
        const id = createdId(await ask('owner', tool, input))
        expect(await rows(input.label)).toEqual([id])
        await usable(id)
      }, 30_000)
    })

    it('leave no row when their version, then their landscape, is deleted', async () => {
      const other = await makeWorld()
      const left = async () => (await db.pool.query<{ version_id: string }>(
        'SELECT version_id FROM ai_operations WHERE landscape_id = $1 ORDER BY 1', [other.landscapeId])).rows.map((r) => r.version_id)
      for (const versionId of [other.defaultVersionId, other.versionId]) {
        await db.pool.query(
          `INSERT INTO ai_operations (landscape_id, version_id, user_id, operation_digest, fingerprint) VALUES ($1, $2, '', 'd', 'f')`,
          [other.landscapeId, versionId])
      }
      expect(await landscapes.deleteVersion(other.landscapeId, other.versionId)).toEqual({ ok: true })
      expect(await left()).toEqual([other.defaultVersionId])
      await db.pool.query('UPDATE landscapes SET org_id = $2 WHERE id = $1', [other.landscapeId, world.orgId])
      await db.pool.query('CREATE TABLE IF NOT EXISTS shared_links (id TEXT PRIMARY KEY, landscape_id TEXT)')
      expect(await landscapes.deleteLandscape(other.landscapeId)).toEqual({ ok: true })
      expect(await left()).toEqual([])
    }, 60_000)

    it('a draft removed since is not made again', async () => {
      const input = { label: rid('gone'), operationId: rid('operation') }
      const id = createdId(await ask('owner', 'create_draft', input))
      await db.pool.query('DELETE FROM versions WHERE id = $1', [id])
      expect(await ask('owner', 'create_draft', input)).toMatchObject({ replayed: true, deletedSince: { versions: [id] } })
      expect(await rows(input.label)).toEqual([])
    }, 30_000)

    it('without it, on /mcp, each call makes its own', async () => {
      const label = rid('plain')
      for (let call = 0; call < 2; call += 1) {
        const { isError, text } = await mcp('relay', world.callers.landscapeWriter.token, 'create_draft', {
          landscapeId: world.landscapeId, versionId: world.defaultVersionId, label,
        })
        expect(isError, text).toBe(false)
        expect(JSON.parse(text)).not.toHaveProperty('replayed')
      }
      expect(await rows(label)).toHaveLength(2)
    }, 30_000)
  })
})
