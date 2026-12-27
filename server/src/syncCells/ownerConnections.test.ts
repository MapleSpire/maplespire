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
 * The relay keeps its connections to the owner, and a connection cut at
 * any instant neither repeats a write nor calls it "not executed". Both relay
 * functions, over real sockets; every owner here counts what it RAN.
 */

import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from 'node:net'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeHttpServer, InFlightHandlers } from '../httpShutdown.js'
import { proxyWorkspaceHttpRequest, requestWorkspaceOwnerJson, ROUTED_WRITE_HEADER_DEADLINE_MS } from './httpProxy.js'
import { CELL_KEEP_ALIVE_MS, keepRelayConnections, OWNER_CONNECTION_LIMITS, OwnerConnections } from './ownerConnections.js'

/** Not replayable, replayable: `routeClasses.ts`. */
const WRITE = '/api/landscapes/L1/versions'
const READ = '/api/model/search?q=x'

const ONE = { read: 1, write: 1 }

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean() })

async function listen(server: Server | TcpServer, port = 0): Promise<number> {
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => new Promise<void>((resolve) => {
    if ('closeAllConnections' in server) server.closeAllConnections()
    server.close(() => resolve())
  }))
  return (server.address() as AddressInfo).port
}

interface Owner { port: number; server: Server; sockets: Socket[]; ran: string[]; onHeaders?: (request: IncomingMessage) => void }
type Answer = (request: IncomingMessage, response: ServerResponse, body: string) => void
const ok: Answer = (_request, response) => { response.setHeader('content-type', 'application/json').end('{"result":1}') }

async function startOwner(answer: Answer = ok, port = 0): Promise<Owner> {
  const sockets: Socket[] = []
  const ran: string[] = []
  const owner = { sockets, ran } as unknown as Owner
  const server = createServer((request, response) => {
    owner.onHeaders?.(request)
    let body = ''
    request.on('data', (chunk) => { body += String(chunk) })
    request.on('end', () => { ran.push(`${request.method} ${request.url}`); answer(request, response, body) })
  })
  server.on('connection', (socket) => sockets.push(socket))
  return Object.assign(owner, { server, port: await listen(server, port) })
}

function pool(limits: Partial<typeof OWNER_CONNECTION_LIMITS> = {}): OwnerConnections {
  const connections = new OwnerConnections(limits)
  cleanups.push(() => connections.stop())
  return connections
}

type Extra = Partial<Parameters<typeof requestWorkspaceOwnerJson>[0]>
const tool = (port: number, connections: OwnerConnections | undefined, extra: Extra = {}) => requestWorkspaceOwnerJson({
  advertiseUrl: `http://127.0.0.1:${port}`, path: '/api/ai/tools/create_object', body: {}, headers: {},
  sourceCellId: 'landing-cell', connections, ...extra,
})

/** A landing cell in front of the owner; every relay settles `relays`. */
async function startLanding(target: () => string, connections: OwnerConnections | undefined, extra: Partial<Parameters<typeof proxyWorkspaceHttpRequest>[0]> = {}) {
  const inFlight = new InFlightHandlers()
  const count = inFlight.middleware()
  const server = createServer((request, response) => count(request, response, () => {
    let raw = ''
    request.on('data', (chunk) => { raw += String(chunk) })
    request.on('end', () => {
      ;(request as IncomingMessage & { body?: unknown }).body = raw ? JSON.parse(raw) : {}
      void proxyWorkspaceHttpRequest({
        request, response, advertiseUrl: target(), sourceCellId: 'landing-cell', connections, inFlight, ...extra,
      })
    })
  }))
  const port = await listen(server)
  const ask = async (method: string, path: string, init: RequestInit = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{"label":"x"}' } : {}), ...init,
    })
    return { status: response.status, body: await response.json() as Record<string, unknown> }
  }
  return { port, server, ask, inFlight }
}

const UNKNOWN = { error: 'the answer was lost', retryable: false, outcome: 'unknown' }
const NOT_SENT = { error: 'workspace owner unavailable', retryable: true }

/** Calls `then` when the next request is given a kept connection. */
function onceReused(connections: OwnerConnections, then: (socket: Socket, request: ClientRequest) => void): void {
  const agent = connections.agentFor(new URL('http://127.0.0.1'))
  agent.reuseSocket = function (socket, request) {
    delete (this as Partial<typeof agent>).reuseSocket
    this.reuseSocket(socket, request)
    then(socket as Socket, request)
  }
}

