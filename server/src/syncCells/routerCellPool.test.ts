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

import type { LookupAddress } from 'node:dns'
import http from 'node:http'
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CELL_PROBES, CellPool, parseRouterCells } from './routerCellPool.js'

/** Real sockets. The names are the test's own: `resolve` is the only fake, so a
 * name can disappear, be slow, or come back at another address. */

const V4: LookupAddress = { address: '127.0.0.1', family: 4 }
const V6: LookupAddress = { address: '::1', family: 6 }
const never = () => new Promise<never>(() => {})
const notFound = () => Promise.reject(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }))

interface Cell {
  id: string | null
  port: number
  ready: number
  health: number
  /** Accepts connections and answers nothing: a blocked event loop. */
  frozen: boolean
  asked: { ready: number; health: number }
  sockets: Set<Socket>
  close(): Promise<void>
}

const cells: Cell[] = []
let pool: CellPool | null = null
let names: Map<string, () => Promise<LookupAddress[]>>
let resolved: string[]
let logged: Array<Record<string, unknown>>

async function cell(id: string | null, at: { port?: number; host?: string } = {}): Promise<Cell> {
  const server = http.createServer((request, response) => {
    if (made.frozen) return
    const kind = request.url === '/api/ready' ? 'ready' : 'health'
    made.asked[kind] += 1
    response.writeHead(made[kind], { 'content-type': 'application/json' })
    response.end(JSON.stringify({ status: 'x', ...(made.id === null ? {} : { cellId: made.id }) }))
  })
  const made: Cell = {
    id, port: 0, ready: 200, health: 200, frozen: false, asked: { ready: 0, health: 0 }, sockets: new Set(),
    close: async () => {
      if (!server.listening) return
      for (const socket of made.sockets) socket.destroy()
      await new Promise<void>((done) => server.close(() => done()))
    },
  }
  server.on('connection', (socket) => {
    made.sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => made.sockets.delete(socket))
  })
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(at.port ?? 0, at.host ?? '127.0.0.1', done) })
  made.port = (server.address() as AddressInfo).port
  cells.push(made)
  return made
}

const url = (name: string, { port }: { port: number }) => `http://${name}.cell:${port}`

/** Each cell under the name `<key>.cell`. */
function open(listed: Record<string, Cell>, options: { timeoutMs?: number; start?: boolean } = {}): CellPool {
  for (const name of Object.keys(listed)) if (!names.has(`${name}.cell`)) names.set(`${name}.cell`, async () => [V4])
  pool = new CellPool(Object.entries(listed).map(([id, at]) => ({ id, url: url(id, at) })), {
    intervalMs: 20, timeoutMs: options.timeoutMs ?? 300,
    resolve: (host) => { resolved.push(host); return names.get(host)!() },
    log: (event, fields) => logged.push({ event, ...fields }),
  })
  if (options.start !== false) pool.start()
  return pool
}

const state = (id: string) => pool!.snapshot().find((entry) => entry.id === id)!
const eventually = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 5_000, interval: 5 })
/** After two more answers of each kind, whatever was in flight is over. */
const nextProbes = async (at: Cell) => {
  const { ready, health } = at.asked
  await eventually(() => { expect(at.asked.ready).toBeGreaterThan(ready + 1); expect(at.asked.health).toBeGreaterThan(health + 1) })
}
const served = (count = 6) => new Set(Array.from({ length: count }, () => pool!.pick(new Set())))

/** One request through the shared address, as the relay and the upgrades do. */
const request = (target: string) => new Promise<string>((done, fail) => {
  const { hostname, port } = new URL(target)
  http.get({ hostname, port, path: '/api/health', agent: false, lookup: pool!.lookupFor(target) }, (response) => {
    let body = ''
    response.on('data', (chunk) => { body += String(chunk) })
    response.on('end', () => done((JSON.parse(body) as { cellId: string }).cellId))
  }).on('error', fail)
})

