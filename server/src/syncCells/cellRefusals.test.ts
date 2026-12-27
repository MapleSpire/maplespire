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
 * What a cell says when it does not run a request.
 *
 * `x-maplespire-sync-route: refused` tells the router "this cell ran
 * nothing, another cell may answer", and the router tries once more on it. So
 * it must be on every ownership refusal of the placement middleware, and
 * on nothing else (its absence only means "do not replay"): on a 403 or a
 * 404 it would send a definite answer round the fleet, and on a failure of
 * unknown extent it would replay a request that may have run.
 */
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SyncCellOwnership } from './ownership.js'
import {
  createWorkspaceHttpRouting,
  parseWorkspaceHttpRoute,
  type WorkspaceHttpRoutingOptions,
} from './workspaceHttpRoute.js'

const ROUTE_HEADER = 'x-maplespire-sync-route'
const ROUTED = 'x-maplespire-sync-http-routed'
const WORKSPACE = { landscapeId: 'L1', versionId: 'V1' }
const READ = '/api/model/search?landscapeId=L1&versionId=V1'
const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

function ownership(overrides: Partial<SyncCellOwnership> = {}): SyncCellOwnership {
  return {
    enabled: true,
    partitionFor: () => 1,
    ownsPartition: () => false,
    owns: () => false,
    fencingToken: () => null,
    resolveOwner: async () => null,
    onOwnershipLost: () => () => undefined,
    snapshot: () => ({ cellId: 'landing-cell', partitionIndex: 0 } as never),
    readSnapshot: () => ({ cellId: 'landing-cell', partitionIndex: 0 } as never),
    ...overrides,
  }
}

async function listen(server: Server): Promise<number> {
  servers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as { port: number }).port
}

async function ask(
  options: Partial<WorkspaceHttpRoutingOptions>,
  path = READ,
  init: RequestInit = {},
): Promise<{ status: number; route: string | null; retryAfter: string | null; body: Record<string, unknown>; ran: number }> {
  let ran = 0
  const app = express()
  app.use(express.json())
  app.use(createWorkspaceHttpRouting({
    db: {} as never,
    ownership: () => ownership(),
    resolveWorkspace: async () => WORKSPACE,
    authorize: async () => true,
    ...options,
  }))
  app.all(/.*/, (_request, response) => { ran += 1; response.json({ ran: 'here' }) })
  const port = await listen(createServer(app))
  const response = await fetch(`http://127.0.0.1:${port}${path}`, init)
  return {
    status: response.status,
    route: response.headers.get(ROUTE_HEADER),
    retryAfter: response.headers.get('retry-after'),
    body: (await response.json()) as Record<string, unknown>,
    ran,
  }
}

const elsewhere = (port: number) => async () => ({ cellId: 'owner', token: '7', partition: 1, advertiseUrl: `http://127.0.0.1:${port}` })

describe('the ownership refusals carry `refused`, and say when to come back', () => {
  it.each([
    ['ownership still warming up', { ownership: () => null, ownershipRequired: () => true }, {}],
    ['nobody to send it to', {}, {}],
    ['already relayed once', { ownership: () => ownership({ resolveOwner: elsewhere(1) }) }, { headers: { [ROUTED]: 'router' } }],
  ] as Array<[string, Partial<WorkspaceHttpRoutingOptions>, RequestInit]>)('%s', async (_name, options, init) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const answer = await ask(options, READ, init)
    expect(answer).toMatchObject({ status: 503, route: 'refused', ran: 0, body: { retryable: true } })
    expect(Number(answer.retryAfter), 'a Retry-After in seconds').toBeGreaterThan(0)
    vi.restoreAllMocks()
  })
})

describe('nothing else carries `refused`', () => {
  it.each([
    ['400, a malformed key', {}, '/api/model/search?landscapeId=../x', {}, 400],
    ['403, no access', { authorize: async () => false }, READ, {}, 403],
    ['404, unknown workspace', { resolveWorkspace: async () => null }, READ, {}, 404],
    ['404, a draft that names no parent', {
      resolveMergeParent: async () => ({ kind: 'unplaceable', reason: 'no-parent' }) as never,
    }, '/api/landscapes/L1/drafts/D1/merge', { method: 'POST' }, 404],
    ['503, the placement itself failed', { resolveWorkspace: async () => { throw new Error('database down') } }, READ, {}, 503],
  ] as Array<[string, Partial<WorkspaceHttpRoutingOptions>, string, RequestInit, number]>)('%s', async (_name, options, path, init, status) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const answer = await ask(options, path, init)
    expect(answer).toMatchObject({ status, route: null, ran: 0 })
    vi.restoreAllMocks()
  })

  it('an owner that cannot be reached: the relay may have sent it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cut = createServer((request) => { request.socket.destroy() })
    const port = await listen(cut)
    const answer = await ask({ ownership: () => ownership({ resolveOwner: elsewhere(port) }) })
    expect(answer.status).toBe(503)
    expect(answer.route).not.toBe('refused')
    vi.restoreAllMocks()
  })
})