/** Cuts the kept connection at the `socket` event, one call before the bytes
 * leave. Not sooner: from 22.24 Node looks whether a kept connection was closed
 * when it chooses it and again just before this event
 * (measured), so an earlier cut tests Node's version; see `EARLIER`. */
function cutAsItLeaves(owner: Owner, connections: OwnerConnections): void {
  onceReused(connections, (_socket, request) => request.once('socket', () => owner.sockets[0]!.destroy()))
}

/** The four instants at which an owner may cut a KEPT connection. `ran` is what
 * the handler of the second request did; `arrange` prepares the cut. */
const CUTS = {
  /** Its FIN is not read yet: the request leaves on a connection already closed. */
  'just before the request is sent': { ran: 0, answer: ok, arrange: cutAsItLeaves },
  /** Its headers have arrived, most of its body has not (`BIG`). */
  'while the request is being sent': {
    ran: 0, answer: ok,
    arrange: (owner: Owner) => { owner.onHeaders = (request) => { owner.onHeaders = undefined; request.socket.destroy() } },
  },
  'after the write ran, before any answer': {
    ran: 1,
    answer: ((request, response, body) => { if (runs(request)) request.socket.destroy(); else ok(request, response, body) }) as Answer,
    arrange: () => undefined,
  },
  'in the middle of the answer headers': {
    ran: 1,
    answer: ((request, response, body) => {
      if (runs(request)) request.socket.write('HTTP/1.1 200 OK\r\ncontent-', () => request.socket.destroy())
      else ok(request, response, body)
    }) as Answer,
    arrange: () => undefined,
  },
}
const BIG = { label: 'x'.repeat(8 * 1024 * 1024) }
const seenSockets = new WeakMap<Socket, number>()
/** Is this the second request of its connection? */
function runs(request: IncomingMessage): boolean {
  const count = (seenSockets.get(request.socket) ?? 0) + 1
  seenSockets.set(request.socket, count)
  return count === 2
}