beforeEach(() => { names = new Map(); resolved = []; logged = [] })
afterEach(async () => {
  await pool?.stop()
  pool = null
  // A probe that outlives `stop` would keep its socket.
  await eventually(() => expect(cells.map((at) => at.sockets.size)).toEqual(cells.map(() => 0)))
  for (const at of cells.splice(0)) await at.close()
})

describe('SYNC_ROUTER_CELLS', () => {
  it('reads id=url in order, in the spelling the cells announce', () => {
    expect(parseRouterCells(undefined)).toEqual([])
    expect(parseRouterCells('  ')).toEqual([])
    expect(parseRouterCells(' Home=http://api:3001/ , home-b=https://api-b ')).toEqual([
      { id: 'home', url: 'http://api:3001' }, { id: 'home-b', url: 'https://api-b' },
    ])
  })

  it.each([
    ['no id', 'http://api:3001'], ['an empty id', '=http://api:3001'], ['not a url', 'a=api:3001'], ['another scheme', 'a=ftp://api'],
    ['a path', 'a=http://api/x'], ['credentials', 'a=http://u:p@api'], ['a query', 'a=http://api?x=1'],
    ['the same id twice', 'a=http://api,A=http://api-b'], ['the same address twice', 'a=http://api:80,b=http://api'],
    ['a hole in the list', 'a=http://api,,b=http://api-b'],
  ])('refuses %s', (_name, value) => {
    expect(() => parseRouterCells(value)).toThrow(/SYNC_ROUTER_CELLS/)
  })
})