describe('the class apart: named for the router, never relayed by a cell', () => {
  const mcp = (name: string, args?: Record<string, unknown>) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  const DEFAULTS = { landscapeId: 'default', versionId: 'current' }

  it.each([
    ['chat, its workspace in the body', 'POST', '/api/ai/chat', WORKSPACE, WORKSPACE],
    ['run, trimmed as its handler trims', 'POST', '/api/ai/run', { landscapeId: ' L1 ', versionId: 'V1' }, WORKSPACE],
    ['chat, the version left out', 'POST', '/api/ai/chat', { landscapeId: 'L1' }, { landscapeId: 'L1', versionId: 'current' }],
    ['chat, no body at all', 'POST', '/api/ai/chat', undefined, DEFAULTS],
    ['chat, an id no key may contain', 'POST', '/api/ai/chat', { landscapeId: 'a/b', versionId: 'V1' }, null],
    ['the other spelling Express serves', 'POST', '/API/ai/Chat/', WORKSPACE, WORKSPACE],
    ['mcp, one tool call', 'POST', '/mcp', mcp('get_model_object', { ...WORKSPACE, id: 'o' }), WORKSPACE],
    ['mcp, a tool call that names nothing', 'POST', '/mcp', mcp('get_model_object'), DEFAULTS],
    ['mcp, an argument that is the tool’s own', 'POST', '/mcp', mcp('set_default_version', { landscapeId: 'L1', versionId: 'V9' }), { landscapeId: 'L1', versionId: 'current' }],
    ['mcp, a batch on one workspace', 'POST', '/mcp', [mcp('a', WORKSPACE), mcp('b', WORKSPACE)], WORKSPACE],
    ['mcp, two versions of one landscape', 'POST', '/mcp', [mcp('a', WORKSPACE), mcp('b', { ...WORKSPACE, versionId: 'V-other' })], null],
    ['mcp, a batch with one unusable workspace', 'POST', '/mcp', [mcp('a', WORKSPACE), mcp('b', { landscapeId: 'L/2', versionId: 'V1' })], null],
    ['mcp, a batch on two', 'POST', '/mcp', [mcp('a', WORKSPACE), mcp('b', { landscapeId: 'L2', versionId: 'V1' })], null],
    ['mcp, a message that calls no tool', 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, null],
    ['mcp, the stream', 'GET', '/mcp', undefined, null],
  ] as Array<[string, string, string, unknown, unknown]>)('mixed — %s', (_name, method, path, body, workspace) => {
    expect(parseWorkspaceHttpRoute(path, method, body)).toEqual({ kind: 'unrelayed', route: 'mixed', workspace })
  })

  it.each([
    ['the draft', '/api/landscapes/L1/drafts/D1/changes', { landscapeId: 'L1', versionId: 'D1' }],
    ['ids verbatim, literals in any case', '/API/Landscapes/Lé/DRAFTS/D%20E/changes/', null],
    ['ids not trimmed: the handler does not trim them', '/api/landscapes/L1/drafts/%20D1/changes', { landscapeId: 'L1', versionId: ' D1' }],
    ['an escape Express refuses', '/api/landscapes/%ZZ/drafts/D1/changes', null],
  ])('draft changes — %s', (_name, path, workspace) => {
    const parsed = parseWorkspaceHttpRoute(path, 'GET')
    if (path.includes('%ZZ')) expect(parsed).toEqual({ kind: 'not-workspace' })
    else expect(parsed).toEqual({ kind: 'unrelayed', route: 'draft-changes', workspace: workspace ?? { landscapeId: 'Lé', versionId: 'D E' } })
  })

  it('HEAD is the GET Express runs; no other method is claimed', () => {
    expect(parseWorkspaceHttpRoute('/api/landscapes/L1/drafts/D1/changes', 'HEAD').kind).toBe('unrelayed')
    expect(parseWorkspaceHttpRoute('/api/landscapes/L1/drafts/D1/changes', 'POST').kind).toBe('not-workspace')
    expect(parseWorkspaceHttpRoute('/api/ai/chat', 'GET').kind).toBe('not-workspace')
  })

  it.each([
    ['/api/ai/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(WORKSPACE) }],
    ['/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mcp('x', WORKSPACE)) }],
    ['/api/landscapes/L1/drafts/D1/changes', {}],
  ] as Array<[string, RequestInit]>)('a cell without the workspace runs %s itself: no lookup, no relay, no header', async (path, init) => {
    const untouched = vi.fn(async () => { throw new Error('must not be asked') })
    const answer = await ask({
      resolveWorkspace: untouched, authorize: untouched,
      ownership: () => ownership({ owns: () => { throw new Error('must not be asked') } }),
    }, path, init)
    expect(answer).toMatchObject({ status: 200, route: null, ran: 1 })
  })
})
