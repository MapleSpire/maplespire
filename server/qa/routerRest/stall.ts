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

// What becomes of each request when the ROUTER's own loop is blocked. Run
// by stall.sh. The relay and the pool are the shipped code, the cells stand-ins.
// Every request is numbered. Env: BLOCK_MS (0: control), PER_TICK, VIA (port of a proxy, else direct), ROUTER_PORT.
import { spawn } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { envNumber } from '../../src/envNumber.js'
import { CellPool } from '../../src/syncCells/routerCellPool.js'
import { createRouterHttpHandler } from '../../src/syncCells/routerHttpProxy.js'
import { DraftParentLookup } from '../../src/syncCells/draftParentLookup.js'

const [, self, role = 'router', target] = process.argv
const BLOCK_MS = envNumber('BLOCK_MS', { fallback: 2_500, minimum: 0, maximum: 60_000, integer: true })
const PER_TICK = envNumber('PER_TICK', { fallback: 4, minimum: 1, maximum: 100, integer: true })
const listen = (server: http.Server, port = 0) => new Promise<number>((done) => server.listen(port, '0.0.0.0', () => done((server.address() as AddressInfo).port)))
interface Sent { id: number; write: boolean; at: number; end?: number; status?: number; code?: string; connected?: boolean; body?: string }

if (role === 'cell') {
  // A write takes 100 ms, so some are in progress when the router stalls.
  const ran: number[] = []
  console.log(await listen(http.createServer((request, response) => {
    const id = request.headers['x-id']
    if (id) ran.push(Number(id))
    request.resume()
    setTimeout(() => response.end(JSON.stringify({ cellId: target })), request.method === 'POST' ? 100 : 0)
  })))
  process.on('SIGTERM', () => { console.log(JSON.stringify(ran)); setTimeout(() => process.exit(0), 200) })
} else if (role === 'client') {
  // No deadline of its own: it only stops looking 14 s after the last request.
  const all: Sent[] = []
  let open = 0
  const send = () => {
    const sent: Sent = { id: all.length + 1, write: all.length % 4 === 3, at: Date.now() }
    all.push(sent); open += 1
    const request = http.request({ host: '127.0.0.1', port: Number(target), agent: false, headers: { 'x-id': String(sent.id) }, ...(sent.write ? { method: 'POST', path: '/api/auth/logout' } : { path: '/api/themes' }) }, (response) => {
      let body = ''
      response.on('data', (chunk) => { body += String(chunk) })
      response.on('close', () => { sent.status = response.statusCode!; sent.body = body.slice(0, 120); if (!response.complete) sent.code = 'incomplete'; sent.end = Date.now(); open -= 1 })
    })
    request.on('socket', (socket) => socket.on('connect', () => { sent.connected = true }))
    request.on('error', (error: NodeJS.ErrnoException) => { if (sent.end) return; sent.code = error.code ?? error.message; sent.end = Date.now(); open -= 1 })
    request.end()
  }
  const timer = setInterval(() => { for (let n = 0; n < PER_TICK; n += 1) send() }, 20)
  setTimeout(() => {
    clearInterval(timer)
    const stop = Date.now() + 14_000
    const look = setInterval(() => { if (open === 0 || Date.now() > stop) { clearInterval(look); process.stdout.write(JSON.stringify(all), () => process.exit(0)) } }, 50)
  }, 7_000)
} else {
  const child = (...args: string[]) => spawn(process.execPath, [self!, ...args], { stdio: ['ignore', 'pipe', 'inherit'] })
  const cells = ['a', 'b'].map((id) => { const cell = child('cell', id); const lines: string[] = []; cell.stdout!.on('data', (chunk) => lines.push(String(chunk))); return { id, cell, lines } })
  while (cells.some(({ lines }) => !lines.length)) await new Promise((done) => setTimeout(done, 50))
  const events: string[] = []
  const pool = new CellPool(cells.map(({ id, lines }) => ({ id, url: `http://127.0.0.1:${lines[0]!.trim()}` })), { log: (event: string, fields: { cell?: string; reason?: string }) => events.push(`${event} ${fields.cell} ${fields.reason ?? ''}`.trim()) } as never)
  const handler = createRouterHttpHandler({
    directory: { resolve: () => null, draftParent: () => null, reread: async () => {} },
    draftParents: new DraftParentLookup({ db: null as never, limit: 1 }), partitionOf: () => 0, sampleOwner: () => null, freshOwner: async () => null,
    refreshPlacement: async () => {}, pool, liveness: pool, log: () => {}, onError: () => {},
  } as never)
  pool.start()
  let block: [number, number] = [0, 0]
  let accepted = 0
  const due = Date.now() + 3_500
  const server = http.createServer((request, response) => {
    handler(request, response)
    if (block[0] || Date.now() < due) return
    block = [Date.now(), Date.now()]
    setImmediate(() => { block[0] = Date.now(); while (Date.now() < block[0] + BLOCK_MS) { /* busy */ } block[1] = Date.now() })
  })
  server.on('connection', () => { accepted += 1 })
  const port = await listen(server, envNumber('ROUTER_PORT', { fallback: 0, minimum: 0, maximum: 65_535, integer: true }))
  const client = child('client', process.env.VIA ?? String(port))
  let said = ''
  client.stdout!.on('data', (chunk) => { said += String(chunk) })
  await new Promise((done) => client.on('close', done))
  await Promise.all(cells.map(({ cell }) => new Promise((done) => { cell.on('close', done); cell.kill('SIGTERM') })))
  const ran = new Map<number, number>()
  for (const { lines } of cells) for (const id of JSON.parse(lines.slice(1).join('')) as number[]) ran.set(id, (ran.get(id) ?? 0) + 1)
  const all = JSON.parse(said) as Sent[]
  const table: Record<string, Record<string, number>> = {}
  const slowest: Record<string, number> = {}
  for (const sent of all) {
    const phase = sent.at < block[0] ? 'before' : sent.at <= block[1] ? 'during' : 'after'
    const key = `${phase} ${sent.write ? 'write' : 'read'}`
    const how = sent.end ? `${sent.status ?? sent.code}${sent.status && sent.code ? ' cut' : ''}` : 'no end'
    const where = sent.connected ? 'connected' : 'never connected'
    const runs = ran.get(sent.id) ?? 0
    const what = how === '200' && runs === 1 ? 'ok' : `${how}, ${where}, run by a cell ${runs}x${sent.status && sent.status !== 200 ? ` ${sent.body}` : ''}`
    if (!table[key]) table[key] = {}
    const row = table[key]
    row[what] = (row[what] ?? 0) + 1
    if (sent.end) slowest[key] = Math.max(slowest[key] ?? 0, sent.end - sent.at)
  }
  const failed = all.filter((sent) => sent.status !== 200)
  console.log(JSON.stringify({
    platform: process.platform, blockMs: block[1] - block[0], perSecond: PER_TICK * 50, via: process.env.VIA ? 'nginx' : 'direct', requests: all.length, accepted, table, slowestMs: slowest,
    failedSentAfterStallStartMs: failed.length ? [Math.min(...failed.map((s) => s.at)) - block[0], Math.max(...failed.map((s) => s.at)) - block[0]] : null,
    failedEndedAfterSendMs: failed.length ? [Math.min(...failed.map((s) => (s.end ?? NaN) - s.at)), Math.max(...failed.map((s) => (s.end ?? NaN) - s.at))] : null, events,
  }, null, 1))
  process.exit(0)
}