describe('the pool of cells', () => {
  it('pins the shipped cadence', () => {
    expect(CELL_PROBES).toEqual({ intervalMs: 1_000, timeoutMs: 1_000, misses: 3 })
  })

  it('serves every listed cell in turn, lease or no lease, and nothing without a list', async () => {
    const [a, b] = [await cell('a'), await cell('b')]
    open({ a, b })
    await nextProbes(a)
    expect(served()).toEqual(new Set([url('a', a), url('b', b)]))
    expect(pool!.pick(new Set([url('a', a)]))).toBe(url('b', b))
    // `exclude` holds what a cell advertises: its trailing slash is the same cell.
    expect(pool!.pick(new Set([`${url('a', a)}/`]))).toBe(url('b', b))
    expect(pool!.pick(new Set([url('a', a), url('b', b)]))).toBeNull()
    expect(new CellPool([], { log: () => {} }).pick(new Set())).toBeNull()
  })

  it('takes a cell out after 3 answers that are not ready, not before, and back after one that is', async () => {
    const [a, b] = [await cell('a'), await cell('b')]
    open({ a, b })
    await nextProbes(a)
    a.ready = a.health = 503
    const from = a.asked.ready
    await eventually(() => expect(state('a').ready).toBe(false))
    expect(a.asked.ready - from).toBeGreaterThanOrEqual(3)
    expect(served()).toEqual(new Set([url('b', b)]))
    // Not ready, and alive: a 503 is an answer, on either path.
    await nextProbes(a)
    expect(pool!.failedProbes(url('a', a))).toBe(0)
    a.ready = 200
    await eventually(() => expect(served()).toEqual(new Set([url('a', a), url('b', b)])))
    expect(logged.map(({ event, cell: id }) => [event, id])).toEqual([['cell_out', 'a'], ['cell_back', 'a']])
  })

  it('counts misses in a row: two between successes keep a cell in, three take it out', async () => {
    const [a, b] = [await cell('a'), await cell('b')]
    open({ a, b }, { start: false })
    Object.defineProperty(a, 'ready', { get: () => (a.asked.ready % 3 === 0 ? 200 : 503) })
    Object.defineProperty(b, 'ready', { get: () => (b.asked.ready % 4 === 0 ? 200 : 503) })
    pool!.start()
    await eventually(() => { expect(a.asked.ready).toBeGreaterThan(12); expect(b.asked.ready).toBeGreaterThan(12) })
    expect(new Set(logged.map((line) => line.cell))).toEqual(new Set(['b']))
    expect(logged[0]).toEqual({ event: 'cell_out', cell: 'b', reason: 'probes' })
  })

  it('a connection that is slow to be made is a missed probe, not a refusal', async () => {
    // TCP connects and TLS never does: for the pool there is no connection yet.
    const silent = createNetServer((socket) => { socket.on('error', () => {}); socket.resume() })
    await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done))
    pool = new CellPool([{ id: 'a', url: `https://127.0.0.1:${(silent.address() as AddressInfo).port}` }], {
      intervalMs: 20, timeoutMs: 60, log: (event, fields) => logged.push({ event, ...fields }),
    })
    pool.start()
    try {
      await eventually(() => expect(logged).toEqual([{ event: 'cell_out', cell: 'a', reason: 'probes' }]))
    } finally {
      await pool.stop()
      await new Promise<void>((done) => silent.close(() => done()))
    }
  })

  it('does not blame the cells for a stall of the ROUTER, however many in a row', async () => {
    const a = await cell('a')
    open({ a }, { timeoutMs: 60 })
    await nextProbes(a)
    // Longer than a probe may last, at every one of them.
    const stalls = setInterval(() => { const until = performance.now() + 90; while (performance.now() < until) { /* busy */ } }, 30)
    try {
      await new Promise((done) => setTimeout(done, 1_500))
    } finally { clearInterval(stalls) }
    expect(logged).toEqual([])
    expect(state('a')).toMatchObject({ ready: true, healthMisses: 0 })
  })

  it('counts each exit under its reason, and each return', async () => {
    const [a, b] = [await cell('a'), await cell('stranger')]
    open({ a, b })
    expect(pool!.metrics()).toEqual({
      unlistedOwners: 0,
      cells: [a, b].map((at, index) => ({ id: 'ab'[index], url: url('ab'[index]!, at), ready: true, returns: 0, exits: { unreachable: 0, probes: 0, identity: 0 } })),
    })
    a.ready = 503
    await eventually(() => expect(logged).toHaveLength(2))
    a.ready = 200
    await eventually(() => expect(state('a').ready).toBe(true))
    pool!.unreached(url('a', a), performance.now())
    await eventually(() => expect(state('a').ready).toBe(true))
    pool!.lookupFor('http://elsewhere.cell:1')
    pool!.lookupFor('http://elsewhere.cell:1')
    const { cells: [first, second], unlistedOwners } = pool!.metrics()
    expect(first).toMatchObject({ ready: true, returns: 2, exits: { unreachable: 1, probes: 1, identity: 0 } })
    expect(second).toMatchObject({ ready: false, returns: 0, exits: { unreachable: 0, probes: 0, identity: 1 } })
    expect(unlistedOwners).toBe(1)
  })

  it('finds a frozen cell, which accepts connections and answers nothing', async () => {
    const [a, b] = [await cell('a'), await cell('b')]
    open({ a, b }, { timeoutMs: 60 })
    await nextProbes(a)
    expect(pool!.failedProbes(url('a', a))).toBe(0)
    a.frozen = true
    await eventually(() => expect(pool!.failedProbes(url('a', a))).toBeGreaterThanOrEqual(3))
    await eventually(() => expect(served()).toEqual(new Set([url('b', b)])))
    // One probe of each kind at a time, whatever the cell does.
    expect(a.sockets.size).toBeLessThanOrEqual(2)
    expect(pool!.failedProbes(`${url('a', a)}/`)).toBeGreaterThanOrEqual(3)
    expect(pool!.failedProbes('http://unlisted:1')).toBe(0)
    expect(pool!.failedProbes('not a url')).toBe(0)
    a.frozen = false
    await eventually(() => expect(pool!.failedProbes(url('a', a))).toBe(0))
    await eventually(() => expect(served().size).toBe(2))
  })

  it('takes a cell out at once when a connection to it fails, and not on an older success', async () => {
    const [a, b] = [await cell('a'), await cell('b')]
    open({ a, b })
    await nextProbes(a)
    // A probe is in flight when the failure is reported: its answer is older.
    let answer = () => {}
    names.set('a.cell', () => new Promise((done) => { answer = () => done([V4]) }))
    await eventually(() => expect(resolved.at(-1)).toBeDefined())
    const held = resolved.filter((name) => name === 'a.cell').length
    await eventually(() => expect(resolved.filter((name) => name === 'a.cell').length).toBeGreaterThan(held))
    // Two intervals: the other probe waits for the same name by now.
    await new Promise((done) => setTimeout(done, 40))
    pool!.unreached(url('a', a), performance.now())
    expect(served()).toEqual(new Set([url('b', b)]))
    const { ready, health } = a.asked
    answer()
    await eventually(() => expect(a.asked.ready + a.asked.health).toBeGreaterThan(ready + health))
    await new Promise((done) => setTimeout(done, 40))
    expect(state('a')).toMatchObject({ ready: false, address: null })
    names.set('a.cell', async () => [V4])
    answer()
    await eventually(() => { answer(); expect(state('a').ready).toBe(true) })
    pool!.unreached('http://unlisted:1', performance.now())
  })

  it('takes a cell out at once when a probe finds its port closed', async () => {
    const [a, b] = [await cell('a'), await cell('b')]
    // Three missed answers would take far longer than this test waits.
    pool = null
    open({ a, b })
    await nextProbes(a)
    await a.close()
    await eventually(() => expect(state('a').ready).toBe(false))
    expect(logged).toEqual([{ event: 'cell_out', cell: 'a', reason: 'unreachable' }])
  })

  it('ignores a failed connection older than the last success: the cell came back meanwhile', async () => {
    const [a, b] = [await cell('a'), await cell('b')]
    open({ a, b })
    const tried = performance.now()
    // The first probe started before `tried`; the second, after it. The third
    // one arrives only once the pool has judged the second: a request the cell
    // received is not yet an answer the pool has read.
    await eventually(() => expect(a.asked.ready).toBeGreaterThanOrEqual(3))
    pool!.unreached(url('a', a), tried)
    expect(state('a')).toMatchObject({ ready: true, address: '127.0.0.1' })
    expect(logged).toEqual([])
    pool!.unreached(url('a', a), performance.now())
    expect(state('a').ready).toBe(false)
  })

  it('a cell that stops accepting connections leaves the pool, but is not dead: it finishes its requests', async () => {
    const [a, b] = [await cell('a'), await cell('b')]
    open({ a, b })
    await nextProbes(a)
    await a.close()
    const from = resolved.length
    await eventually(() => expect(resolved.length).toBeGreaterThan(from + 24))
    expect(state('a').ready).toBe(false)
    expect(pool!.failedProbes(url('a', a))).toBe(0)
    // An address nobody can reach is no closed port: its host is gone.
    names.set('a.cell', async () => [{ address: '255.255.255.255', family: 4 }])
    await eventually(() => expect(pool!.failedProbes(url('a', a))).toBeGreaterThanOrEqual(3))
  })

  it('a cell whose port closed, then whose name is gone, is dead', async () => {
    const a = await cell('a')
    open({ a })
    await nextProbes(a)
    await a.close()
    await eventually(() => expect(state('a').ready).toBe(false))
    expect(pool!.failedProbes(url('a', a))).toBe(0)
    names.set('a.cell', notFound)
    await eventually(() => expect(pool!.failedProbes(url('a', a))).toBeGreaterThanOrEqual(3))
  })

  it('with no cell ready, shares between those that answer; with none, says so', async () => {
    const [a, b, c] = [await cell('a'), await cell('b'), await cell('c')]
    a.ready = b.ready = c.ready = 503
    c.frozen = true
    open({ a, b, c }, { timeoutMs: 60 })
    await eventually(() => expect(pool!.snapshot().map((entry) => entry.ready)).toEqual([false, false, false]))
    await eventually(() => expect(pool!.failedProbes(url('c', c))).toBeGreaterThan(0))
    expect(served()).toEqual(new Set([url('a', a), url('b', b)]))
    a.ready = 200
    await eventually(() => expect(state('a').ready).toBe(true))
    // One is ready: the others are not used, even when it is excluded.
    expect(served()).toEqual(new Set([url('a', a)]))
    expect(pool!.pick(new Set([url('a', a)]))).toBeNull()
    a.frozen = b.frozen = true
    await eventually(() => expect(served()).toEqual(new Set([null])))
  })

  it('does not fall back on a cell whose connection has just failed', async () => {
    const [a, b] = [await cell('a'), await cell('b')]
    a.ready = b.ready = 503
    open({ a, b })
    await eventually(() => expect(pool!.snapshot().map((entry) => entry.ready)).toEqual([false, false]))
    await nextProbes(a)
    pool!.unreached(url('a', a), performance.now())
    expect(served()).toEqual(new Set([url('b', b)]))
  })

  it('names a cell, and gives the first healthy one in the order of the list', async () => {
    const [a, b] = [await cell('a'), await cell('b')]
    open({ a, b })
    await nextProbes(a)
    expect([1, 2, 3].map(() => pool!.first(new Set()))).toEqual(Array(3).fill(url('a', a)))
    expect(pool!.first(new Set([url('a', a)]))).toBe(url('b', b))
    expect(pool!.named('b')).toEqual({ url: url('b', b) })
    for (const unknown of ['', 'c', 'B', url('b', b)]) expect(pool!.named(unknown)).toBeNull()
    a.ready = 503
    await eventually(() => expect(pool!.first(new Set())).toBe(url('b', b)))
    // Asked by name, a sick cell is still the one to ask.
    expect(pool!.named('a')).toEqual({ url: url('a', a) })
  })

  it('a cell under another identity is not the one named, but still serves when nothing else does', async () => {
    const a = await cell('someone-else')
    open({ a })
    await eventually(() => expect(state('a').ready).toBe(false))
    expect(pool!.named('a')).toEqual({ url: null })
    expect(state('a').address).toBeNull()
    // A wrong id in the list must not cut every global route, nor every read.
    expect(pool!.pick(new Set())).toBe(url('a', a))
    expect(pool!.failedProbes(url('a', a))).toBe(0)
    expect(logged).toEqual([{ event: 'cell_out', cell: 'a', reason: 'identity', found: 'someone-else' }])
    a.id = 'a'
    await eventually(() => expect(pool!.named('a')).toEqual({ url: url('a', a) }))
  })

  it('stops with a probe and a name in flight, and asks nothing more', async () => {
    const [a, b] = [await cell('a'), await cell('b')]
    a.frozen = true
    names.set('b.cell', never)
    open({ a, b }, { timeoutMs: 60_000 })
    await eventually(() => expect(a.sockets.size).toBe(2))
    const started = performance.now()
    await pool!.stop()
    expect(performance.now() - started).toBeLessThan(1_000)
    const before = resolved.length
    await new Promise((done) => setTimeout(done, 80))
    expect(resolved.length).toBe(before)
  })
})

