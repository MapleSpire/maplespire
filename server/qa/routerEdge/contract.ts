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
 * What the text gates cannot say of docker/nginx: how a real nginx and a
 * real Express read the same target. No clock in it. Run by contract.sh.
 * ROLE=upstream (an Express that answers what it got) | driver.
 */
import net from 'node:net'
import express from 'express'

if (process.env.ROLE === 'upstream') {
  const app = express()
  let connections = 0
  // As the cell declares it (server/src/index.ts): no option, so any case and a
  // slash at the end are the same route.
  app.get('/api/health/pools', (_req, res) => { res.json({ census: true }) })
  // A router that receives a request, does the work, and cuts instead of answering.
  let cut = 0
  app.all('/api/cut', (req, res) => { req.resume().on('end', () => { cut += 1; res.socket!.destroy() }) })
  app.get('/api/cuts', (_req, res) => { res.json(cut) })
  app.use(express.text({ type: () => true }), (req, res) => { res.json({ from: process.env.NAME, url: req.url, headers: req.headers, connections, body: req.body }) })
  app.listen(3010).on('connection', () => { connections += 1 })
} else {
  /** Byte for byte: a URL parser would repair the targets under test. */
  const raw = (host: string, port: number, target: string, headers = '', method = 'GET') => new Promise<{ status: number, body: string }>((resolve, reject) => {
    const socket = net.connect(port, host, () => socket.write(Buffer.from(`${method} ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${headers}\r\n`, 'latin1')))
    let text = ''
    socket.setTimeout(10_000, () => socket.destroy(new Error(`no answer to ${target}`)))
    socket.setEncoding('latin1').on('data', (chunk) => { text += chunk }).on('error', reject)
      .on('close', () => resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0), body: text.slice(text.indexOf('\r\n\r\n') + 4) }))
  })
  const failures: string[] = []
  const check = (label: string, ok: boolean, detail: unknown = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` ${JSON.stringify(detail)}`}`); if (!ok) failures.push(label) }
  const [direct, edges, old] = [process.env.UPSTREAM!, process.env.EDGES!.split(','), process.env.OLD_EDGE!]

  const targets = ['/api/health/pools', '/api/health/pools/', '/api/Health/POOLS', '/api/health/pools?x=1', '/api/health/pools#x', '/api/health\\pools#x', '/api/health\\pools\\#x', '/api/health/pools\u00a0', '/api//health//pools', '/api/x/../health/pools', '/api/health/./pools', '/api/health/%70ools', '/api/health%2Fpools', '/api/health%5Cpools', '/x/../api/health/pools', '/api/health/pools/.']
  const leaks = async (host: string, port: number) => {
    const found: string[] = []
    for (const target of targets) if ((await raw(host, port, target)).body.includes('census')) found.push(target)
    return found
  }
  const open = await leaks(direct, 3010)
  console.log(`Express itself answers: ${JSON.stringify(open)}`)
  check('the witness: Express reads more than one spelling', open.length > 1, open)
  const before = await leaks(old, 80)
  check('the witness: an exact match in nginx lets some of them through', before.length > 0, before)
  console.log(`  through the exact match: ${JSON.stringify(before)}`)
  for (const edge of edges) check(`${edge}: the census is closed on every spelling`, (await leaks(edge, 80)).length === 0, await leaks(edge, 80))

  const internal = ['x-maplespire-sync-routed', 'x-maplespire-sync-http-routed', 'x-maplespire-sync-route', 'x-maplespire-sync-bench-unrouted', 'X-MapleSpire-Sync-Routed']
  const spoofed = `${internal.map((name) => `${name}: 1\r\n`).join('')}CF-Connecting-IP: 203.0.113.9\r\nX-Forwarded-Proto: https\r\nX-Kept: yes\r\n`
  for (const edge of edges) {
    for (const path of ['/api/read', '/mcp', '/.well-known/oauth-protected-resource', '/automerge']) {
      const { headers } = JSON.parse((await raw(edge, 80, path, spoofed)).body.replace(/^[0-9a-f]+\r\n|\r\n0\r\n\r\n$/g, '')) as { headers: Record<string, string> }
      const passed = Object.keys(headers).filter((name) => name.startsWith('x-maplespire-sync-'))
      check(`${edge} ${path}: no internal header gets in`, passed.length === 0, passed)
      check(`${edge} ${path}: the ordinary ones do`, headers['x-kept'] === 'yes' && headers['x-real-ip'] === '203.0.113.9' && headers['x-forwarded-proto'] === 'https' && headers.connection === 'close', headers)
    }
  }
  const answers = [] as { from: string, connections: number }[]
  for (let index = 0; index < 20; index += 1) answers.push(JSON.parse((await raw(edges[0]!, 80, '/api/read')).body.replace(/^[0-9a-f]+\r\n|\r\n0\r\n\r\n$/g, '')))
  check('both routers serve', new Set(answers.map(({ from }) => from)).size === 2, answers.map(({ from }) => from))
  const first = answers.filter(({ from }) => from === answers[0]!.from)
  check('one connection per request', first.at(-1)!.connections - first[0]!.connections >= first.length - 1, first.map(({ connections }) => connections))
  // Nothing sent: the other router. Something sent: never, for a write.
  const executions = async (edge: string, method: string) => {
    const total = async () => {
      let sum = 0
      for (const host of [direct, process.env.UPSTREAM_B!]) sum += Number((await raw(host, 3010, '/api/cuts')).body)
      return sum
    }
    const before = await total()
    const { status } = await raw(edge, 80, '/api/cut', method === 'GET' ? '' : 'Content-Length: 0\r\n', method)
    return { status, times: await total() - before }
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const { status, times } = await executions(process.env.CUT_EDGE!, method)
    check(`${method} cut after it was received: 502, and it ran once`, status === 502 && times === 1, { status, times })
  }
  const read = await executions(process.env.CUT_EDGE!, 'GET')
  check('GET is sent to the other router', read.times === 2, read)
  const replayed = await executions(process.env.REPLAY_EDGE!, 'POST')
  check('the witness: with non_idempotent a POST runs twice', replayed.times === 2, replayed)
  const put = await executions(process.env.REPLAY_EDGE!, 'PUT')
  check('the witness: without @once a PUT runs twice', put.times === 2, put)
  // What @once must not lose: the body, and the target byte for byte.
  const echoed = await raw(edges[0]!, 80, '/api/a%2Fb/%C3%A9?x=%20y', 'X-Kept: yes\r\nContent-Length: 5\r\n\r\nhello', 'PUT')
  const echo = JSON.parse(echoed.body.replace(/^[0-9a-f]+\r\n|\r\n0\r\n\r\n$/g, '')) as { url: string, headers: Record<string, string>, body: string }
  check('PUT keeps its target, its body and its headers', echo.url === '/api/a%2Fb/%C3%A9?x=%20y' && echo.body === 'hello' && echo.headers['x-kept'] === 'yes', echo)
  console.log(failures.length ? `${failures.length} FAILED` : 'all passed')
  process.exit(failures.length ? 1 : 0)
}