describe('a kept connection cut by the owner', () => {
  for (const [when, cut] of Object.entries(CUTS)) {
    it(`${when}: a tool call is lost, said so, and never sent again`, async () => {
      const connections = pool()
      const owner = await startOwner(cut.answer)
      expect(await tool(owner.port, connections)).toMatchObject({ kind: 'answered', status: 200 })
      await vi.waitFor(() => expect(connections.snapshot().idle).toBe(1))
      cut.arrange(owner, connections)
      expect(await tool(owner.port, connections, { body: BIG })).toEqual({ kind: 'unreachable', reason: 'answer-cut' })
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(owner.ran).toHaveLength(1 + cut.ran)
      expect(owner.sockets, 'a second connection would carry a second copy').toHaveLength(1)
      // And the pool is whole: the next call opens its own connection.
      expect(await tool(owner.port, connections)).toMatchObject({ kind: 'answered' })
      expect(owner.sockets).toHaveLength(2)
      await vi.waitFor(() => expect(connections.snapshot()).toEqual({ open: 0, idle: 1, inFlight: 0, waiting: 0 }))
    })

    for (const [method, path, expected] of [['POST', WRITE, { status: 502, body: UNKNOWN }], ['GET', READ, { status: 503, body: NOT_SENT }]] as const) {
      // A read has no body to be in the middle of.
      if (method === 'GET' && when.startsWith('while')) continue
      it(`${when}: a relayed ${method} answers ${expected.status}, and is never sent again`, async () => {
        const connections = pool()
        const owner = await startOwner(cut.answer)
        const landing = await startLanding(() => `http://127.0.0.1:${owner.port}`, connections)
        expect((await landing.ask(method, path)).status).toBe(200)
        await vi.waitFor(() => expect(connections.snapshot().idle).toBe(1))
        cut.arrange(owner, connections)
        expect(await landing.ask(method, path, method === 'POST' ? { body: JSON.stringify(BIG) } : {})).toEqual(expected)
        await new Promise((resolve) => setTimeout(resolve, 60))
        expect(owner.ran).toHaveLength(1 + cut.ran)
        expect(owner.sockets).toHaveLength(1)
        expect((await landing.ask(method, path)).status).toBe(200)
        await vi.waitFor(() => expect(landing.inFlight.size).toBe(0))
      })
    }
  }

  // Where Node may see the cut before it writes. Its version decides which of
  // the three outcomes comes; each must say what really happened.
  const EARLIER = {
    'before the agent chooses it': (owner: Owner) => { owner.sockets[0]!.destroy() },
    'once the agent has chosen it': (owner: Owner, connections: OwnerConnections) => { onceReused(connections, () => owner.sockets[0]!.destroy()) },
  }
  for (const [when, arrange] of Object.entries(EARLIER)) {
    it(`cut ${when}: one request, and "not sent" only if no byte left`, async () => {
      const connections = pool()
      const owner = await startOwner()
      expect(await tool(owner.port, connections)).toMatchObject({ kind: 'answered' })
      await vi.waitFor(() => expect(connections.snapshot().idle).toBe(1))
      const agent = connections.agentFor(new URL('http://127.0.0.1')) as unknown as { addRequest(): void; freeSockets: Record<string, Socket[]> }
      const requests = vi.spyOn(agent, 'addRequest')
      const kept = Object.values(agent.freeSockets).flat()[0]!
      const written = kept.bytesWritten
      arrange(owner, connections)
      const answer = await tool(owner.port, connections)
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(requests).toHaveBeenCalledTimes(1)
      const left = kept.bytesWritten > written
      if (answer.kind === 'answered') {
        expect({ left, ran: owner.ran.length, connections: owner.sockets.length }).toEqual({ left: false, ran: 2, connections: 2 })
      } else {
        expect(answer).toEqual({ kind: 'unreachable', reason: left ? 'answer-cut' : 'connection-error' })
        expect([owner.ran.length, owner.sockets.length]).toEqual([1, 1])
      }
    })
  }

  it('a write whose owner is slower than its deadline answers 504, outcome unknown; its connection is not reused', async () => {
    const connections = pool()
    const owner = await startOwner((request, response, body) => { if (owner.ran.length > 1) return; ok(request, response, body) })
    const landing = await startLanding(() => `http://127.0.0.1:${owner.port}`, connections, { timeoutMs: 150 })
    expect((await landing.ask('POST', WRITE)).status).toBe(200)
    expect(await landing.ask('POST', WRITE)).toEqual({ status: 504, body: UNKNOWN })
    await vi.waitFor(() => expect(connections.snapshot()).toEqual({ open: 0, idle: 0, inFlight: 0, waiting: 0 }))
    expect(owner.ran).toHaveLength(2)
  })

  it('an owner nobody listens for: nothing was sent, a write may be tried again', async () => {
    const connections = pool()
    const owner = await startOwner()
    await new Promise<void>((resolve) => { owner.server.close(() => resolve()) })
    const landing = await startLanding(() => `http://127.0.0.1:${owner.port}`, connections)
    expect(await landing.ask('POST', WRITE)).toEqual({ status: 503, body: NOT_SENT })
    expect(await tool(owner.port, connections)).toEqual({ kind: 'unreachable', reason: 'connection-error' })
    await vi.waitFor(() => expect(connections.snapshot()).toEqual({ open: 0, idle: 0, inFlight: 0, waiting: 0 }))
  })
})

describe('what a kept connection must not mix', () => {
  it('a GET with a content-length and no body relayed never swallows the next request', async () => {
    const connections = pool({ inFlight: ONE })
    const owner = await startOwner((request, response) => {
      response.setHeader('content-type', 'application/json').end(JSON.stringify({ length: request.headers['content-length'] ?? null }))
    })
    const landing = await startLanding(() => `http://127.0.0.1:${owner.port}`, connections)
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port: landing.port, path: READ, method: 'GET', headers: { 'content-length': '7' } }, (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode!))
      })
      request.on('error', reject)
      request.end('{"a":1}')
    })
    expect(status).toBe(200)
    expect(await landing.ask('GET', READ)).toEqual({ status: 200, body: { length: null } })
    expect(owner.ran).toEqual([`GET ${READ}`, `GET ${READ}`])
    expect(owner.sockets).toHaveLength(1)
  })

  it('an owner restarted on the same address is reached on a new connection', async () => {
    const connections = pool()
    const first = await startOwner()
    expect(await tool(first.port, connections)).toMatchObject({ kind: 'answered' })
    await vi.waitFor(() => expect(connections.snapshot().idle).toBe(1))
    await new Promise<void>((resolve) => { first.server.close(() => resolve()) })
    await vi.waitFor(() => expect(connections.snapshot().idle).toBe(0))
    const second = await startOwner(ok, first.port)
    expect(await tool(first.port, connections)).toMatchObject({ kind: 'answered' })
    expect([first.ran.length, second.ran.length]).toEqual([1, 1])
  })

  it('a workspace that moves is followed: the connection kept to its first owner is not used', async () => {
    const connections = pool()
    const [first, second] = [await startOwner(), await startOwner()]
    let at = first
    const landing = await startLanding(() => `http://127.0.0.1:${at.port}`, connections)
    await landing.ask('POST', WRITE)
    at = second
    expect((await landing.ask('POST', WRITE)).status).toBe(200)
    expect([first.ran.length, second.ran.length]).toEqual([1, 1])
  })
})