describe('names and addresses', () => {
  it('resolves nothing per request once a probe has learned the address', async () => {
    const a = await cell('a')
    open({ a })
    await eventually(() => expect(state('a').address).toBe('127.0.0.1'))
    // From here the name server is silent: a stopped container takes 4 to 13 s.
    names.set('a.cell', never)
    expect(await Promise.all(Array.from({ length: 10 }, () => request(url('a', a))))).toEqual(Array(10).fill('a'))
  })

  it('asks for a name once at a time, whoever waits for it, listed or not', async () => {
    const a = await cell('a')
    let answer = () => {}
    const slow = () => new Promise<LookupAddress[]>((done) => { answer = () => done([V4]) })
    names.set('a.cell', slow)
    names.set('other.cell', slow)
    open({ a }, { start: false })
    for (const name of ['a', 'other']) {
      resolved.length = 0
      const answers = Promise.all(Array.from({ length: 5 }, () => request(url(name, a))))
      await eventually(() => expect(resolved).toEqual([`${name}.cell`]))
      await new Promise((done) => setTimeout(done, 20))
      expect(resolved).toEqual([`${name}.cell`])
      answer()
      expect(await answers).toEqual(Array(5).fill('a'))
    }
    // And again afterwards: a failure or an answer is not kept.
    names.set('other.cell', notFound)
    await expect(request(url('other', a))).rejects.toMatchObject({ code: 'ENOTFOUND' })
    names.set('other.cell', async () => [V4])
    expect(await request(url('other', a))).toBe('a')
  })

  it('leaves the resolution alone when no cell is listed: the shipped router', () => {
    expect(new CellPool([], { log: () => {} }).lookupFor('http://api:3001')).toBeUndefined()
  })

  it('says once that an owner is not in the list', async () => {
    const a = await cell('a')
    open({ a }, { start: false })
    names.set('other.cell', async () => [V4])
    for (let count = 0; count < 3; count += 1) await request(url('other', a))
    expect(logged).toEqual([{ event: 'cell_unlisted', url: url('other', a) }])
  })

  it('forgets an address when a connection to it fails, then learns the new one', async () => {
    const old = await cell('a')
    const moved = await cell('a', { port: old.port, host: '::1' })
    open({ a: old })
    await eventually(() => expect(state('a').address).toBe('127.0.0.1'))
    names.set('a.cell', async () => [V6])
    await old.close()
    pool!.unreached(url('a', old), performance.now())
    expect(state('a').address === null || state('a').address === '::1').toBe(true)
    await eventually(() => expect(state('a')).toMatchObject({ address: '::1', ready: true }))
    expect(await request(url('a', moved))).toBe('a')
  })

  it('follows a name that changes address while the old one still answers', async () => {
    const old = await cell('a')
    await cell('a', { port: old.port, host: '::1' })
    open({ a: old })
    await eventually(() => expect(state('a').address).toBe('127.0.0.1'))
    names.set('a.cell', async () => [V6])
    await eventually(() => expect(state('a').address).toBe('::1'))
  })

  it('does not confirm an address given to another cell', async () => {
    const a = await cell('a')
    open({ a })
    await eventually(() => expect(state('a').address).toBe('127.0.0.1'))
    // Docker gave the address of a stopped `a` to `b`; the name of `a` is gone.
    names.set('a.cell', notFound)
    a.id = 'b'
    await eventually(() => expect(state('a')).toMatchObject({ address: null, ready: false }))
    await eventually(() => expect(pool!.failedProbes(url('a', a))).toBeGreaterThanOrEqual(3))
    expect(pool!.pick(new Set())).toBeNull()
  })

  it.each([['fails', notFound], ['does not answer', never]])('a name server that %s takes no living cell out', async (_name, broken) => {
    const [a, b] = [await cell('a'), await cell('b')]
    open({ a, b })
    await eventually(() => expect(pool!.snapshot().every((entry) => entry.address)).toBe(true))
    names.set('a.cell', broken)
    names.set('b.cell', broken)
    for (let round = 0; round < 3; round += 1) await nextProbes(a)
    expect(pool!.snapshot()).toEqual(['a', 'b'].map((id) => ({ id, ready: true, readyMisses: 0, healthMisses: 0, address: '127.0.0.1' })))
    expect(pool!.failedProbes(url('a', a))).toBe(0)
    expect(logged).toEqual([])
  })

  it('a name that is gone, with no address learned, is a missed probe', async () => {
    const a = await cell('a')
    names.set('a.cell', notFound)
    open({ a })
    await eventually(() => expect(pool!.failedProbes(url('a', a))).toBeGreaterThanOrEqual(3))
    // Each kind of probe has a count of its own.
    await eventually(() => expect(logged).toEqual([{ event: 'cell_out', cell: 'a', reason: 'probes' }]))
    expect(pool!.pick(new Set())).toBeNull()
  })
})
