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
 * what relaying HTTP costs the router process, before that code exists.
 *
 * Three processes, one file (`ROLE`), each in its own container (`run.sh`):
 *   cell    a stand-in: fixed-size answers and WebSocket rooms. No Express, no
 *           Automerge, no PostgreSQL. It says nothing about a cell's own cost.
 *   router  the PRODUCT's upgrade handler, with fixed routes, plus a PROTOTYPE
 *           streaming HTTP relay. The prototype has no deadline, cap or retry.
 *   driver  open-loop HTTP load and 200 WebSockets; it reads the router's event
 *           loop over a control port, and its own, which qualifies the run.
 *
 * One connection per request on both hops: what the design proposes towards the
 * cell, and what nginx does towards its upstream without `keepalive`.
 */

import { createHash } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { lookup } from 'node:dns/promises'
import os from 'node:os'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import WebSocket, { WebSocketServer } from 'ws'
import { envNumber } from '../../src/envNumber.js'
import { createOwnerAwareWsUpgradeHandler } from '../../src/syncCells/ownerAwareWsRouter.js'
import { proxyWorkspaceHttpRequest } from '../../src/syncCells/httpProxy.js'

const CELL_PORT = 3001
const ROUTER_PORT = 3010
const CONTROL_PORT = 3011
const SMALL = 2_048
const MEDIUM = 100 * 1024
const LARGE = 1024 * 1024
const ROOMS = 2
const CLIENTS_PER_ROOM = 100
const WRITERS_PER_ROOM = 10
const FRAME_BYTES = 512

const round = (value: number) => Math.round(value * 100) / 100
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
function summary(values: number[]) {
  if (values.length === 0) return { samples: 0 }
  const sorted = [...values].sort((left, right) => left - right)
  const at = (q: number) => round(sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!)
  return { samples: sorted.length, p50: at(0.5), p99: at(0.99), max: round(sorted.at(-1)!) }
}

/** A JSON document of about `bytes`, made of many small objects: the shape that
 * costs the most to parse for its size. */
function jsonBody(bytes: number): Buffer {
  const rows: string[] = []
  let size = 0
  for (let index = 0; size < bytes - 100; index += 1) {
    const row = `{"id":"object-${index}","x":${index % 997},"y":${index % 991},"on":true}`
    rows.push(row)
    size += row.length + 1
  }
  return Buffer.from(`{"landscapeId":"room-0","items":[${rows.join(',')}]}`)
}

/** Event loop of this process between two reads. */
function loopMeter() {
  const histogram = monitorEventLoopDelay({ resolution: 10 })
  histogram.enable()
  let utilization = performance.eventLoopUtilization()
  let cpu = process.cpuUsage()
  let since = performance.now()
  return () => {
    const now = performance.now()
    const used = process.cpuUsage(cpu)
    const loop = performance.eventLoopUtilization(utilization)
    const answer = {
      samples: histogram.count,
      p50Ms: round(histogram.percentile(50) / 1e6),
      p99Ms: round(histogram.percentile(99) / 1e6),
      maxMs: round(histogram.max / 1e6),
      utilization: round(loop.utilization),
      cpuPercent: round((used.user + used.system) / 10 / (now - since)),
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
    }
    histogram.reset()
    utilization = performance.eventLoopUtilization()
    cpu = process.cpuUsage()
    since = now
    return answer
  }
}
type Loop = ReturnType<ReturnType<typeof loopMeter>>

// ---------------------------------------------------------------- cell