describe('the wait for a place', () => {
  /** Holds every request until `release`. */
  async function busyOwner() {
    const held: Array<() => void> = []
    const owner = await startOwner((request, response, body) => { held.push(() => ok(request, response, body)) })
    return { owner, release: () => { for (const answer of held.splice(0)) answer() } }
  }

  it('is served in order of arrival over the same connection', async () => {
    const connections = pool({ inFlight: ONE })
    const owner = await startOwner()
    await Promise.all([1, 2, 3, 4, 5].map((n) => tool(owner.port, connections, { path: `/${n}` })))
    expect(owner.ran).toEqual([1, 2, 3, 4, 5].map((n) => `POST /${n}`))
    expect(owner.sockets).toHaveLength(1)
  })

  it('past its deadline is "not sent": the owner never sees the request', async () => {
    const connections = pool({ inFlight: ONE })
    const { owner, release } = await busyOwner()
    const landing = await startLanding(() => `http://127.0.0.1:${owner.port}`, connections, { timeoutMs: 200, connectTimeoutMs: 50 })
    const first = tool(owner.port, connections)
    await vi.waitFor(() => expect(owner.ran).toHaveLength(1))
    const [call, write] = await Promise.all([
      tool(owner.port, connections, { timeoutMs: 200, connectTimeoutMs: 50 }), landing.ask('POST', WRITE),
    ])
    expect(call).toEqual({ kind: 'unreachable', reason: 'connect-timeout' })
    expect(write).toEqual({ status: 503, body: NOT_SENT })
    expect(connections.snapshot().waiting).toBe(0)
    release()
    expect(await first).toMatchObject({ kind: 'answered' })
    await vi.waitFor(() => expect(landing.inFlight.size).toBe(0))
    expect(owner.ran).toHaveLength(1)
  })

  it('does not count against the connect bound while the owner is reached, and is served', async () => {
    const connections = pool({ inFlight: ONE })
    const { owner, release } = await busyOwner()
    const calls = [tool(owner.port, connections), tool(owner.port, connections, { connectTimeoutMs: 40 })]
    await vi.waitFor(() => expect(owner.ran).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 200))
    release()
    await vi.waitFor(() => expect(owner.ran).toHaveLength(2))
    release()
    for (const answer of await Promise.all(calls)) expect(answer).toMatchObject({ kind: 'answered' })
  })

  it('ends at the connect bound when the owner is absent, for those that wait too', async () => {
    // TLS towards a port that accepts and never answers: no connection is ever
    // established, as with a host that is gone.
    const connections = pool({ inFlight: ONE })
    const silent = createTcpServer((socket) => { socket.on('error', () => undefined); cleanups.push(() => socket.destroy()) })
    const port = await listen(silent)
    const started = performance.now()
    const answers = await Promise.all([1, 2, 3].map(() => tool(port, connections, {
      advertiseUrl: `https://127.0.0.1:${port}`, connectTimeoutMs: 150, timeoutMs: 5_000,
    })))
    expect(answers).toEqual([1, 2, 3].map(() => ({ kind: 'unreachable', reason: 'connect-timeout' })))
    expect(performance.now() - started).toBeLessThan(1_500)
  })

  it('answered meanwhile by something else: the relay leaves the queue, and sends nothing', async () => {
    const connections = pool({ inFlight: ONE })
    const { owner, release } = await busyOwner()
    const first = tool(owner.port, connections)
    await vi.waitFor(() => expect(owner.ran).toHaveLength(1))
    const landing = createServer((request, response) => {
      ;(request as IncomingMessage & { body?: unknown }).body = { label: 'x' }
      void proxyWorkspaceHttpRequest({ request, response, advertiseUrl: `http://127.0.0.1:${owner.port}`, sourceCellId: 'landing-cell', connections })
      response.end('{}')
    })
    const port = await listen(landing)
    await (await fetch(`http://127.0.0.1:${port}${WRITE}`, { method: 'POST' })).text()
    await vi.waitFor(() => expect(connections.snapshot().waiting).toBe(0))
    release()
    await first
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(owner.ran).toHaveLength(1)
  })

  it('left by an aborted call or a client that went away: never sent, nothing held', async () => {
    const connections = pool({ inFlight: ONE })
    const { owner, release } = await busyOwner()
    const landing = await startLanding(() => `http://127.0.0.1:${owner.port}`, connections)
    const first = tool(owner.port, connections)
    await vi.waitFor(() => expect(owner.ran).toHaveLength(1))
    const [round, tab] = [new AbortController(), new AbortController()]
    const call = tool(owner.port, connections, { signal: round.signal })
    const page = landing.ask('POST', WRITE, { signal: tab.signal }).catch(() => 'gone')
    await vi.waitFor(() => expect(connections.snapshot().waiting).toBe(2))
    round.abort(new Error('round over'))
    tab.abort()
    expect(await call).toMatchObject({ kind: 'aborted' })
    expect(await page).toBe('gone')
    await vi.waitFor(() => expect(landing.inFlight.size).toBe(0))
    release()
    await first
    await vi.waitFor(() => expect(connections.snapshot()).toMatchObject({ open: 0, inFlight: 0, waiting: 0 }))
    expect(owner.ran).toHaveLength(1)
  })

  it('a client that leaves while the owner works: the connection is closed, and its place given back', async () => {
    const connections = pool({ inFlight: ONE })
    const { owner, release } = await busyOwner()
    const landing = await startLanding(() => `http://127.0.0.1:${owner.port}`, connections)
    const tab = new AbortController()
    const page = landing.ask('POST', WRITE, { signal: tab.signal }).catch(() => 'gone')
    await vi.waitFor(() => expect(owner.ran).toHaveLength(1))
    tab.abort()
    expect(await page).toBe('gone')
    await vi.waitFor(() => expect(owner.sockets[0]!.destroyed).toBe(true))
    release()
    const next = tool(owner.port, connections)
    await vi.waitFor(() => expect(owner.ran).toHaveLength(2))
    release()
    expect(await next).toMatchObject({ kind: 'answered' })
    expect(owner.sockets).toHaveLength(2)
  })

  it('writes in flight do not make a read wait', async () => {
    const connections = pool({ inFlight: ONE })
    const owner = await startOwner((request, response, body) => { if (request.method === 'GET') ok(request, response, body) })
    const landing = await startLanding(() => `http://127.0.0.1:${owner.port}`, connections)
    let over = false
    const round = new AbortController()
    const stuck = tool(owner.port, connections, { timeoutMs: 15_000, signal: round.signal }).finally(() => { over = true })
    await vi.waitFor(() => expect(owner.ran).toHaveLength(1))
    expect((await landing.ask('GET', READ)).status).toBe(200)
    // Nor does one owner make another wait.
    const other = await startOwner()
    expect(await tool(other.port, connections)).toMatchObject({ kind: 'answered' })
    expect(over, 'the write was still in flight').toBe(false)
    round.abort()
    await stuck
  })

  it('a request that cannot be built gives its place back', async () => {
    const connections = pool({ inFlight: ONE })
    const owner = await startOwner()
    const bad = { headers: { cookie: 'a\nb' } }
    await expect(tool(owner.port, connections, bad)).rejects.toThrow()
    const results = await Promise.allSettled([tool(owner.port, connections), tool(owner.port, connections, bad), tool(owner.port, connections)])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    await vi.waitFor(() => expect(connections.snapshot()).toMatchObject({ inFlight: 0, waiting: 0 }))
  })
})

