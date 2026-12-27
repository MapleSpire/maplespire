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

import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net, { type AddressInfo, type LookupFunction, type Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { DraftParentLookup, draftParentLookupLimit } from './draftParentLookup.js'
import type { SyncCellOwnerRoute } from './ownership.js'
import { ROUTE_TABLE } from './routeClasses.js'
import { createRouterHttpHandler, ROUTER_HTTP_LIMITS, type RouterHttpHandler } from './routerHttpProxy.js'
import { REQUEST_KINDS, REQUEST_OUTCOMES } from './routerHttpMetrics.js'
import { WorkspaceDirectoryLoadingError } from './workspaceDirectory.js'
import type { MergeParentPlacement } from './workspaceRoute.js'

/** Real sockets on both sides. Every scenario ends in `afterEach`, which waits
 * for each counter to be back at zero and for the cells to have no socket left:
 * a leaked permit, timer registration or connection fails the test that made it. */

const MARK = 'x-maplespire-sync-http-routed'
const ROUTE = 'x-maplespire-sync-route'
const JSON_TYPE = { 'content-type': 'application/json' }
const READ = '/api/model/lookup?landscapeId=L1&versionId=V1'
const CHANGES = '/api/landscapes/L1/drafts/D1/changes'
const PLACED_WRITE = '/api/landscapes/L1/drafts'
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const never = () => new Promise<never>(() => {})
/** Blocks this process's event loop. */
const block = (ms: number) => { const until = performance.now() + ms; while (performance.now() < until) { /* busy */ } }
const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

interface Seen { method: string; url: string; headers: IncomingMessage['headers']; raw: string[]; body: string }
interface Cell { url: string; seen: Seen[]; sockets: Set<Socket>; connections: number; close: () => Promise<void> }
interface Answer { status: number; headers: IncomingMessage['headers']; body: string; cut: boolean; json: () => unknown }

const closers: Array<() => Promise<void> | void> = []
const cells: Cell[] = []

async function serve(server: net.Server, scheme = 'http'): Promise<Cell> {
  const cell: Cell = { url: '', seen: [], sockets: new Set(), connections: 0, close: async () => {
    for (const socket of cell.sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  } }
  server.on('connection', (socket: Socket) => {
    cell.connections += 1
    cell.sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => cell.sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cell.url = `${scheme}://127.0.0.1:${(server.address() as AddressInfo).port}`
  cells.push(cell)
  return cell
}

/** A cell that reads the body, records the request, then answers. */
async function httpCell(answer: (seen: Seen, response: ServerResponse, request: IncomingMessage) => void = (_seen, response) => { response.end('ok') }) {
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('error', () => {})
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const seen = { method: request.method!, url: request.url!, headers: request.headers, raw: request.rawHeaders, body: Buffer.concat(chunks).toString() }
      cell.seen.push(seen)
      answer(seen, response, request)
    })
  })
  const cell = await serve(server)
  return cell
}
/** A cell that answers on the first bytes, or does what `act` says. */
const rawCell = (act: (socket: Socket, data: string) => void, scheme?: string) => serve(net.createServer((socket) => {
  socket.on('data', (chunk) => act(socket, String(chunk)))
}), scheme)
const refusing = () => httpCell((_seen, response) => {
  response.writeHead(503, { [ROUTE]: 'refused', 'retry-after': '1', ...JSON_TYPE }).end('{"error":"workspace owner unavailable"}')
})
/** An address where nothing listens. */
async function deadUrl(): Promise<string> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return url
}