function cell(): void {
  const answers = new Map([SMALL, MEDIUM, LARGE].map((size) => [String(size), Buffer.alloc(size, 'a')]))
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://cell.invalid')
    if (url.pathname === '/hang') { request.resume(); return }
    if (request.method === 'POST') {
      const hash = createHash('sha256')
      request.on('data', (chunk: Buffer) => hash.update(chunk))
      request.on('end', () => response.end(hash.digest('hex')))
      return
    }
    const body = answers.get(url.searchParams.get('size') ?? '')
    if (!body) { response.writeHead(404).end(); return }
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length })
    response.end(body)
  })
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false })
  const rooms = new Map<string, Set<WebSocket>>()
  server.on('upgrade', (request, socket, head) => {
    const room = new URL(request.url ?? '/', 'http://cell.invalid').searchParams.get('landscapeId') ?? ''
    sockets.handleUpgrade(request, socket, head, (client) => {
      const members = rooms.get(room) ?? new Set<WebSocket>()
      rooms.set(room, members)
      members.add(client)
      client.on('close', () => members.delete(client))
      client.on('error', () => client.terminate())
      client.on('message', (data) => { for (const member of members) member.send(data as Buffer) })
    })
  })
  server.listen(CELL_PORT, '0.0.0.0')
}

// -------------------------------------------------------------- router

async function router(): Promise<void> {
  const host = process.env.CELL_HOST!
  const address = (await lookup(host)).address
  const byAddress = `http://${address}:${CELL_PORT}`
  const byName = `http://${host}:${CELL_PORT}`
  const read = loopMeter()
  let inFlight = 0
  let inFlightMax = 0
  const parseMs: number[] = []

  const relay = (request: IncomingMessage, response: ServerResponse, target: string, held?: Buffer) => {
    const headers = { ...request.headers }
    delete headers.connection
    delete headers['transfer-encoding']
    if (held) headers['content-length'] = String(held.length)
    const base = new URL(target)
    inFlight += 1
    inFlightMax = Math.max(inFlightMax, inFlight)
    const upstream = http.request({
      hostname: base.hostname, port: base.port, method: request.method, path: request.url, headers, agent: false,
    })
    let waiting = true
    const answered = () => { if (waiting) { waiting = false; inFlight -= 1 } }
    upstream.once('close', answered)
    upstream.once('error', () => {
      if (response.headersSent) response.destroy()
      else response.writeHead(502).end()
    })
    upstream.once('response', (answer) => {
      answered()
      const { connection: _connection, 'transfer-encoding': _encoding, ...rest } = answer.headers
      response.writeHead(answer.statusCode ?? 502, rest)
      answer.once('error', () => response.destroy())
      answer.pipe(response)
    })
    response.once('close', () => { if (!response.writableEnded) upstream.destroy() })
    if (held) upstream.end(held)
    else request.pipe(upstream)
  }

  const server = http.createServer((request, response) => {
    const path = request.url ?? '/'
    if (path.startsWith('/product')) {
      void proxyWorkspaceHttpRequest({ request, response, advertiseUrl: byAddress, sourceCellId: 'bench' })
      return
    }
    if (path.startsWith('/name')) { relay(request, response, byName); return }
    if (!path.startsWith('/parse')) { relay(request, response, byAddress); return }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const started = performance.now()
      const body = Buffer.concat(chunks)
      const key = (JSON.parse(body.toString('utf8')) as { landscapeId?: string }).landscapeId
      parseMs.push(performance.now() - started)
      if (key !== 'room-0') { response.writeHead(400).end(); return }
      relay(request, response, byAddress, body)
    })
  })

  const owner = { partition: 0, cellId: 'bench', token: 'bench', advertiseUrl: byAddress }
  const upgrade = createOwnerAwareWsUpgradeHandler({
    partitionCount: 1,
    partitionOf: () => 0,
    resolveWorkspace: (requested) => requested,
    residentOwner: () => owner as never,
    resolveOwner: async () => owner as never,
    refreshPlacement: async () => undefined,
  })
  server.on('upgrade', (request, socket, head) => { void upgrade(request, socket, head) })
  server.listen(ROUTER_PORT, '0.0.0.0')

  let blocker: ReturnType<typeof setInterval> | undefined
  http.createServer((request, response) => {
    if (request.url === '/block') {
      // The positive control: the meter must see a loop that really stalls.
      blocker = setInterval(() => { const end = performance.now() + 150; while (performance.now() < end); }, 500)
    } else if (request.url === '/unblock') clearInterval(blocker)
    response.end(JSON.stringify({ loop: read(), inFlight, inFlightMax, parseMs: summary(parseMs) }))
    inFlightMax = inFlight
    parseMs.length = 0
  }).listen(CONTROL_PORT, '0.0.0.0')
}