describe('the HTTP door', () => {
  it('uses the process\'s own connections unless told otherwise', async () => {
    const owner = await startOwner()
    const landing = await startLanding(() => `http://127.0.0.1:${owner.port}`, undefined)
    for (let n = 0; n < 3; n += 1) expect((await landing.ask('POST', WRITE)).status).toBe(200)
    expect(await tool(owner.port, undefined)).toMatchObject({ kind: 'answered' })
    expect(owner.sockets).toHaveLength(1)
  })

  it('a relayed write that outlasts the grace of its landing cell still gives its answer', async () => {
    const connections = pool()
    const owner = await startOwner((request, response, body) => { setTimeout(() => ok(request, response, body), 600) })
    const landing = await startLanding(() => `http://127.0.0.1:${owner.port}`, connections)
    const write = landing.ask('POST', WRITE)
    await vi.waitFor(() => expect(owner.ran).toHaveLength(1))
    const { forcedConnections } = await closeHttpServer(landing.server, { inFlight: landing.inFlight, graceMs: 50, log: () => undefined })
    expect(forcedConnections, 'the grace did pass while the write ran').toBe(true)
    expect((await write).status).toBe(200)
  })
})

describe('what stays open', () => {
  it('event streams and bodies read slowly do not take the places of the others', async () => {
    const connections = pool({ inFlight: ONE, bodyMs: 80 })
    const open: ServerResponse[] = []
    const owner = await startOwner((request, response, body) => {
      if (request.url === READ) { ok(request, response, body); return }
      open.push(response)
      response.setHeader('content-type', request.url!.includes('events') ? 'text/event-stream' : 'application/octet-stream')
      response.write('data: 1\n\n')
    })
    const landing = await startLanding(() => `http://127.0.0.1:${owner.port}`, connections)
    const pages: Response[] = []
    for (const path of ['/api/model/cache/events', '/api/model/cache/events', '/api/model/objects']) {
      pages.push(await fetch(`http://127.0.0.1:${landing.port}${path}`))
      expect((await landing.ask('GET', READ)).status).toBe(200)
    }
    await vi.waitFor(() => expect(connections.snapshot()).toMatchObject({ open: 3, inFlight: 0, waiting: 0 }))
    for (const response of open) response.end()
    for (const page of pages) expect(await page.text()).toBe('data: 1\n\n')
    await vi.waitFor(() => expect(connections.snapshot().open).toBe(0))
  })

  it('a connection is closed by this side once idle, never while it works', async () => {
    const connections = pool({ idleMs: 60 })
    const owner = await startOwner((request, response, body) => { setTimeout(() => ok(request, response, body), 250) })
    expect(await tool(owner.port, connections)).toMatchObject({ kind: 'answered' })
    expect(await tool(owner.port, connections), 'on the kept connection, four times its idle limit').toMatchObject({ kind: 'answered' })
    expect(owner.sockets).toHaveLength(1)
    await vi.waitFor(() => expect(owner.sockets[0]!.destroyed).toBe(true))
    expect(connections.snapshot()).toEqual({ open: 0, idle: 0, inFlight: 0, waiting: 0 })
  })

  it('stop: the idle ones close, the one that works ends its answer and is not kept, a late one works', async () => {
    const connections = pool()
    let answer: (() => void) | undefined
    const owner = await startOwner((request, response, body) => {
      if (request.url === '/slow') answer = () => ok(request, response, body)
      else ok(request, response, body)
    })
    const slow = tool(owner.port, connections, { path: '/slow' })
    expect(await tool(owner.port, connections)).toMatchObject({ kind: 'answered' })
    await vi.waitFor(() => expect(connections.snapshot()).toMatchObject({ open: 1, idle: 1 }))
    connections.stop()
    await vi.waitFor(() => expect(connections.snapshot()).toMatchObject({ open: 1, idle: 0 }))
    answer!()
    expect(await slow).toMatchObject({ kind: 'answered' })
    expect(await tool(owner.port, connections)).toMatchObject({ kind: 'answered' })
    await vi.waitFor(() => expect(owner.sockets.every((socket) => socket.destroyed)).toBe(true))
    expect(connections.snapshot()).toEqual({ open: 0, idle: 0, inFlight: 0, waiting: 0 })
  })
})

