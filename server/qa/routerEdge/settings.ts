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
 * Which `proxy_connect_timeout` and `max_fails` nginx should use towards two
 * routers. A real nginx with the shipped template, two stand-ins for the routers
 * (node:http, as the real one: what nginx sees is a listening socket and a loop
 * that runs or not), an open-loop load of reads and NUMBERED writes.
 * Run by settings.sh, one network per arm. ROLE=router | driver.
 */
import http from 'node:http'
import { envNumber } from '../../src/envNumber.js'

const role = process.env.ROLE
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

if (role === 'router') {
  const executed: number[] = []
  let resets = 0
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://x')
    if (url.pathname === '/api/control/block') {
      const until = Date.now() + Number(url.searchParams.get('ms'))
      res.end('blocking')
      setTimeout(() => { while (Date.now() < until); }, 20)
    } else if (url.pathname === '/api/control/reset') {
      resets = Number(url.searchParams.get('count'))
      res.end('armed')
    } else if (url.pathname === '/api/control/executed') {
      res.end(JSON.stringify(executed))
    } else if (resets > 0 && req.method === 'GET') {
      resets -= 1
      req.socket.destroy()
    } else {
      req.resume().on('end', () => {
        if (req.method === 'POST') executed.push(Number(url.searchParams.get('n')))
        setTimeout(() => res.end('ok'), 5)
      })
    }
  })
  process.on('SIGTERM', () => { server.close(() => process.exit(0)) })
  server.listen(3010)
} else {
  const [edge, a, b] = [process.env.EDGE!, process.env.ROUTER_A!, process.env.ROUTER_B!]
  const rate = envNumber('RATE', { fallback: 600, minimum: 1, maximum: 10_000, integer: true })
  interface Sample { at: number, ms: number, status: number, write: number | null }
  const samples: Sample[] = []
  const inFlight = new Set<Promise<void>>()
  let sequence = 0
  const call = (host: string, port: number, path: string, method = 'GET') => new Promise<{ status: number, body: string }>((resolve) => {
    // No agent: a connection each, as many browsers behind one tunnel are not.
    const req = http.request({ host, port, path, method, agent: false, timeout: 90_000 }, (res) => {
      let body = ''
      res.setEncoding('utf8').on('data', (chunk) => { body += chunk }).on('end', () => resolve({ status: res.statusCode!, body })).on('error', () => resolve({ status: -1, body }))
    })
    req.on('timeout', () => req.destroy()).on('error', () => resolve({ status: 0, body: '' })).end()
  })
  const started = Date.now()
  const now = () => Date.now() - started
  const fire = () => {
    const at = now()
    const write = sequence++ % 10 < 3 ? sequence : null
    const done = call(edge, 80, write === null ? '/api/read' : `/api/write?n=${write}`, write === null ? 'GET' : 'POST')
      .then(({ status }) => { samples.push({ at, ms: now() - at, status, write }) })
    inFlight.add(done)
    void done.finally(() => inFlight.delete(done))
  }
  let sent = 0
  const load = setInterval(() => { for (const due = (now() / 1000) * rate; sent < due; sent += 1) fire() }, 5)

  // settings.sh stops and kills router A when it reads these lines.
  const windows: { name: string, from: number, to: number }[] = []
  const scenario = async (name: string, ms: number, act?: () => Promise<unknown>) => {
    const from = now()
    console.error(`SCENARIO ${name}`)
    await act?.()
    await sleep(ms)
    windows.push({ name, from, to: now() })
  }
  const wanted = (process.env.SCENARIOS ?? 'calm,block,reset,kill,stop').split(',')
  await sleep(3_000)
  const table: Record<string, () => Promise<void>> = {
    calm: () => scenario('calm', 4_000),
    // One router serves nobody for 2.5 s: a collection, a large JSON.
    block: () => scenario('block', 12_000, () => call(a, 3010, '/api/control/block?ms=2500')),
    // Both routers are well, each one breaks ONE connection, one second apart.
    reset: () => scenario('reset', 12_000, async () => {
      await call(a, 3010, '/api/control/reset?count=1')
      await sleep(1_000)
      await call(b, 3010, '/api/control/reset?count=1')
    }),
    kill: () => scenario('kill', 14_000),
    stop: () => scenario('stop', 12_000),
    // The router never comes back: what does it hold, and for how long?
    freeze: () => scenario('freeze', 100_000, () => call(a, 3010, '/api/control/block?ms=100000')),
  }
  for (const name of wanted) await table[name]!()
  clearInterval(load)
  await Promise.all(inFlight)

  // A killed router takes its list with it: the writes it executed and answered
  // cannot be counted there, so `missing` is read outside the kill window only.
  const executed = (await Promise.all([a, b].map(async (host) => {
    const { body } = await call(host, 3010, '/api/control/executed')
    return body ? JSON.parse(body) as number[] : []
  }))).flat()
  const counts = new Map<number, number>()
  for (const n of executed) counts.set(n, (counts.get(n) ?? 0) + 1)
  const percentile = (values: number[], p: number) => values.length ? values.sort((x, y) => x - y)[Math.min(values.length - 1, Math.floor(values.length * p))]! : null
  const result = windows.map(({ name, from, to }) => {
    const inside = samples.filter(({ at }) => at >= from && at < to)
    const failed = inside.filter(({ status }) => status !== 200)
    const statuses: Record<string, number> = {}
    for (const { status, write } of failed) statuses[`${write === null ? 'read' : 'write'} ${status}`] = (statuses[`${write === null ? 'read' : 'write'} ${status}`] ?? 0) + 1
    return {
      name, requests: inside.length, failed: statuses,
      p50: percentile(inside.map(({ ms }) => ms), 0.5), p99: percentile(inside.map(({ ms }) => ms), 0.99), max: Math.max(...inside.map(({ ms }) => ms)),
      over1s: inside.filter(({ ms }) => ms > 1_000).length, over10s: inside.filter(({ ms }) => ms > 10_000).length,
      twice: inside.filter(({ write }) => write !== null && (counts.get(write) ?? 0) > 1).length,
      // Refused by nginx as never delivered, and executed all the same.
      failedButExecuted: failed.filter(({ write }) => write !== null && counts.has(write)).length,
    }
  })
  console.log(JSON.stringify({ arm: process.env.ARM, rate, result }))
}