// -------------------------------------------------------------- driver

interface RouterReport { loop: Loop; inFlight: number; inFlightMax: number; parseMs: ReturnType<typeof summary> }

function ask(host: string, port: number, path: string, body?: Buffer): Promise<{ ms: number; status: number; bytes: number; text: string }> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const request = http.request({
      host, port, path, method: body ? 'POST' : 'GET', agent: false,
      headers: body ? { 'content-type': 'application/json', 'content-length': body.length } : {},
    }, (response) => {
      let bytes = 0
      const tail: Buffer[] = []
      response.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes < 100_000) tail.push(chunk) })
      response.once('error', reject)
      response.once('end', () => resolve({
        ms: performance.now() - started, status: response.statusCode ?? 0, bytes, text: Buffer.concat(tail).toString('utf8'),
      }))
    })
    request.setTimeout(30_000, () => request.destroy(new Error('timeout')))
    request.once('error', reject)
    request.end(body)
  })
}

async function driver(): Promise<void> {
  const cellHost = (await lookup(process.env.CELL_HOST!)).address
  const routerHost = (await lookup(process.env.ROUTER_HOST!)).address
  const seconds = envNumber('SECONDS_PER_ARM', { fallback: 20, minimum: 1, maximum: 600, integer: true })
  const rounds = envNumber('ROUNDS', { fallback: 3, minimum: 1, maximum: 20, integer: true })
  const scale = envNumber('PAIR_SCALE', { fallback: 1, minimum: 0.01, maximum: 10 })
  const body = jsonBody(LARGE)
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const control = async (path = '/read') => JSON.parse((await ask(routerHost, CONTROL_PORT, path)).text) as RouterReport
  const readOwnLoop = loopMeter()
  const startedAt = new Date().toISOString()
  const failures: string[] = []

  // 1. One request at a time, the paths alternating inside each pass so that a
  // drift of the host reaches all of them.
  const pairs: Record<string, unknown> = {}
  const paths = { direct: [cellHost, CELL_PORT, '/d'], relay: [routerHost, ROUTER_PORT, '/r'],
    relayByName: [routerHost, ROUTER_PORT, '/name'], productRelay: [routerHost, ROUTER_PORT, '/product'],
    relayParsed: [routerHost, ROUTER_PORT, '/parse'] } as const
  const pass = async (label: string, names: (keyof typeof paths)[], samples: number, size: number, post?: Buffer) => {
    const times = new Map(names.map((name) => [name, [] as number[]]))
    for (let index = 0; index < samples + 20; index += 1) {
      for (let turn = 0; turn < names.length; turn += 1) {
        const name = names[(index + turn) % names.length]!
        const [host, port, path] = paths[name]
        const answer = await ask(host, port, `${path}?size=${size}`, post)
        if (answer.status !== 200 || (post ? answer.text !== bodyHash : answer.bytes !== size)) {
          throw new Error(`${label}/${name}: status ${answer.status}, ${answer.bytes} bytes`)
        }
        if (index >= 20) times.get(name)!.push(answer.ms)
      }
    }
    pairs[label] = Object.fromEntries(names.map((name) => [name, summary(times.get(name)!)]))
  }
  await pass('get2k', ['direct', 'relay', 'relayByName', 'productRelay'], Math.round(2_000 * scale), SMALL)
  await pass('get100k', ['direct', 'relay', 'productRelay'], Math.round(500 * scale), MEDIUM)
  await pass('get1m', ['direct', 'relay', 'productRelay'], Math.round(300 * scale), LARGE)
  await pass('post1m', ['direct', 'relay', 'relayParsed'], Math.round(300 * scale), LARGE, body)

  // 2. The fleet profile's connections, through the product's handler.
  const roundTrips: number[] = []
  let frames = 0
  const clients = await Promise.all(Array.from({ length: ROOMS * CLIENTS_PER_ROOM }, (_, index) =>
    new Promise<WebSocket>((resolve, reject) => {
      const client = new WebSocket(`ws://${routerHost}:${ROUTER_PORT}/automerge?landscapeId=room-${index % ROOMS}&versionId=v`, { perMessageDeflate: false })
      client.once('open', () => resolve(client))
      client.once('error', reject)
      client.on('close', () => failures.push(`websocket ${index} closed`))
      client.on('message', (data) => {
        frames += 1
        const frame = data as Buffer
        if (frame.readUInt32BE(0) === index) roundTrips.push(performance.now() - frame.readDoubleBE(4))
      })
    })))
  // Spread over the second: written together, every frame would miss a stall.
  const writers: ReturnType<typeof setInterval>[] = []
  const write = (client: WebSocket, index: number) => {
    const frame = Buffer.alloc(FRAME_BYTES)
    frame.writeUInt32BE(index, 0)
    frame.writeDoubleBE(performance.now(), 4)
    client.send(frame)
  }
  for (const [index, client] of clients.slice(0, ROOMS * WRITERS_PER_ROOM).entries()) {
    writers.push(setInterval(() => write(client, index), 1_000))
    await sleep(1_000 / (ROOMS * WRITERS_PER_ROOM))
  }

  // 3. Open loop: a request leaves at its time whether or not the last is back,
  // so a slow router shows as latency and not as a lower rate.
  interface Arm { name: string; reads: number; streamed?: number; parsed?: number; hang?: number; block?: boolean }
  const arms: Arm[] = [
    { name: 'ws-only', reads: 0 }, { name: 'reads-50', reads: 50 }, { name: 'reads-200', reads: 200 },
    { name: 'reads-500', reads: 500 }, { name: 'reads-1000', reads: 1_000 },
    { name: 'bodies-streamed-20', reads: 200, streamed: 20 }, { name: 'bodies-parsed-5', reads: 200, parsed: 5 },
    { name: 'bodies-parsed-20', reads: 200, parsed: 20 },
    { name: 'frozen-cell-256', reads: 200, hang: 256 }, { name: 'frozen-cell-1024', reads: 200, hang: 1_024 },
    { name: 'control-blocked', reads: 50, block: true },
  ]
  const run = async (arm: Arm, pass: number) => {
    const times = { read: [] as number[], body: [] as number[] }
    let offered = 0
    let errors = 0
    const pending = new Set<Promise<void>>()
    const fire = (kind: 'read' | 'body', path: string, post?: Buffer, size = SMALL) => {
      offered += 1
      const flight = ask(routerHost, ROUTER_PORT, path, post).then((answer) => {
        if (answer.status !== 200 || (post ? answer.text !== bodyHash : answer.bytes !== size)) errors += 1
        else times[kind].push(answer.ms)
      }, () => { errors += 1 }).finally(() => { pending.delete(flight) })
      pending.add(flight)
    }
    const hung = Array.from({ length: arm.hang ?? 0 }, () => {
      const request = http.get({ host: routerHost, port: ROUTER_PORT, path: '/hang', agent: false })
      request.on('error', () => undefined)
      return request
    })
    await sleep(1_000)
    await control(arm.block ? '/block' : '/read')
    readOwnLoop(); roundTrips.length = 0; frames = 0
    const started = performance.now()
    const sent = { reads: 0, streamed: 0, parsed: 0 }
    while (performance.now() - started < seconds * 1_000) {
      const elapsed = (performance.now() - started) / 1_000
      for (; sent.reads < elapsed * arm.reads; sent.reads += 1) {
        // One read in ten is 100 kB, the others 2 kB.
        const size = sent.reads % 10 === 9 ? MEDIUM : SMALL
        fire('read', `/r?size=${size}`, undefined, size)
      }
      for (; sent.streamed < elapsed * (arm.streamed ?? 0); sent.streamed += 1) fire('body', '/r', body)
      for (; sent.parsed < elapsed * (arm.parsed ?? 0); sent.parsed += 1) fire('body', '/parse', body)
      await sleep(5)
    }
    const measured = (performance.now() - started) / 1_000
    await Promise.all(pending)
    const report = await control(arm.block ? '/unblock' : '/read')
    const own = readOwnLoop()
    const wsFrames = frames
    const result = { arm: arm.name, pass, offeredPerSecond: round(offered / measured), errors, readMs: summary(times.read),
      bodyMs: summary(times.body), webSocketMs: summary(roundTrips), webSocketFrames: wsFrames, router: report, driverLoop: own }
    for (const request of hung) request.destroy()
    await sleep(1_000)
    console.error(JSON.stringify(result))
    return result
  }
  const results: Awaited<ReturnType<typeof run>>[] = []
  for (let pass = 0; pass < rounds; pass += 1) {
    // A different order each pass: an arm must not always follow the same one.
    const shift = pass * 4 % arms.length
    for (const arm of [...arms.slice(shift), ...arms.slice(0, shift)]) results.push(await run(arm, pass))
  }
  for (const writer of writers) clearInterval(writer)
  for (const client of clients) { client.removeAllListeners('close'); client.terminate() }
  await sleep(500)
  const final = await control()

  const controls = results.filter((result) => result.arm === 'control-blocked')
  const others = results.filter((result) => result.arm !== 'control-blocked')
  const checks = {
    meterSeesABlockedLoop: controls.length === rounds && controls.every((result) => result.router.loop.p99Ms > 100),
    webSocketsSeeABlockedLoop: controls.every((result) => ((result.webSocketMs as { p99?: number }).p99 ?? 0) > 100),
    rateWasOffered: others.every((result) => {
      const arm = arms.find((entry) => entry.name === result.arm)!
      return result.offeredPerSecond >= 0.98 * (arm.reads + (arm.streamed ?? 0) + (arm.parsed ?? 0))
    }),
    driverNotSaturated: others.every((result) => result.driverLoop.p99Ms < 50),
    frozenRequestsWereHeld: others.filter((result) => result.arm.startsWith('frozen-cell-'))
      .every((result) => result.router.inFlight === Number(result.arm.slice('frozen-cell-'.length))),
    webSocketsDelivered: others.every((result) => result.webSocketFrames >= 0.9 * ROOMS * WRITERS_PER_ROOM * CLIENTS_PER_ROOM * seconds),
    nothingLeftInFlight: final.inFlight === 0,
    noUnexpectedClose: failures.length === 0,
  }
  console.log(JSON.stringify({
    measure: 'router departure figures', startedAt, finishedAt: new Date().toISOString(),
    host: { node: process.version, platform: process.platform, cpus: os.cpus().length, load: os.loadavg() },
    profile: { seconds, rounds, rooms: ROOMS, clientsPerRoom: CLIENTS_PER_ROOM, writersPerRoom: WRITERS_PER_ROOM, frameBytes: FRAME_BYTES, bodyBytes: body.length },
    checks, instrumentValid: Object.values(checks).every(Boolean), failures, pairs, results, final,
  }, null, 1))
  process.exit(Object.values(checks).every(Boolean) ? 0 : 1)
}

const role = process.env.ROLE
if (role === 'cell') cell()
else if (role === 'router') await router()
else if (role === 'driver') await driver()
else throw new Error('ROLE must be cell, router or driver')