describe('an owner that stops while relayed writes keep coming', () => {
  it('drains: each connection brings at most one more write, and every write that ran is answered', async () => {
    const connections = pool()
    const inFlight = new InFlightHandlers()
    const count = inFlight.middleware()
    let ran = 0
    let stopping = false
    /** Writes per connection from the stop on: there may be more connections than callers. */
    const late = new Map<unknown, number>()
    const server = createServer((request, response) => count(request, response, () => {
      request.resume()
      ran += 1
      if (stopping) late.set(request.socket, (late.get(request.socket) ?? 0) + 1)
      const work = new Promise((resolve) => setTimeout(resolve, 60 + (ran * 37) % 200))
      void inFlight.hold(request, work.then(() => { response.end('{"result":1}') }))
    }))
    const port = await listen(server)
    const outcomes: Record<string, number> = {}
    let over = false
    const callers = Array.from({ length: 16 }, async () => {
      while (!over) {
        const answer = await tool(port, connections)
        const key = answer.kind === 'unreachable' ? answer.reason : answer.kind
        outcomes[key] = (outcomes[key] ?? 0) + 1
        // The owner refuses connections now: enough for this caller.
        if (key === 'connection-error') return
      }
    })
    await vi.waitFor(() => expect(outcomes.answered).toBeGreaterThan(40))
    stopping = true
    const closing = closeHttpServer(server, { inFlight, handlerDeadlineAt: performance.now() + 3_000, log: () => undefined })
      .then(() => 'drained', (error: Error) => error.name)
    expect(await closing).toBe('drained')
    over = true
    await Promise.all(callers)
    expect(late.size, 'some writes did come during the stop').toBeGreaterThan(0)
    expect(Math.max(...late.values())).toBe(1)
    // A cut may be a write that never ran, never the reverse.
    expect(outcomes.answered).toBe(ran)
  })
})

