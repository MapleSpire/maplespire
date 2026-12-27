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

import http, { type ServerResponse } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drainRouter, ROUTER_DRAIN } from './routerDrain.js'

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

/** A real server and real sockets; the relay and the tunnels are stand-ins that
 * write down when they were called. */
describe('the router leaves in order', () => {
  const LIMITS = { tunnelsMs: 60, requestsMs: 600, quietMs: 100, closeMs: 200 }
  const LARGE = 8_000_000
  let server: http.Server
  let port: number
  let timeline: string[]
  let logged: Array<Record<string, unknown>>
  let held: Map<string, ServerResponse>
  let abort: AbortController
  let tunnels: (spreadMs: number) => Promise<void>
  const sockets: net.Socket[] = []

  beforeEach(async () => {
    timeline = []; logged = []; held = new Map(); abort = new AbortController()
    tunnels = async () => {}
    server = http.createServer(async (request, response) => {
      if (request.url === '/quick') { response.end('quick'); return }
      if (request.url === '/large') {
        // One write per turn: Windows takes a first send into its own buffer
        // whole, 8 MB of it, and nothing would be left in this process.
        for (let part = 0; part < 8; part += 1) {
          response.write(Buffer.alloc(LARGE / 8, 65))
          await new Promise((done) => setImmediate(done))
        }
        response.end()
      }
      held.set(request.url!, response)
      response.on('close', () => held.delete(request.url!))
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    port = (server.address() as AddressInfo).port
  })
  afterEach(() => { for (const socket of sockets.splice(0)) socket.destroy(); server.closeAllConnections(); server.close() })

  const drain = (options: { announceMs?: number; limits?: Partial<typeof ROUTER_DRAIN> } = {}) => {
    const from = performance.now()
    return drainRouter({
      server,
      http: {
        drain: () => { timeline.push(`requests told, port ${server.listening ? 'open' : 'closed'}`) },
        stop: async () => { timeline.push('cut'); for (const response of held.values()) response.writeHead(502, { connection: 'close' }).end() },
        snapshot: () => ({ exchanges: held.size, waitingHeaders: {}, watched: 0 }),
      },
      upgrades: { drain: async (spreadMs) => { timeline.push(`tunnels over ${spreadMs}`); await tunnels(spreadMs) } },
      announceMs: options.announceMs ?? 0, signal: abort.signal,
      log: (event, fields) => logged.push({ event, ...fields }),
      limits: { ...LIMITS, ...options.limits },
    }).then(() => performance.now() - from)
  }
  const ask = (path: string, agent: http.Agent | false = false) => new Promise<{ status: number; body: string }>((done, fail) => {
    http.get({ host: '127.0.0.1', port, path, agent }, (response) => {
      let body = ''
      response.on('data', (chunk) => { body += String(chunk) })
      response.on('end', () => done({ status: response.statusCode!, body }))
    }).on('error', fail)
  })
  const inProgress = async (path: string) => {
    const answer = ask(path)
    answer.catch(() => undefined)
    while (!held.has(path)) await sleep(2)
    return { answer }
  }
  const connect = async (bytes: string) => {
    const socket = net.connect(port, '127.0.0.1')
    sockets.push(socket)
    socket.on('error', () => {})
    socket.resume()
    await new Promise<void>((done) => socket.write(bytes, () => done()))
    await sleep(30)
    return socket
  }

  it('pins the shipped waits', () => {
    expect(ROUTER_DRAIN).toEqual({ tunnelsMs: 1_000, requestsMs: 20_000, quietMs: 1_000, closeMs: 3_000, forcedExitMs: 30_000 })
  })

  it('closes the port and the tunnels, lets a request finish, and waits no longer', async () => {
    const { answer } = await inProgress('/work')
    const over = drain()
    await sleep(250)
    expect(timeline).toEqual(['requests told, port closed', 'tunnels over 60'])
    await expect(ask('/quick')).rejects.toThrow('ECONNREFUSED')
    held.get('/work')!.end('whole')
    expect(await answer).toEqual({ status: 200, body: 'whole' })
    expect(await over).toBeLessThan(450)
    expect(timeline.at(-1)).toBe('cut')
    expect(logged).toEqual([{ event: 'drained', cut: 0, elapsedMs: expect.any(Number) as number }])
  })

  // Its last bytes are still in the router when `end()` returns: Node already
  // calls that connection idle.
  it('sends the whole of an answer to a client that reads slowly', async () => {
    const socket = net.connect(port, '127.0.0.1')
    sockets.push(socket)
    let received = 0
    socket.on('error', () => {})
    socket.on('data', (chunk) => { received += chunk.length })
    socket.pause()
    socket.write('GET /large HTTP/1.1\r\nHost: h\r\n\r\n')
    while (!held.has('/large')) await sleep(2)
    const over = drain({ limits: { requestsMs: 5_000 } })
    await sleep(200)
    expect(held.get('/large')?.writableEnded).toBe(true)
    socket.resume()
    await over
    await sleep(50)
    expect(received).toBeGreaterThan(8_000_000)
    expect(logged[0]).toMatchObject({ cut: 0 })
  })

  it('answers at the deadline the requests that did not finish, and says how many', async () => {
    const { answer } = await inProgress('/work')
    const elapsed = await drain()
    expect(await answer).toEqual({ status: 502, body: '' })
    expect(elapsed).toBeGreaterThan(590)
    expect(elapsed).toBeLessThan(800)
    expect(logged[0]).toMatchObject({ cut: 1 })
  })

  it('announces first: the port stays open and serves', async () => {
    const over = drain({ announceMs: 200 })
    await sleep(100)
    expect(timeline).toEqual([])
    expect(await ask('/quick')).toEqual({ status: 200, body: 'quick' })
    expect(await over).toBeGreaterThan(195)
    expect(timeline).toEqual(['requests told, port closed', 'tunnels over 60', 'cut'])
  })

  it('is not held by a connection kept between two requests, even one that has just become so', async () => {
    const agent = new http.Agent({ keepAlive: true })
    try {
      const busy = new Promise<number>((done, fail) => {
        http.get({ host: '127.0.0.1', port, path: '/work', agent }, (response) => { response.resume(); done(response.statusCode!) }).on('error', fail)
      })
      while (!held.has('/work')) await sleep(2)
      const over = drain({ limits: { quietMs: 5_000, requestsMs: 5_000 } })
      await sleep(50)
      held.get('/work')!.end('whole')
      expect(await busy).toBe(200)
      expect(await over).toBeLessThan(400)
    } finally { agent.destroy() }
  })

  it('cuts what is neither a request in progress nor an idle connection', async () => {
    const socket = await connect('POST /half HTTP/1.1\r\nHost')
    const closed = new Promise<void>((done) => socket.on('close', () => done()))
    const elapsed = await drain()
    await closed
    // Quiet, then the close delay: not the time given to requests.
    expect(elapsed).toBeGreaterThan(290)
    expect(elapsed).toBeLessThan(500)
  })

  it('counts the quiet from the end of the last request', async () => {
    await connect('POST /half HTTP/1.1\r\nHost')
    await inProgress('/work')
    const over = drain({ limits: { quietMs: 300, requestsMs: 5_000 } })
    await sleep(400)
    held.get('/work')!.end('whole')
    expect(await over).toBeGreaterThan(850)
  })

  it('does not wait for a client that keeps its half of a refused upgrade', async () => {
    server.on('upgrade', (_request, socket) => { socket.on('error', () => {}); socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n') })
    const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true })
    sockets.push(socket)
    socket.on('error', () => {})
    socket.resume()
    const refused = new Promise((done) => socket.on('end', done))
    socket.write('GET /automerge HTTP/1.1\r\nHost: h\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    await refused
    expect(await drain()).toBeLessThan(600)
  })

  it('a stop that must not wait cuts at once, during the announcement or the requests', async () => {
    const { answer } = await inProgress('/work')
    const over = drain({ announceMs: 5_000 })
    await sleep(20)
    abort.abort()
    expect(await over).toBeLessThan(200)
    expect((await answer).status).toBe(502)
  })

  it('goes to its end when the tunnels cannot be closed, then says so', async () => {
    tunnels = async () => { throw new Error('tunnel') }
    await expect(drain()).rejects.toThrow('tunnel')
    expect(timeline.at(-1)).toBe('cut')
    expect(server.listening).toBe(false)
  })
})