describe('router HTTP relay', () => {
  let handler: RouterHttpHandler
  let routerPort = 0
  let router: http.Server
  /** What the map holds, and what Redis answers. */
  let sampled: Map<number, SyncCellOwnerRoute>
  let redis: Map<number, SyncCellOwnerRoute>
  let mapFresh: boolean
  let poolUrls: string[]
  let probes: Map<string, number>
  let unreached: string[]
  let triedFor: number[]
  let lookupFor: (url: string) => LookupFunction | undefined
  let routes: Map<string, WorkspaceKey>
  let parents: Map<string, string>
  let partitions: Map<string, number>
  let resolve: (key: WorkspaceKey) => WorkspaceKey | null | Promise<WorkspaceKey | null>
  let freshOwner: (partition: number) => Promise<SyncCellOwnerRoute | null>
  let reread: ReturnType<typeof vi.fn<(landscapeId: string) => Promise<void>>>
  let refreshPlacement: ReturnType<typeof vi.fn<() => Promise<void>>>
  let readParent: (db: unknown, landscapeId: string, draftId: string) => Promise<MergeParentPlacement>
  let lookup: DraftParentLookup
  let named: Map<string, { url: string | null }>
  let turn = 0
  const logged: Array<Record<string, unknown>> = []
  const LIMITS = { connectMs: 250, headersMs: 700, mcpHeadersMs: 1_200, bodyMs: 250, placeMs: 250, retryWindowMs: 5_000, bodyBytes: 4_096, waitingPerCell: 3 }

  const owner = (cell: { url: string }, partition = 0, cellId = cell.url, token = '1'): SyncCellOwnerRoute => ({ cellId, token, advertiseUrl: cell.url, partition })
  const own = (partition: number, cell: { url: string }) => { sampled.set(partition, owner(cell, partition)); redis.set(partition, owner(cell, partition)) }

  async function start(limits: Partial<typeof ROUTER_HTTP_LIMITS> = {}) {
    handler = createRouterHttpHandler({
      directory: {
        resolve: (key) => resolve(key),
        draftParent: (landscapeId, draftId) => parents.get(`${landscapeId}/${draftId}`) ?? null,
        reread,
      },
      draftParents: lookup,
      partitionOf: (workspace) => partitions.get(workspace.versionId) ?? 0,
      sampleOwner: (partition) => mapFresh ? sampled.get(partition) ?? null : undefined,
      freshOwner: (partition) => freshOwner(partition),
      refreshPlacement,
      pool: {
        pick: (exclude) => {
          const candidates = poolUrls.filter((url) => !exclude.has(url))
          return candidates[(turn += 1) % candidates.length] ?? null
        },
        first: (exclude) => poolUrls.find((url) => !exclude.has(url)) ?? null,
        named: (id) => named.get(id) ?? null,
        unreached: (url, since) => { unreached.push(url); triedFor.push(performance.now() - since) },
        lookupFor: (url) => lookupFor(url),
      },
      liveness: { failedProbes: (url) => probes.get(url) ?? 0 },
      log: (event, fields) => logged.push({ event, ...fields }),
      onError: () => {},
      limits: { ...LIMITS, ...limits },
      watchIntervalMs: 20,
    })
    router = http.createServer(handler)
    await new Promise<void>((done) => router.listen(0, '127.0.0.1', done))
    routerPort = (router.address() as AddressInfo).port
  }

  function open(path: string, options: { method?: string; headers?: http.OutgoingHttpHeaders } = {}) {
    const request = http.request({ host: '127.0.0.1', port: routerPort, agent: false, path, method: options.method ?? 'GET', headers: options.headers })
    const answer = new Promise<Answer>((done, fail) => {
      request.on('error', (error) => { if (!request.res) fail(error) })
      request.on('response', (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('error', () => {})
        response.on('close', () => {
          const body = Buffer.concat(chunks).toString()
          done({ status: response.statusCode!, headers: response.headers, body, cut: !response.complete, json: () => JSON.parse(body) })
        })
      })
    })
    answer.catch(() => undefined)
    return { request, answer }
  }
  const send = (path: string, options: { method?: string; headers?: http.OutgoingHttpHeaders; body?: string | Buffer } = {}) => {
    const { request, answer } = open(path, options)
    request.end(options.body)
    return answer
  }
  const sendJson = (path: string, body: unknown, headers = {}) => send(path, { method: 'POST', headers: { ...JSON_TYPE, ...headers }, body: JSON.stringify(body) })
  const idle = () => vi.waitFor(() => {
    expect(handler.snapshot()).toEqual({ exchanges: 0, waitingHeaders: {}, watched: 0 })
    expect(cells.map((cell) => cell.sockets.size)).toEqual(cells.map(() => 0))
  }, { timeout: 3_000, interval: 5 })
  const waiting = (cell: { url: string }, count: number) => vi.waitFor(() => {
    expect(handler.snapshot().waitingHeaders[cell.url]).toBe(count)
  }, { timeout: 2_000, interval: 2 })

  beforeEach(() => {
    sampled = new Map(); redis = new Map(); mapFresh = true; poolUrls = []; probes = new Map(); logged.length = 0
    unreached = []; triedFor = []; named = new Map(); turn = 0; lookupFor = () => undefined
    routes = new Map([['L1/current', { landscapeId: 'L1', versionId: 'V1' }], ['default/current', { landscapeId: 'default', versionId: 'V0' }]])
    for (const version of ['V1', 'V2', 'D1']) routes.set(`L1/${version}`, { landscapeId: 'L1', versionId: version })
    parents = new Map(); partitions = new Map([['V2', 1]])
    resolve = (key) => routes.get(`${key.landscapeId}/${key.versionId}`) ?? null
    freshOwner = async (partition) => redis.get(partition) ?? null
    reread = vi.fn(async () => {})
    refreshPlacement = vi.fn(async () => {})
    readParent = async () => ({ kind: 'no-such-draft' })
    lookup = new DraftParentLookup({ db: null as never, limit: 2, read: (db, landscapeId, draftId) => readParent(db, landscapeId, draftId) })
  })
  afterEach(async () => {
    try {
      if (handler) await idle()
    } finally {
      await handler?.stop()
      router?.closeAllConnections()
      if (router) await new Promise<void>((done) => router.close(() => done()))
      for (const cell of cells.splice(0)) await cell.close()
      for (const close of closers.splice(0)) await close()
    }
  })

  it('counts every request once, by class and by how it ended', async () => {
    const ended = () => Object.fromEntries(REQUEST_KINDS.flatMap((kind) => REQUEST_OUTCOMES.map((outcome) => (
      [`${kind} ${outcome}`, handler.metrics().requests(kind, outcome)] as const))).filter(([, count]) => count > 0))
    const good = await httpCell((_seen, response) => { response.statusCode = 500; response.end('said') })
    const silent = await httpCell(() => {})
    const cutting = await rawCell((socket) => { socket.write('HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nabc'); setTimeout(() => socket.destroy(), 20) })
    const breaking = await rawCell((socket) => socket.destroy())
    await start({ waitingPerCell: 1 })
    own(0, good)
    poolUrls = [good.url]
    await send(READ)
    await send('/api/themes')
    await send('/api/nope')
    await send('/automerge')
    own(0, cutting)
    expect((await send(READ)).cut).toBe(true)
    own(0, breaking)
    await send(READ)
    await send(PLACED_WRITE, { method: 'POST' })
    own(0, { url: await deadUrl() })
    await send(PLACED_WRITE, { method: 'POST' })
    await send('/api/platform/sync-cell?cell=nobody')
    own(0, silent)
    const gone = open(READ)
    gone.request.on('error', () => {})
    gone.request.end()
    await waiting(silent, 1)
    expect((await send(READ)).status).toBe(503)
    gone.request.destroy()
    await idle()
    expect((await send(PLACED_WRITE, { method: 'POST' })).status).toBe(504)
    // The first cell refuses, the second one answers: one request, one second try.
    sampled.set(0, owner(await refusing())); redis.set(0, owner(good))
    await send(READ)
    await idle()
    expect(ended()).toEqual({
      'workspace-query answered': 2, 'workspace-query cut': 1, 'workspace-query lost': 1, 'workspace-query client_gone': 1, 'workspace-query unavailable': 1,
      'workspace-path lost': 2, 'workspace-path unavailable': 1, 'global answered': 1, 'unknown answered': 1, 'per-process refused': 1,
    })
    const { lost, full, secondTries } = handler.metrics()
    expect({ lost, full, secondTries }).toEqual({ lost: { cut: 2, deadline: 1, abandoned: 0 }, full: { [silent.url]: 1 }, secondTries: 1 })
  })

  it('pins the shipped limits', () => {
    expect(ROUTER_HTTP_LIMITS).toEqual({
      connectMs: 2_000, headersMs: 55_000, mcpHeadersMs: 600_000, bodyMs: 30_000, placeMs: 5_000, retryWindowMs: 5_000,
      bodyBytes: 1_048_576, waitingPerCell: 256, lingerMs: 2_000,
    })
  })

  it('bounds draft lookups by the pool: two LISTEN connections, one for the rest, four at most', () => {
    expect([3, 4, 5, 6, 7, 10, 50].map(draftParentLookupLimit)).toEqual([1, 1, 2, 3, 4, 4, 4])
  })

  it('never answers a draft of one landscape with the parent of another', async () => {
    readParent = async (_db, landscapeId) => ({ kind: 'workspace', workspace: { landscapeId, versionId: 'V' } })
    const answers = await Promise.all(['L1', 'L2'].map((landscapeId) => lookup.resolve(landscapeId, 'D')))
    expect(answers.map((answer) => answer.kind === 'workspace' && answer.workspace.landscapeId)).toEqual(['L1', 'L2'])
  })

  describe('where a request goes, and whether it is marked', () => {
    let home: Cell
    let pool: Cell
    beforeEach(async () => {
      home = await httpCell((_seen, response) => { response.setHeader('x-served-by', 'home'); response.end('home') })
      pool = await httpCell((_seen, response) => { response.setHeader('x-served-by', 'pool'); response.end('pool') })
      own(0, home)
      poolUrls = [pool.url]
      await start()
    })

    it.each<[string, string, string, unknown, 'home' | 'pool', boolean]>([
      ['a workspace in the query', 'GET', READ, undefined, 'home', true],
      ['the default workspace', 'GET', '/api/model/lookup', undefined, 'home', true],
      ['a creation, placed on the default version', 'POST', PLACED_WRITE, { label: 'x' }, 'home', true],
      ['the changes of a draft', 'GET', CHANGES, undefined, 'home', true],
      ['a workspace in the body', 'POST', '/api/platform/reference-integrity/repair', { landscapeId: 'L1', versionId: 'V1', apply: true }, 'home', true],
      ['a report, which runs where it lands', 'POST', '/api/platform/reference-integrity/repair', { landscapeId: 'L1', versionId: 'V1' }, 'pool', false],
      ['a tool, on its workspace', 'POST', '/api/ai/tools/get_object', { landscapeId: 'L1', versionId: 'V1', input: {} }, 'home', true],
      ['an agent loop, a hint only', 'POST', '/api/ai/chat', { landscapeId: 'L1', versionId: 'V1' }, 'home', false],
      ['an MCP call, a hint only', 'POST', '/mcp', { method: 'tools/call', params: { name: 'get_object', arguments: { landscapeId: 'L1', versionId: 'V1' } } }, 'home', false],
      ['an MCP message without a workspace', 'POST', '/mcp', { method: 'initialize' }, 'pool', false],
      ['a global route', 'GET', '/api/themes', undefined, 'pool', false],
      ['a per-process route', 'GET', '/api/platform/sync-cell', undefined, 'pool', false],
      ['an unknown workspace', 'GET', '/api/model/lookup?landscapeId=nope&versionId=V9', undefined, 'pool', false],
      ['an invalid key: the cell answers its 400', 'GET', '/api/model/lookup?landscapeId=a/b&versionId=V1', undefined, 'pool', false],
      ['a route nobody declares', 'GET', '/api/nope', undefined, 'pool', false],
      ['liveness', 'GET', '/api/health', undefined, 'pool', false],
    ])('%s', async (_name, method, path, body, where, marked) => {
      const answer = await send(path, { method, headers: body === undefined ? {} : JSON_TYPE, body: body === undefined ? undefined : JSON.stringify(body) })
      expect(answer).toMatchObject({ status: 200, body: where })
      const [seen] = (where === 'home' ? home : pool).seen
      expect(home.seen.length + pool.seen.length).toBe(1)
      // The target and the body are what the client sent, alias included.
      expect(seen).toMatchObject({ method, url: path, body: body === undefined ? '' : JSON.stringify(body) })
      expect(seen!.headers[MARK] !== undefined).toBe(marked)
    })

    it('sends every row of the table where its class says', async () => {
      for (const entry of ROUTE_TABLE) {
        if (entry.class === 'middleware') continue
        home.seen.length = 0; pool.seen.length = 0
        const path = entry.path.replace(':landscapeId', 'L1').replace(':draftId', 'D1').replace(/:[a-zA-Z]+/g, 'x')
        parents.set('L1/D1', 'V1')
        const method = entry.method === 'ALL' || entry.method === 'USE' ? 'GET' : entry.method
        const withBody = entry.class === 'workspace-body'
        const answer = await send(path, withBody
          ? { method, headers: JSON_TYPE, body: JSON.stringify({ landscapeId: 'L1', versionId: 'V1', apply: true, input: {} }) } : { method })
        const label = `${entry.method} ${entry.path}`
        if (entry.class === 'internal' && entry.path !== '/api/health') {
          expect([label, answer.status, home.seen.length + pool.seen.length]).toEqual([label, 404, 0])
          continue
        }
        const placed = entry.class.startsWith('workspace-')
        // An agent loop that names nothing runs in the default workspace: a hint, unmarked.
        const near = placed || entry.path.startsWith('/api/ai/')
          && entry.class === 'mixed'
        expect([label, home.seen.length, pool.seen.length]).toEqual([label, near ? 1 : 0, near ? 0 : 1])
        expect([label, (near ? home : pool).seen[0]!.headers[MARK] !== undefined]).toEqual([label, placed])
      }
    }, 30_000)

    it('keeps closed what was closed: the probes of the cells and the WebSocket path, however spelled', async () => {
      for (const path of ['/metrics', '/METRICS/', '/api/health/pools', '/api/health/pools/', '/API/Health/Pools?x=1', '/api/ready/',
        'http://evil.example/api/health/pools', '/automerge', '/automerge?landscapeId=L1&versionId=V1', '/Automerge/']) {
        const answer = await send(path)
        expect([path, answer.status, answer.body, answer.headers['content-length']]).toEqual([path, 404, '', '0'])
      }
      expect(home.seen.length + pool.seen.length).toBe(0)
    })

    it('strips the origin of an absolute target, and folds nothing else', async () => {
      await send(`http://app.example${READ}`)
      expect(home.seen[0]).toMatchObject({ url: READ })
      // Express runs this as the share route, which counts a view.
      await send('/api/shares/x\\..\\..\\..\\api\\health')
      expect(pool.seen[0]!.url).toBe('/api/shares/x\\..\\..\\..\\api\\health')
    })

    it('removes forged internal and hop-by-hop headers, and keeps who is asking', async () => {
      await send('/api/themes', { headers: {
        [MARK]: 'forged', [ROUTE]: 'refused', 'X-MapleSpire-Sync-Bench-Unrouted': '1', 'x-maplespire-sync-anything': '1',
        host: 'app.example', cookie: 'a=1', authorization: 'Bearer t', 'x-forwarded-for': '9.9.9.9', 'cf-connecting-ip': '8.8.8.8',
        'accept-encoding': 'br', te: 'trailers', 'x-hop': '1', 'x-real-ip': '7.7.7.7', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'h',
        connection: 'close, x-hop, cookie, cf-connecting-ip, x-real-ip, x-forwarded-for, x-forwarded-proto, x-forwarded-host', expect: '100-continue',
      } })
      const { headers } = pool.seen[0]!
      expect(Object.keys(headers).filter((name) => name.startsWith('x-maplespire'))).toEqual([])
      expect(headers).toMatchObject({ host: 'app.example', cookie: 'a=1', authorization: 'Bearer t', 'x-forwarded-for': '9.9.9.9',
        'cf-connecting-ip': '8.8.8.8', 'accept-encoding': 'br', 'x-real-ip': '7.7.7.7', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'h' })
      for (const name of ['te', 'x-hop', 'expect']) expect(headers[name]).toBeUndefined()
      // A forged marker on a placed request is replaced, not kept beside ours.
      await send(READ, { headers: { [MARK]: 'forged' } })
      expect(home.seen[0]!.headers[MARK]).toBe('sync-router')
    })

    it('finds the parent of a merge in memory, then in SQL, and never filters the draft', async () => {
      const merge = (draft: string) => sendJson(`/api/landscapes/L1/drafts/${draft}/merge`, {})
      const sql = vi.fn<typeof readParent>(async () => ({ kind: 'workspace', workspace: { landscapeId: 'L1', versionId: 'V1' } }))
      readParent = sql
      parents.set('L1/D1', 'V1')
      expect((await merge('D1')).body).toBe('home')
      expect(sql).not.toHaveBeenCalled()
      // Already merged: not in the directory, and merging it again answers 200.
      expect((await merge('D9')).body).toBe('home')
      expect(sql).toHaveBeenCalledWith(null, 'L1', 'D9')
      expect(home.seen.every((seen) => seen.headers[MARK] !== undefined)).toBe(true)
      expect((await sendJson('/api/ai/tools/merge_draft', { landscapeId: 'L1', input: { draftId: 'D1' } })).body).toBe('home')
      // The rule bears on the PARENT: gone, the cell answers, unmarked.
      parents.set('L1/D2', 'gone')
      for (const [draft, placement] of [['D2', null], ['D3', { kind: 'no-such-draft' }], ['D4', { kind: 'unplaceable', reason: 'no-parent' }]] as const) {
        if (placement) readParent = async () => placement
        pool.seen.length = 0
        expect((await merge(draft)).body).toBe('pool')
        expect(pool.seen[0]!.headers[MARK]).toBeUndefined()
      }
    })

    it('leaves to the cell a body it cannot read, bytes unchanged', async () => {
      const path = '/api/platform/reference-integrity/repair'
      const good = JSON.stringify({ landscapeId: 'L1', versionId: 'V1', apply: true })
      for (const [headers, body] of [
        [JSON_TYPE, '{"landscapeId":'], [{ ...JSON_TYPE, 'content-encoding': 'gzip' }, good], [{ 'content-type': 'text/plain' }, good],
        [{ 'content-type': 'application/json; charset=utf-16' }, good],
      ] as const) {
        pool.seen.length = 0
        expect((await send(path, { method: 'POST', headers, body })).body).toBe('pool')
        expect(pool.seen[0]).toMatchObject({ body })
        expect(pool.seen[0]!.headers[MARK]).toBeUndefined()
      }
      expect((await send(path, { method: 'POST', headers: { 'content-type': 'application/json; charset="UTF-8"', 'content-encoding': 'identity' }, body: good })).body).toBe('home')
    })

    it('passes status, repeated headers, HEAD and 304 through', async () => {
      const special = await httpCell((seen, response) => {
        if (seen.method === 'HEAD') { response.writeHead(200, { 'content-length': '12', etag: '"e"' }).end(); return }
        response.writeHead(seen.headers['if-none-match'] ? 304 : 418, 'Teapot', { 'set-cookie': ['a=1', 'b=2'], etag: '"e"', connection: 'x-internal', 'x-internal': '1' }).end()
      })
      own(0, special)
      const answer = await send(READ)
      expect(answer).toMatchObject({ status: 418, headers: { 'set-cookie': ['a=1', 'b=2'], etag: '"e"' } })
      expect(answer.headers['x-internal']).toBeUndefined()
      expect(await send(READ, { method: 'HEAD' })).toMatchObject({ status: 200, body: '', cut: false, headers: { 'content-length': '12' } })
      expect(await send(READ, { headers: { 'if-none-match': '"e"' } })).toMatchObject({ status: 304, cut: false })
    })
  })

  describe('bodies are framed and streamed', () => {
    it('never sends a body unframed: one request in, one request seen', async () => {
      // A parser that only counts request lines: a smuggled second request shows.
      let bytes = ''
      const cell = await rawCell((socket, data) => {
        bytes += data
        if (/\r\n0\r\n\r\n$|SMUGGLED[^]*$/.test(bytes) || (/content-length/i.test(bytes) && bytes.includes('END'))) socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n')
      })
      own(0, cell); poolUrls = [cell.url]
      await start()
      const smuggled = 'GET /SMUGGLED HTTP/1.1\r\nHost: h\r\n\r\n'
      for (const method of ['DELETE', 'GET', 'POST']) {
        bytes = ''
        const { request, answer } = open('/api/themes/x', { method, headers: { 'transfer-encoding': 'chunked' } })
        request.write(smuggled); request.end()
        await answer
        expect(bytes.toLowerCase()).toContain('transfer-encoding: chunked')
        expect(bytes).toContain(`${smuggled.length.toString(16)}\r\n${smuggled}`)
      }
      bytes = ''
      const { request, answer } = open('/api/themes/x', { method: 'DELETE', headers: { 'content-length': '3', connection: 'close, content-length' } })
      request.end('END')
      await answer
      expect(bytes.toLowerCase()).toContain('content-length: 3')
    })

    it('frames a POST without a body as an empty one, and refuses a coding it does not read', async () => {
      const cell = await httpCell()
      own(0, cell); poolUrls = [cell.url]
      await start()
      const socket = net.connect(routerPort, '127.0.0.1')
      let got = ''
      socket.on('data', (chunk) => { got += String(chunk) })
      socket.write('POST /api/themes HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n')
      await new Promise((done) => socket.on('close', done))
      expect(got).toContain('200 OK')
      expect(cell.seen[0]!.headers).toMatchObject({ 'content-length': '0' })
      expect(cell.seen[0]!.headers['transfer-encoding']).toBeUndefined()
      expect((await send('/api/themes', { method: 'POST', headers: { 'transfer-encoding': 'gzip, chunked' }, body: 'x' })).status).toBe(501)
      expect(cell.seen).toHaveLength(1)
    })

    it('streams an upload: the cell has the first part before the client sends the last', async () => {
      const first = deferred<string>()
      const server = http.createServer((request, response) => {
        let body = ''
        request.on('data', (chunk) => { body += String(chunk); first.resolve(body) })
        request.on('end', () => response.end(body))
      })
      const cell = await serve(server)
      poolUrls = [cell.url]
      await start()
      const { request, answer } = open('/api/platform/technologies/drafts', { method: 'POST', headers: { 'content-type': 'application/octet-stream' } })
      request.write('first-')
      expect(await first.promise).toBe('first-')
      request.end('last')
      expect((await answer).body).toBe('first-last')
    })

    it('holds back a client faster than its cell, and a cell faster than its client', async () => {
      const total = 48 * 1_048_576
      const chunk = Buffer.alloc(1_048_576)
      const cell = await serve(http.createServer((request, response) => {
        if (request.method === 'GET') {
          let written = 0
          const more = () => {
            while (written < total) { written += chunk.length; produced = written; if (!response.write(chunk)) { response.once('drain', more); return } }
            response.end()
          }
          more()
        } else unread = request.socket
      }))
      let produced = 0
      let unread: Socket | undefined
      own(0, cell); poolUrls = [cell.url]
      await start({ headersMs: 1_500 })
      const upload = open('/api/themes', { method: 'POST' })
      let sent = 0
      const push = () => { while (sent < total) { sent += chunk.length; if (!upload.request.write(chunk)) { upload.request.once('drain', push); return } } }
      push()
      const download = http.request({ host: '127.0.0.1', port: routerPort, agent: false, path: READ })
      const response = await new Promise<IncomingMessage>((done) => { download.on('response', done); download.end() })
      await sleep(400) // nobody reads
      expect(sent).toBeLessThan(total / 2)
      expect(produced).toBeLessThan(total / 2)
      let received = 0
      response.on('data', (part: Buffer) => { received += part.length })
      await new Promise((done) => response.on('end', done))
      expect(received).toBe(total)
      expect((await upload.answer).status).toBe(504)
      await vi.waitFor(() => expect(handler.snapshot().waitingHeaders).toEqual({}))
      // It never reads, so it never sees the connection close.
      unread!.destroy()
    })

    it('pushes response headers before the first byte of the body', async () => {
      const cell = await httpCell((_seen, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.flushHeaders()
      })
      own(0, cell)
      await start()
      const { request } = open('/api/model/cache/events?landscapeId=L1&versionId=V1')
      const status = new Promise((done) => request.on('response', (response) => done(response.statusCode)))
      request.end()
      expect(await Promise.race([status, sleep(500).then(() => 'withheld')])).toBe(200)
      // An established stream holds no permit, and no header deadline ends it.
      expect(handler.snapshot()).toMatchObject({ exchanges: 1, waitingHeaders: {} })
      await sleep(LIMITS.headersMs + 100)
      expect(handler.snapshot().exchanges).toBe(1)
      request.destroy()
    })
  })

  describe('one wait at a time', () => {
    const REPAIR = '/api/platform/reference-integrity/repair'

    it('body read: too large, too slow, and a client that leaves', async () => {
      const cell = await httpCell()
      own(0, cell); poolUrls = [cell.url]
      await start()
      const declared = await send(REPAIR, { method: 'POST', headers: JSON_TYPE, body: Buffer.alloc(LIMITS.bodyBytes + 1, 'x') })
      expect(declared).toMatchObject({ status: 413 })
      expect(declared.json()).toMatchObject({ retryable: false })
      const chunked = open(REPAIR, { method: 'POST', headers: { ...JSON_TYPE, 'transfer-encoding': 'chunked' } })
      chunked.request.write(Buffer.alloc(LIMITS.bodyBytes)); chunked.request.write('xx')
      expect((await chunked.answer).status).toBe(413)
      const slow = open(REPAIR, { method: 'POST', headers: { ...JSON_TYPE, 'content-length': '100' } })
      slow.request.write('{')
      expect((await slow.answer).status).toBe(408)
      const gone = open(REPAIR, { method: 'POST', headers: { ...JSON_TYPE, 'content-length': '100' } })
      gone.request.write('{')
      await vi.waitFor(() => expect(handler.snapshot().exchanges).toBe(1))
      gone.request.destroy()
      await idle()
      expect(cell.connections).toBe(0)
      // The bound itself passes.
      expect((await send(REPAIR, { method: 'POST', headers: JSON_TYPE, body: JSON.stringify('x'.repeat(LIMITS.bodyBytes - 2)) })).status).toBe(200)
    })

    it('directory: not loaded, failing, too slow', async () => {
      const cell = await httpCell()
      own(0, cell); poolUrls = [cell.url]
      await start()
      for (const failure of [() => { throw new WorkspaceDirectoryLoadingError() }, async () => { throw new Error('read failed') }, never]) {
        resolve = failure
        const answer = await send(READ)
        expect(answer).toMatchObject({ status: 503, headers: { 'retry-after': '1' } })
        expect(answer.json()).toMatchObject({ retryable: true })
        await idle()
      }
      expect(cell.connections).toBe(0)
      // A mixed request needs no owner: any cell serves it.
      expect((await sendJson('/api/ai/chat', { landscapeId: 'L1', versionId: 'V1' })).status).toBe(200)
      // Nor does a global one.
      expect((await send('/api/themes')).status).toBe(200)
    })

    it('draft parent: 503 at the deadline, the place back only when the SQL ends, a limit across drafts', async () => {
      const cell = await httpCell()
      own(0, cell); poolUrls = [cell.url]
      await start()
      const sql = deferred<MergeParentPlacement>()
      const calls = vi.fn(() => sql.promise)
      readParent = calls
      const merge = (draft: string) => sendJson(`/api/landscapes/L1/drafts/${draft}/merge`, {})
      const answers = await Promise.all([merge('A'), merge('A'), merge('B')])
      expect(answers.map((answer) => answer.status)).toEqual([503, 503, 503])
      expect(calls, 'one read in flight per draft').toHaveBeenCalledTimes(2)
      await idle()
      expect(lookup.running, 'the SQL still runs').toBe(2)
      const refusedAt = performance.now()
      expect((await merge('C')).status).toBe(503)
      expect(performance.now() - refusedAt).toBeLessThan(LIMITS.placeMs)
      expect(calls).toHaveBeenCalledTimes(2)
      sql.reject(new Error('timeout'))
      await vi.waitFor(() => expect(lookup.running).toBe(0))
      readParent = async () => ({ kind: 'workspace', workspace: { landscapeId: 'L1', versionId: 'V1' } })
      expect((await merge('C')).status).toBe(200)
      expect(lookup.running).toBe(0)
    })

    it('a read that fails after its request is over does not end the process', async () => {
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      closers.push(() => { process.off('unhandledRejection', unhandled) })
      const cell = await httpCell()
      own(0, cell)
      await start({ placeMs: 40 })
      const late = deferred<WorkspaceKey | null>()
      resolve = () => late.promise
      expect((await send(READ)).status).toBe(503)
      late.reject(new Error('late'))
      // The client leaves between the end of its body and the first wait.
      const owners = deferred<SyncCellOwnerRoute | null>()
      resolve = async () => { throw new Error('at once') }
      const gone = open(READ); gone.request.end(); gone.request.destroy()
      owners.resolve(null)
      await sleep(50)
      expect(unhandled).not.toHaveBeenCalled()
    })

    it('owner: absent, Redis failing, Redis silent', async () => {
      await start()
      mapFresh = false
      for (const failure of [async () => null, async () => { throw new Error('redis') }, never]) {
        freshOwner = failure
        const answer = await send(PLACED_WRITE, { method: 'POST' })
        expect(answer).toMatchObject({ status: 503, headers: { 'retry-after': '1' } })
        expect(answer.json()).toMatchObject({ retryable: true })
      }
    })

    it.each(['body', 'directory', 'draft-parent', 'owner'])('client gone, then router stopped, while waiting for the %s', async (stage) => {
      const cell = await httpCell()
      if (stage !== 'owner') own(0, cell)
      poolUrls = [cell.url]
      await start({ bodyMs: 60_000, placeMs: 60_000 })
      if (stage === 'directory') resolve = never
      if (stage === 'draft-parent') { const sql = deferred<MergeParentPlacement>(); readParent = () => sql.promise; closers.push(() => sql.resolve({ kind: 'no-such-draft' })) }
      if (stage === 'owner') { mapFresh = false; freshOwner = never }
      const begin = () => {
        if (stage === 'body') { const call = open(REPAIR, { method: 'POST', headers: { ...JSON_TYPE, 'content-length': '100' } }); call.request.write('{'); return call }
        const call = open(stage === 'draft-parent' ? '/api/landscapes/L1/drafts/X/merge' : PLACED_WRITE, { method: 'POST', headers: { connection: 'keep-alive' } })
        call.request.end()
        return call
      }
      const gone = begin()
      await vi.waitFor(() => expect(handler.snapshot().exchanges).toBe(1))
      gone.request.destroy()
      await idle()
      const left = begin()
      await vi.waitFor(() => expect(handler.snapshot().exchanges).toBe(1))
      const stopped = handler.stop()
      let joined = false
      void stopped.then(() => { joined = true })
      expect((await left.answer)).toMatchObject({ status: 503, headers: { connection: 'close' } })
      // The pool is ended next: a statement still running must be waited for.
      if (stage === 'draft-parent') { await sleep(20); expect(joined).toBe(false) }
      for (const close of closers.splice(0)) await close()
      await stopped
      expect((await send('/api/themes')).status).toBe(503)
      expect(cell.connections).toBe(0)
    })

    it('connection refused or never completed: a second cell, any method, the upload intact', async () => {
      const silent = await rawCell(() => {}, 'https') // TCP accepts, TLS never ends
      const good = await httpCell((seen, response) => response.end(seen.body))
      await start()
      for (const first of [{ url: await deadUrl() }, silent, { url: 'not a url' }]) {
        sampled.set(0, owner(first)); redis.set(0, owner(good))
        good.seen.length = 0
        expect(await send(PLACED_WRITE, { method: 'POST', headers: JSON_TYPE, body: '{"label":"x"}' })).toMatchObject({ status: 200, body: '{"label":"x"}' })
        expect(good.seen).toHaveLength(1)
        await idle()
      }
      // The same cell, even with a new token, is not a second destination.
      const dead = { url: await deadUrl() }
      sampled.set(0, owner(dead)); redis.set(0, owner(dead, 0, dead.url, '2'))
      const answer = await send(PLACED_WRITE, { method: 'POST' })
      expect(answer).toMatchObject({ status: 503, headers: { 'retry-after': '1' } })
      expect(answer.json()).toEqual({ error: 'workspace owner unavailable', retryable: true })
    })

    it('one second try, not two, and none after the retry window', async () => {
      const other = { url: await deadUrl() }
      sampled.set(0, owner({ url: await deadUrl() })); redis.set(0, owner(other))
      const fresh = vi.fn(async () => owner(other))
      freshOwner = fresh
      await start()
      expect((await send(READ)).status).toBe(503)
      expect(fresh).toHaveBeenCalledTimes(1)
      await handler.stop(); router.close()
      const good = await httpCell()
      redis.set(0, owner(good)); freshOwner = async () => owner(good)
      await start({ retryWindowMs: 0 })
      expect((await send(READ)).status).toBe(503)
      expect(good.connections).toBe(0)
    })

    it('client gone while connecting, sending, waiting for headers and receiving the body', async () => {
      const silentTls = await rawCell(() => {}, 'https')
      const mute = await rawCell(() => {})
      const endless = await httpCell((_seen, response) => { response.write('part') })
      await start({ connectMs: 60_000, headersMs: 60_000 })
      for (const [cell, path, method] of [[silentTls, READ, 'GET'], [mute, READ, 'GET'], [mute, PLACED_WRITE, 'POST'], [endless, READ, 'GET']] as const) {
        own(0, cell)
        const call = open(path, { method })
        const flowing = new Promise((done) => call.request.on('response', (response) => response.once('data', done)))
        if (method === 'POST') call.request.write('unfinished'); else call.request.end()
        await vi.waitFor(() => expect(cell.sockets.size).toBe(1))
        if (cell === endless) await flowing
        call.request.destroy()
        await idle()
      }
    })

    it('headers that never come: a read may be retried, a write is unknown', async () => {
      const mute = await httpCell(() => {})
      own(0, mute); poolUrls = [mute.url]
      await start({ headersMs: 300 })
      const read = await send(READ)
      expect(read.status).toBe(503)
      expect(read.json()).toMatchObject({ retryable: true })
      for (const [path, method] of [[PLACED_WRITE, 'POST'], [CHANGES, 'GET'], ['/api/shares/token', 'GET'], ['/api/nope', 'GET']] as const) {
        const answer = await send(path, { method })
        expect([path, answer.status]).toEqual([path, 504])
        expect(answer.json()).toMatchObject({ retryable: false, outcome: 'unknown' })
        expect(answer.headers['retry-after']).toBeUndefined()
      }
      expect(mute.seen).toHaveLength(5)
      expect(JSON.stringify(logged)).toContain('/api/shares/:token')
    })

    it('the deadline runs from arrival, the second try included', async () => {
      const slowRefusal = await httpCell((_seen, response) => { setTimeout(() => response.writeHead(503, { [ROUTE]: 'refused' }).end(), 300) })
      const mute = await httpCell(() => {})
      sampled.set(0, owner(slowRefusal)); redis.set(0, owner(mute))
      await start({ headersMs: 500 })
      const startedAt = performance.now()
      expect((await send(READ)).status).toBe(503)
      expect(mute.seen).toHaveLength(1)
      expect(performance.now() - startedAt).toBeLessThan(750)
    })

    it('gives /mcp its own header deadline', async () => {
      const slow = await httpCell((_seen, response) => { setTimeout(() => response.end('late'), 500) })
      poolUrls = [slow.url]
      await start({ headersMs: 200 })
      expect((await sendJson('/mcp', { method: 'tools/list' })).body).toBe('late')
      expect((await send('/api/themes')).status).toBe(503)
    })

    it('a cut after sending is never replayed: once executed, once only', async () => {
      const cutting = await httpCell((_seen, response) => { response.socket!.destroy() })
      const other = await httpCell()
      sampled.set(0, owner(cutting)); redis.set(0, owner(other)); poolUrls = [cutting.url, other.url]
      await start()
      const write = await sendJson(PLACED_WRITE, { label: 'x' })
      expect(write.status).toBe(502)
      expect(write.json()).toMatchObject({ retryable: false, outcome: 'unknown' })
      const memory = await sendJson(REPAIR, { landscapeId: 'L1', versionId: 'V1', apply: true })
      expect(memory.status).toBe(502)
      const read = await send(READ)
      expect(read.status).toBe(503)
      expect(read.json()).toMatchObject({ retryable: true })
      expect(cutting.seen).toHaveLength(3)
      expect(other.seen).toHaveLength(0)
    })

    it('a success is an answer, whatever else it says', async () => {
      const odd = await httpCell((_seen, response) => response.writeHead(200, { [ROUTE]: 'refused' }).end('done'))
      const other = await httpCell()
      sampled.set(0, owner(odd)); redis.set(0, owner(other))
      await start()
      expect(await sendJson(PLACED_WRITE, { label: 'x' })).toMatchObject({ status: 200, body: 'done' })
      expect(other.connections).toBe(0)
    })

    it('a 5xx is an answer, not a reason to try again', async () => {
      const failing = await httpCell((_seen, response) => response.writeHead(503, JSON_TYPE).end('{"error":"mine"}'))
      const other = await httpCell()
      sampled.set(0, owner(failing)); redis.set(0, owner(other))
      await start()
      expect(await send(READ)).toMatchObject({ status: 503, body: '{"error":"mine"}' })
      expect(other.connections).toBe(0)
    })

    it('a truncated response is cut, never ended cleanly', async () => {
      await start()
      for (const head of ['HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n']) {
        const cell = await rawCell((socket) => { socket.write(head); setTimeout(() => socket.destroy(), 30) })
        own(0, cell)
        expect(await send(READ)).toMatchObject({ status: 200, body: 'abc', cut: true })
      }
    })

    it('a response sent before the upload ends reaches the client whole', async () => {
      const early = await rawCell((socket) => {
        if (socket.writableEnded) return
        socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 6\r\n\r\ndenied')
        setTimeout(() => socket.destroy(), 20)
      })
      poolUrls = [early.url]
      await start()
      for (let round = 0; round < 5; round += 1) {
        const { request, answer } = open('/api/themes', { method: 'POST' })
        request.on('error', () => {})
        for (let part = 0; part < 20; part += 1) request.write(Buffer.alloc(65_536))
        expect(await answer).toMatchObject({ status: 401, body: 'denied', cut: false })
        request.destroy()
      }
    })

    it('so it does from a cell that answers without reading, however many ask at once', async () => {
      const early = await serve(http.createServer((request, response) => {
        request.on('error', () => {})
        response.writeHead(401, { 'content-length': '6' }).end('denied')
      }))
      poolUrls = [early.url]
      await start({ waitingPerCell: 256 })
      const statuses: unknown[] = []
      for (let round = 0; round < 20; round += 1) {
        statuses.push(...await Promise.all(Array.from({ length: 10 }, () => send('/api/themes', { method: 'POST', body: Buffer.alloc(1_300_000) })
          .then((answer) => answer.body, (error: NodeJS.ErrnoException) => error.code))))
      }
      expect(statuses).toEqual(statuses.map(() => 'denied'))
    })

    it('leaves the connection usable after such a response', async () => {
      const early = await rawCell((socket, data) => {
        if (data.startsWith('GET')) socket.end('HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nnext')
        else if (data.startsWith('POST')) socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 6\r\n\r\ndenied')
      })
      poolUrls = [early.url]
      await start()
      let connections = 0
      router.on('connection', () => { connections += 1 })
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
      closers.push(() => agent.destroy())
      const ask = (method: string, body?: Buffer) => new Promise<number>((done, fail) => {
        const request = http.request({ host: '127.0.0.1', port: routerPort, agent, path: '/api/themes', method }, (response) => {
          response.resume().on('end', () => done(response.statusCode!))
        })
        request.setTimeout(1_500, () => request.destroy(new Error('no answer')))
        request.on('error', fail)
        request.end(body)
      })
      expect(await ask('POST', Buffer.alloc(900_000))).toBe(401)
      expect(await ask('GET')).toBe(200)
      expect(connections).toBe(1)
    })

    it('a refusal reaches a client that is still sending, one that closes its connection included', async () => {
      await start()
      const outcomes: unknown[] = []
      for (let round = 0; round < 40; round += 1) {
        const answer = await send('/api/themes', { method: 'POST', body: Buffer.alloc(900_000), headers: { connection: round % 2 ? 'close' : 'keep-alive' } })
          .catch((error: NodeJS.ErrnoException) => ({ status: error.code, body: '' }))
        outcomes.push([answer.status, answer.body.includes('"retryable":true')])
      }
      expect(outcomes).toEqual(outcomes.map(() => [503, true]))
    })

    /** An upload that stays unfinished on a connection the client keeps. */
    const unfinished = () => {
      const socket = net.connect(routerPort, '127.0.0.1')
      const client = { socket, got: '' }
      socket.on('error', () => {})
      socket.on('data', (chunk) => { client.got += String(chunk) })
      socket.write('POST /api/themes HTTP/1.1\r\nHost: h\r\nContent-Length: 100\r\n\r\nx')
      closers.push(() => { socket.destroy() })
      return client
    }

    it('does not wait forever for the end of an upload it has refused', async () => {
      await start({ lingerMs: 50 })
      const client = unfinished()
      await vi.waitFor(() => expect(client.got).toContain('503'), { timeout: 2_000, interval: 5 })
      await idle()
      expect(client.socket.destroyed).toBe(false)
    })

    it('stopped while it waits for that end, it still ends the answer cleanly', async () => {
      const cell = await rawCell((socket) => socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n'))
      poolUrls = [cell.url]
      await start({ lingerMs: 60_000 })
      const client = unfinished()
      await vi.waitFor(() => expect(client.got).toContain('abc'), { timeout: 2_000, interval: 5 })
      await sleep(50)
      expect(handler.snapshot().exchanges).toBe(1)
      await handler.stop()
      await vi.waitFor(() => expect(client.got.endsWith('0\r\n\r\n')).toBe(true), { timeout: 1_000, interval: 5 })
    })

    it('drained while it waits for that end, it goes on waiting', async () => {
      const cell = await rawCell((socket) => socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n'))
      poolUrls = [cell.url]
      await start({ lingerMs: 60_000 })
      const client = unfinished()
      await vi.waitFor(() => expect(client.got).toContain('abc'), { timeout: 2_000, interval: 5 })
      await sleep(50)
      handler.drain()
      await sleep(50)
      expect(handler.snapshot().exchanges).toBe(1)
      expect(client.got.endsWith('0\r\n\r\n')).toBe(false)
      await handler.stop()
    })

    it('leaves the connection usable after a stream it ends, whatever its request still sends', async () => {
      let unread: IncomingMessage | undefined
      const cell = await serve(http.createServer((request, response) => {
        request.on('error', () => {})
        if (request.url === '/api/themes') { response.end('next'); return }
        unread = request
        response.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders()
      }))
      own(0, cell); poolUrls = [cell.url]
      await start()
      const socket = net.connect(routerPort, '127.0.0.1')
      closers.push(() => { socket.destroy() })
      let got = ''
      socket.on('error', () => {})
      socket.on('data', (chunk) => { got += String(chunk) })
      const size = 8 * 1_048_576
      socket.write(`GET /api/model/cache/events?landscapeId=L1&versionId=V1 HTTP/1.1\r\nHost: h\r\nContent-Length: ${size}\r\n\r\n`)
      await vi.waitFor(() => expect(handler.snapshot().watched).toBe(1), { timeout: 2_000, interval: 5 })
      socket.write(Buffer.alloc(size))
      await sleep(50)
      own(0, await httpCell())
      await vi.waitFor(() => expect(got).toContain('0\r\n\r\n'), { timeout: 2_000, interval: 5 })
      socket.write('GET /api/themes HTTP/1.1\r\nHost: h\r\n\r\n')
      await vi.waitFor(() => expect(got).toContain('next'), { timeout: 2_000, interval: 5 })
      // A cell that reads nothing cannot see that its connection was closed.
      unread!.resume()
    })

    it('leaves nothing on a connection that is used again', async () => {
      const cell = await httpCell()
      poolUrls = [cell.url]
      await start()
      const sockets = new Set<Socket>()
      router.on('connection', (socket) => sockets.add(socket))
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
      closers.push(() => agent.destroy())
      const counts: number[] = []
      for (let round = 0; round < 5; round += 1) {
        await new Promise<void>((done, fail) => {
          http.get({ host: '127.0.0.1', port: routerPort, agent, path: '/api/themes' }, (response) => { response.resume().on('end', done) }).on('error', fail)
        })
        await idle()
        counts.push([...sockets][0]!.listenerCount('close'))
      }
      expect(sockets.size).toBe(1)
      expect(new Set(counts).size).toBe(1)
      expect(cell.connections, 'a connection of its own for each request').toBe(5)
    })

    it('answers 502, and does not throw out of its event, when the cell sends a status line Node refuses', async () => {
      const cell = await rawCell((socket) => socket.end('HTTP/1.1 200 O\u0001K\r\nContent-Length: 2\r\n\r\nok'))
      own(0, cell)
      await start()
      expect((await sendJson(PLACED_WRITE, { label: 'x' })).status).toBe(502)
    })

    it('frees a request that was queued behind another on its connection when the client leaves', async () => {
      const cell = await httpCell((seen, response) => {
        if (seen.url.includes('events')) response.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders()
      })
      own(0, cell)
      await start({ headersMs: 60_000 })
      const socket = net.connect(routerPort, '127.0.0.1')
      socket.on('error', () => {})
      socket.write(`GET ${READ} HTTP/1.1\r\nHost: h\r\n\r\nGET /api/model/cache/events?landscapeId=L1&versionId=V1 HTTP/1.1\r\nHost: h\r\n\r\n`)
      await vi.waitFor(() => expect(cell.seen).toHaveLength(2), { timeout: 2_000, interval: 5 })
      await sleep(30)
      socket.destroy()
      await idle()
    })

    it('stops following a stream it has ended, even if its client reads no more', async () => {
      const cell = await httpCell((_seen, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(Buffer.alloc(20 * 1_048_576, 'a'))
      })
      own(0, cell)
      await start()
      const socket = net.connect(routerPort, '127.0.0.1')
      socket.on('error', () => {})
      socket.pause()
      socket.write('GET /api/model/cache/events?landscapeId=L1&versionId=V1 HTTP/1.1\r\nHost: h\r\n\r\n')
      await vi.waitFor(() => expect(handler.snapshot().watched).toBe(1), { timeout: 2_000, interval: 5 })
      await sleep(100)
      const other = await httpCell()
      own(0, other)
      await vi.waitFor(() => expect(handler.snapshot()).toMatchObject({ exchanges: 1, watched: 0 }), { timeout: 2_000, interval: 5 })
      socket.destroy()
    })

    it('a client slower than its cell still gets everything', async () => {
      const body = 'x'.repeat(6 * 1_048_576)
      const cell = await httpCell((_seen, response) => response.end(body))
      own(0, cell)
      await start()
      const request = http.request({ host: '127.0.0.1', port: routerPort, agent: false, path: READ })
      const response = await new Promise<IncomingMessage>((done) => { request.on('response', done); request.end() })
      await sleep(200)
      let size = 0
      for await (const chunk of response) size += (chunk as Buffer).length
      expect(size).toBe(body.length)
    })

    it('answers 400, not a crash, to what node:http refuses to send', async () => {
      const cell = await httpCell()
      poolUrls = [cell.url]
      await start()
      const spy = vi.spyOn(http, 'request').mockImplementationOnce(() => { throw new TypeError('ERR_UNESCAPED_CHARACTERS') })
      const socket = net.connect(routerPort, '127.0.0.1')
      let got = ''
      socket.on('data', (chunk) => { got += String(chunk) })
      socket.write('GET /api/themes HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n')
      await new Promise((done) => socket.on('close', done))
      spy.mockRestore()
      expect(got).toContain('400 Bad Request')
      expect(handler.snapshot().waitingHeaders).toEqual({})
    })
  })

  describe('which cell, and at which address', () => {
    const PROCESS = '/api/platform/sync-cell'
    const say = (name: string) => httpCell((_seen, response) => { response.end(name) })

    it('a route that describes a process goes to the first healthy cell, not in turn, then to the next', async () => {
      const [a, b] = [await say('a'), await say('b')]
      poolUrls = [a.url, b.url]
      await start()
      const bodies = async (path: string) => {
        const said: string[] = []
        for (let count = 0; count < 4; count += 1) said.push((await send(path)).body)
        return said.sort()
      }
      expect(await bodies(PROCESS)).toEqual(['a', 'a', 'a', 'a'])
      expect(await bodies('/api/themes')).toEqual(['a', 'a', 'b', 'b'])
      poolUrls = [await deadUrl(), b.url]
      expect((await send(PROCESS)).body).toBe('b')
    })

    it('?cell= asks that cell, as the client wrote it, and no other', async () => {
      const [a, b] = [await say('a'), await say('b')]
      const dead = await deadUrl()
      poolUrls = [a.url]
      named = new Map([['a', { url: a.url }], ['b', { url: b.url }], ['dead', { url: dead }], ['stranger', { url: null }]])
      await start()
      expect((await send(`${PROCESS}?cell=b&x=1`)).body).toBe('b')
      expect(b.seen[0]).toMatchObject({ url: `${PROCESS}?cell=b&x=1` })
      expect(b.seen[0]!.headers[MARK]).toBeUndefined()
      expect((await sendJson('/api/platform/automerge-residency/collect?cell=b', { x: 1 })).body).toBe('b')
      expect(b.seen[1]!.body).toBe('{"x":1}')
      for (const cell of ['dead', 'stranger']) {
        const answer = await send(`${PROCESS}?cell=${cell}`)
        expect([cell, answer.status, answer.headers['retry-after'], answer.json()]).toEqual([cell, 503, '1', { error: 'cell unavailable', retryable: true }])
      }
      for (const query of ['cell=c', 'cell=', 'cell=a&cell=b', `cell=${encodeURIComponent(b.url)}`]) {
        const answer = await send(`${PROCESS}?${query}`)
        expect([query, answer.status, answer.json()]).toEqual([query, 400, { error: 'unknown cell', retryable: false }])
      }
      expect(a.seen).toEqual([])
      // Only where the answer describes a process.
      expect((await send('/api/themes?cell=c')).body).toBe('a')
    })

    it('a named cell that is frozen gives a read back once its probes say so', async () => {
      const frozen = await httpCell(() => {})
      named = new Map([['frozen', { url: frozen.url }]])
      await start({ headersMs: 5_000 })
      const answer = send(`${PROCESS}?cell=frozen`)
      await waiting(frozen, 1)
      probes.set(frozen.url, 3)
      expect((await answer).status).toBe(503)
    })

    it('says which address gave no connection, and only that', async () => {
      const [cutting, silent, cell] = [await rawCell((socket) => socket.destroy()), await httpCell(() => {}), await say('cell')]
      const dead = await deadUrl()
      await start()
      sampled.set(0, owner({ url: dead })); redis.set(0, owner(cell))
      expect((await send(READ)).body).toBe('cell')
      expect(unreached).toEqual([dead])
      own(0, cutting)
      await send(READ)
      own(0, silent)
      const { request } = open(READ)
      request.on('error', () => {})
      request.end()
      await waiting(silent, 1)
      request.destroy()
      await idle()
      expect(unreached).toEqual([dead])
    })

    it('a stall of the ROUTER is not blamed on the cell: the connection was made meanwhile', async () => {
      // Longer than the extra time given to the connection: once made, it is left alone.
      const cell = await httpCell((_seen, response) => { setTimeout(() => response.end('cell'), 800) })
      // The connection is asked for, then the router's loop is blocked past `connectMs`.
      lookupFor = () => (_host, options, done) => {
        if (options.all) done(null, [{ address: '127.0.0.1', family: 4 }])
        else done(null, '127.0.0.1', 4)
        process.nextTick(() => block(LIMITS.connectMs * 2))
      }
      await start({ headersMs: 5_000 })
      own(0, { url: cell.url.replace('127.0.0.1', 'stalled.cell') })
      expect(await send(READ)).toMatchObject({ status: 200, body: 'cell' })
      expect(unreached).toEqual([])
    })

    it('after such a stall, an address that gives no connection is still found', async () => {
      const cell = await say('cell')
      // A name that never resolves gives no connection, like an address that drops packets.
      lookupFor = (url) => url.includes('lost.cell') ? () => { setImmediate(() => block(LIMITS.connectMs * 2)) } : undefined
      await start({ headersMs: 3_000 })
      const lost = cell.url.replace('127.0.0.1', 'lost.cell')
      sampled.set(0, owner({ url: lost })); redis.set(0, owner(cell))
      const from = performance.now()
      expect((await send(READ)).body).toBe('cell')
      expect(performance.now() - from).toBeLessThan(LIMITS.connectMs * 2 + 1_000)
      expect(unreached).toEqual([lost])
    })

    it('a client that leaves before the connection says nothing about the cell', async () => {
      const cell = await say('cell')
      let asked = 0
      lookupFor = () => () => { asked += 1 }
      await start()
      own(0, { url: cell.url.replace('127.0.0.1', 'slow.cell') })
      const { request } = open(READ)
      request.on('error', () => {})
      request.end()
      await vi.waitFor(() => expect(asked).toBe(1))
      request.destroy()
      await idle()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unreached).toEqual([])
    })

    it('connects where the pool says, keeps the name, and sends nothing to a name that is gone', async () => {
      const cell = await say('cell')
      const port = new URL(cell.url).port
      const asked: string[] = []
      lookupFor = (url) => (hostname, options, done) => {
        asked.push(`${url} ${hostname}`)
        if (hostname === 'gone.cell') setTimeout(() => done(Object.assign(new Error('gone'), { code: 'ENOTFOUND' }), '', 0), 60)
        else if (options.all) done(null, [{ address: '127.0.0.1', family: 4 }])
        else done(null, '127.0.0.1', 4)
      }
      const [here, gone] = [`http://here.cell:${port}`, `http://gone.cell:${port}`]
      await start()
      own(0, { url: here })
      expect((await send(READ, { headers: { host: 'app.example' } })).body).toBe('cell')
      expect(cell.seen[0]!.headers.host).toBe('app.example')
      poolUrls = [gone, here]
      turn = 1
      // A write: nothing was sent, so another cell may have it.
      expect((await sendJson('/api/themes', { x: 1 })).body).toBe('cell')
      expect(asked).toEqual([`${here} here.cell`, `${gone} gone.cell`, `${here} here.cell`])
      expect(unreached).toEqual([gone])
      // Dated by the start of the attempt: the cell may have come back since.
      expect(triedFor[0]).toBeGreaterThan(50)
    })
  })

  describe('a refusal the cell signals', () => {
    it('is tried once on another owner, after reading placement and landscape again', async () => {
      const first = await refusing()
      const second = await httpCell((seen, response) => response.end(seen.body))
      sampled.set(0, owner(first)); redis.set(0, owner(second))
      await start()
      expect(await send(READ)).toMatchObject({ status: 200 })
      expect(refreshPlacement).toHaveBeenCalledTimes(1)
      expect(reread).toHaveBeenCalledWith('L1')
      expect(second.seen[0]!.headers[MARK]).toBeDefined()
      // A body kept in memory is sent again, whole.
      const body = { landscapeId: 'L1', versionId: 'V1', apply: true }
      expect((await sendJson(REPAIR_PATH, body)).json()).toEqual(body)
    })

    it('follows a default that moved to another partition', async () => {
      const first = await refusing()
      const second = await httpCell()
      own(0, first); own(1, second)
      reread.mockImplementation(async () => { routes.set('L1/current', { landscapeId: 'L1', versionId: 'V2' }) })
      await start()
      expect((await send('/api/model/lookup?landscapeId=L1&versionId=current')).status).toBe(200)
      expect(second.seen[0]!.url).toContain('versionId=current')
    })

    it('is not tried again with a streamed body, nor on the same cell', async () => {
      const first = await refusing()
      const second = await httpCell()
      sampled.set(0, owner(first)); redis.set(0, owner(second))
      await start()
      const streamed = await sendJson(PLACED_WRITE, { label: 'x' })
      expect(streamed).toMatchObject({ status: 503, headers: { 'retry-after': '1' } })
      expect(streamed.json()).toMatchObject({ retryable: true })
      expect(second.connections).toBe(0)
      redis.set(0, owner(first, 0, first.url, '2'))
      expect((await send(READ)).status).toBe(503)
      expect(first.seen).toHaveLength(2)
    })

    it('does not wait for a placement or a landscape that never comes', async () => {
      const first = await refusing()
      const second = await httpCell()
      sampled.set(0, owner(first)); redis.set(0, owner(second))
      refreshPlacement.mockImplementation(never); reread.mockImplementation(never)
      await start({ headersMs: 60_000 })
      expect((await send(READ)).status).toBe(200)
    })

    it('does not start a second try once the window has closed, even with an owner at last', async () => {
      const second = await httpCell()
      sampled.set(0, owner({ url: await deadUrl() })); redis.set(0, owner(second))
      freshOwner = async (partition) => { await sleep(200); return redis.get(partition) ?? null }
      await start({ retryWindowMs: 120 })
      expect((await send(READ)).status).toBe(503)
      expect(second.connections).toBe(0)
    })
  })

  describe('the limit per cell', () => {
    it('refuses past it at once, unsent, and gives places back', async () => {
      const mute = await httpCell(() => {})
      const other = await httpCell()
      own(0, mute); own(1, other)
      await start({ headersMs: 60_000 })
      const held = Array.from({ length: LIMITS.waitingPerCell }, () => { const call = open(READ); call.request.end(); return call })
      await waiting(mute, LIMITS.waitingPerCell)
      const answer = await send(PLACED_WRITE, { method: 'POST' })
      expect(answer).toMatchObject({ status: 503, headers: { 'retry-after': '1' } })
      expect(answer.json()).toMatchObject({ retryable: true })
      expect(mute.connections).toBe(LIMITS.waitingPerCell)
      // One frozen cell takes nothing from another.
      expect((await send('/api/model/lookup?landscapeId=L1&versionId=V2')).status).toBe(200)
      held[0]!.request.destroy()
      await waiting(mute, LIMITS.waitingPerCell - 1)
      for (const call of held) call.request.destroy()
    })

    it('sends a global request to another cell of the pool, and refuses when there is none', async () => {
      const mute = await httpCell(() => {})
      const other = await httpCell()
      poolUrls = [mute.url]
      await start({ headersMs: 60_000 })
      const held = Array.from({ length: LIMITS.waitingPerCell }, () => { const call = open('/api/themes'); call.request.end(); return call })
      await waiting(mute, LIMITS.waitingPerCell)
      expect((await send('/api/themes')).status).toBe(503)
      poolUrls = [mute.url, other.url]
      for (let round = 0; round < 4; round += 1) expect((await send('/api/themes')).status).toBe(200)
      for (const call of held) call.request.destroy()
      await idle()
      poolUrls = []
      expect((await send('/api/themes')).status).toBe(503)
    })
  })

  describe('leaving a cell that will not answer', () => {
    let mute: Cell
    let other: Cell
    beforeEach(async () => {
      mute = await httpCell(() => {})
      other = await httpCell()
      own(0, mute); poolUrls = [mute.url]
      await start({ headersMs: 60_000 })
    })
    const begin = async (path = READ, method = 'GET') => {
      const call = open(path, { method })
      call.request.end()
      await waiting(mute, 1)
      let settled = false
      void call.answer.then(() => { settled = true }, () => { settled = true })
      return { ...call, settled: () => settled }
    }

    it('a read leaves when another cell owns the workspace, or the workspace moved', async () => {
      const first = await begin()
      sampled.set(0, owner(other)); redis.set(0, owner(other))
      const answer = await first.answer
      expect(answer.status).toBe(503)
      expect(answer.json()).toMatchObject({ retryable: true })
      await idle()
      own(0, mute); own(1, other)
      const second = await begin()
      partitions.set('V1', 1)
      expect((await second.answer).status).toBe(503)
    })

    it('stays on anything weaker: an old map, a map Redis denies, an absence, a new token', async () => {
      const call = await begin()
      const changes = [
        () => { mapFresh = false; sampled.set(0, owner(other)); redis.set(0, owner(other)) },
        () => { mapFresh = true; redis.set(0, owner(mute)) },
        () => { sampled.delete(0); redis.delete(0) },
        () => { sampled.set(0, owner(mute, 0, mute.url, '9')); redis.set(0, owner(mute, 0, mute.url, '9')) },
        () => { freshOwner = async () => { throw new Error('redis') }; sampled.set(0, owner(other)) },
      ]
      for (const change of changes) { change(); await sleep(80); expect(call.settled()).toBe(false) }
      call.request.destroy()
    })

    it('an absence counts with one unanswered probe; three condemn the cell alone', async () => {
      const first = await begin()
      sampled.delete(0); redis.delete(0); probes.set(mute.url, 1)
      expect((await first.answer).status).toBe(503)
      await idle()
      own(0, mute)
      const owned = await begin()
      probes.set(mute.url, 2)
      await sleep(80)
      expect(owned.settled()).toBe(false)
      probes.set(mute.url, 3)
      expect((await owned.answer).status).toBe(503)
      await idle()
      probes.clear()
      const global = await begin('/api/themes')
      probes.set(mute.url, 3)
      expect((await global.answer).status).toBe(503)
    })

    it('a write, and a GET that is one, never leave', async () => {
      for (const [path, method] of [[PLACED_WRITE, 'POST'], [CHANGES, 'GET'], ['/api/shares/token', 'GET']] as const) {
        const call = await begin(path, method)
        sampled.set(0, owner(other)); redis.set(0, owner(other)); probes.set(mute.url, 9)
        await sleep(100)
        expect(call.settled()).toBe(false)
        call.request.destroy()
        await idle()
        own(0, mute); probes.clear()
      }
    })

    it('a read leaves an address its cell no longer has', async () => {
      const call = await begin()
      sampled.set(0, owner(other, 0, mute.url)); redis.set(0, owner(other, 0, mute.url))
      expect((await call.answer).status).toBe(503)
    })

    it('a read stays when the map finds its cell again while Redis is asked', async () => {
      const call = await begin()
      const asked = deferred<SyncCellOwnerRoute | null>()
      const fresh = vi.fn(() => asked.promise)
      freshOwner = fresh
      sampled.set(0, owner(other))
      await vi.waitFor(() => expect(fresh).toHaveBeenCalled())
      own(0, mute)
      asked.resolve(owner(other))
      await sleep(80)
      expect(call.settled()).toBe(false)
      call.request.destroy()
    })

    it('an answer that comes while Redis is asked is not cut', async () => {
      const asked = deferred<SyncCellOwnerRoute | null>()
      const gate = deferred<void>()
      const late = await httpCell((_seen, response) => { void gate.promise.then(() => { response.write('a'); setTimeout(() => response.end('b'), 100) }) })
      sampled.set(0, owner(late)); redis.set(0, owner(late))
      const call = open(READ)
      call.request.end()
      await waiting(late, 1)
      const fresh = vi.fn(() => asked.promise)
      freshOwner = fresh
      sampled.set(0, owner(other))
      await vi.waitFor(() => expect(fresh).toHaveBeenCalled())
      gate.resolve()
      await vi.waitFor(() => expect(handler.snapshot().waitingHeaders).toEqual({}))
      asked.resolve(owner(other))
      expect(await call.answer).toMatchObject({ status: 200, body: 'ab', cut: false })
      expect(fresh, 'one confirmation at a time').toHaveBeenCalledTimes(1)
    })
  })

  describe('event streams follow the owner', () => {
    const STREAM = '/api/model/cache/events?landscapeId=L1&versionId=V1'
    let streaming: Cell
    let other: Cell
    beforeEach(async () => {
      streaming = await httpCell((_seen, response) => { response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' }); response.write('retry: 1\n\n') })
      other = await httpCell()
      own(0, streaming); poolUrls = [streaming.url]
      await start()
    })
    const begin = async (path = STREAM, method = 'GET', body?: string) => {
      const call = open(path, { method, headers: body ? JSON_TYPE : {} })
      const flowing = new Promise((done) => call.request.on('response', (response) => response.once('data', done)))
      call.request.end(body)
      await flowing
      return call
    }

    it('ends when another cell owns the workspace, not on an absence', async () => {
      const call = await begin()
      sampled.delete(0); redis.delete(0); probes.set(streaming.url, 1)
      await sleep(100)
      expect(handler.snapshot().exchanges).toBe(1)
      sampled.set(0, owner(other)); redis.set(0, owner(other))
      // Ended, not cut: a stream has no length to fall short of.
      expect(await call.answer).toMatchObject({ status: 200, body: 'retry: 1\n\n', cut: false })
    })

    it('leaves a conversation where it is', async () => {
      const call = await begin('/api/ai/chat', 'POST', JSON.stringify({ landscapeId: 'L1', versionId: 'V1' }))
      sampled.set(0, owner(other)); redis.set(0, owner(other)); probes.set(streaming.url, 9)
      await sleep(100)
      expect(handler.snapshot().exchanges).toBe(1)
      call.request.destroy()
    })

    it('drain ends streams and nothing else: every other request finishes, on a connection that closes', async () => {
      const stream = await begin()
      const release = deferred<void>()
      const slow = await httpCell((seen, response) => {
        if (seen.method === 'GET') response.write('part')
        void release.promise.then(() => response.end(seen.method === 'GET' ? ', whole' : 'written'))
      })
      own(1, slow)
      const body = await begin('/api/model/lookup?landscapeId=L1&versionId=V2')
      routes.set('L1/current', { landscapeId: 'L1', versionId: 'V2' })
      const write = open(PLACED_WRITE, { method: 'POST', headers: { connection: 'keep-alive' } })
      write.request.end()
      await waiting(slow, 1)
      handler.drain()
      expect(await stream.answer).toMatchObject({ cut: false })
      // On a connection that was already open: still placed and served.
      const late = open('/api/model/lookup?landscapeId=L1&versionId=V2', { headers: { connection: 'keep-alive' } })
      late.request.end()
      // A stream that opens now ends: an EventSource comes back only from one that opened.
      expect(await send('/api/model/cache/events?landscapeId=L1&versionId=V1')).toMatchObject({ status: 200, cut: false })
      expect(handler.snapshot().exchanges).toBe(3)
      release.resolve()
      expect(await write.answer).toMatchObject({ status: 200, body: 'written', headers: { connection: 'close' } })
      expect(await body.answer).toMatchObject({ body: 'part, whole', cut: false })
      expect(await late.answer).toMatchObject({ status: 200, body: 'part, whole', headers: { connection: 'close' } })
    })

    it('stop ends streams, cuts other bodies, answers what waits, and says unknown for a write', async () => {
      const stream = await begin()
      const endless = await httpCell((seen, response) => { if (seen.method === 'GET') response.write('part') })
      own(1, endless)
      const body = await begin('/api/model/lookup?landscapeId=L1&versionId=V2')
      routes.set('L1/current', { landscapeId: 'L1', versionId: 'V2' })
      const write = open(PLACED_WRITE, { method: 'POST' })
      write.request.end()
      await waiting(endless, 1)
      await handler.stop()
      expect(await stream.answer).toMatchObject({ cut: false })
      expect(await body.answer).toMatchObject({ status: 200, cut: true })
      const unknown = await write.answer
      expect(unknown.status).toBe(502)
      expect(unknown.json()).toMatchObject({ outcome: 'unknown' })
    })
  })
})

const REPAIR_PATH = '/api/platform/reference-integrity/repair'