describe('the owner outlasts the relay', () => {
  it('the limits keep the order the module states', () => {
    expect(OWNER_CONNECTION_LIMITS.idleMs).toBeLessThan(5_000)
    expect(CELL_KEEP_ALIVE_MS).toBeGreaterThan(ROUTED_WRITE_HEADER_DEADLINE_MS + OWNER_CONNECTION_LIMITS.idleMs)
    const server = createServer()
    keepRelayConnections(server)
    expect(server.keepAliveTimeout).toBe(65_000)
  })

  // Why the owner's limit is above the DEADLINE: its loop, blocked past the
  // limit, runs the timer before it reads the request that has arrived.
  for (const [keepAliveMs, expected] of [[150, { kind: 'unreachable', reason: 'answer-cut' }], [65_000, { kind: 'answered', status: 200 }]] as const) {
    it(`a loop blocked 1.5 s with a limit of ${keepAliveMs} ms: ${expected.kind}`, async () => {
      // The owner blocks itself right after its first answer, and until the next
      // request has left: a slow machine changes neither the order nor the result.
      // 1.5 s, because a Node without `keepAliveTimeoutBuffer` (22.14) always
      // adds one second to the limit.
      const freed = new Int32Array(new SharedArrayBuffer(4))
      const worker = new Worker(`
        const http = require('node:http'), { parentPort, workerData: freed } = require('node:worker_threads')
        let first = true
        const server = http.createServer((request, response) => {
          if (first) response.on('finish', () => setImmediate(() => { parentPort.postMessage('blocked'); Atomics.wait(freed, 0, 0, 15_000) }))
          first = false
          request.resume(); request.on('end', () => response.end('{"result":1}'))
        })
        server.keepAliveTimeout = ${keepAliveMs}; server.keepAliveTimeoutBuffer = 0
        server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port))
      `, { eval: true, workerData: freed })
      cleanups.push(() => worker.terminate())
      const [port] = await once(worker, 'message') as [number]
      // Its own agent ignores the owner's announced limit, or it would not keep
      // a connection of 150 ms at all: the race is the point.
      const connections = pool()
      connections.agentFor(new URL('http://127.0.0.1')).keepSocketAlive = () => true
      const blocked = once(worker, 'message')
      expect(await tool(port, connections)).toMatchObject({ kind: 'answered' })
      await blocked
      const next = tool(port, connections)
      await vi.waitFor(() => expect(connections.snapshot()).toMatchObject({ open: 1, idle: 0 }))
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      Atomics.store(freed, 0, 1)
      Atomics.notify(freed, 0)
      expect(await next).toMatchObject(expected)
    })
  }
})
