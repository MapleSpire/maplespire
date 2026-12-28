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
 * A stranger that answers 200 `{}` to everything, as `providerErrors.test.ts`
 * has, holds the port a test chose for its server.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { claimPort, isOwnServerReady, TEST_PORTS, untilOwnServerReady } from './ownServer.js'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const cleanups: (() => unknown)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function stranger(port = 0, answer = {}) {
  let hits = 0
  const server = http.createServer((_request, response) => {
    hits += 1
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => { server.closeAllConnections(); server.close() })
  return { port: (server.address() as AddressInfo).port, hits: () => hits }
}

/** A child that runs this code, with `port` and the two lines of the real servers at hand. */
function child(port: number, code: string) {
  const running: ChildProcess = spawn(process.execPath, ['-e', `
    const port = ${port}
    const cell = () => console.log('MapleSpire sync server running on http://localhost:' + port)
    const router = () => console.log(JSON.stringify({ event: 'sync.router.ready', port, partitionCount: 1 }))
    const serve = (status, said) => require('node:http').createServer((q, r) => { r.statusCode = status(); r.end(JSON.stringify({ role: said === router ? 'owner-aware-ws-router' : 'sync' })) }).listen(port, '127.0.0.1', said)
    ${code}`], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  running.stdout!.on('data', (chunk) => { out += String(chunk) })
  running.stderr!.on('data', (chunk) => { out += String(chunk) })
  cleanups.push(() => { running.kill('SIGKILL') })
  return { child: running, port, output: () => out }
}

describe('untilOwnServerReady', () => {
  it('a stranger answers 200 on the port: the child that could not bind it is the error, and nothing is taken for ready', async () => {
    const other = await stranger()
    const server = child(other.port, 'setTimeout(() => serve(() => 200, cell), 400)')
    expect(await isOwnServerReady(server)).toBe(false)
    await expect(untilOwnServerReady(server, 'cell x')).rejects.toThrow(/cell x exited 1 before it was ready[^]*EADDRINUSE/)
    // It was never even asked.
    expect(other.hits()).toBe(0)
  })

  it('a stranger answers and the child never listens: not ready, and an error in the end', async () => {
    const other = await stranger()
    const server = child(other.port, 'setInterval(() => {}, 1000)')
    await expect(untilOwnServerReady(server, 'cell y', 1_000)).rejects.toThrow(/cell y never ready/)
    await once(server.child, 'exit')
  })

  it.each(['cell', 'router'])('the %s that listens and answers is ready, once it says so', async (kind) => {
    const from = Date.now()
    const server = child(await claimPort(), `serve(() => Date.now() < ${from + 700} ? 503 : 200, ${kind})`)
    await untilOwnServerReady(server)
    expect(Date.now()).toBeGreaterThanOrEqual(from + 700)
    expect(await isOwnServerReady(server)).toBe(true)
  })

  it('a stranger beside a router, which binds every address: its answer is not a router\'s', async () => {
    const other = await stranger()
    const server = child(other.port, 'router(); setInterval(() => {}, 1000)')
    await expect.poll(() => server.output(), { timeout: 20_000 }).toContain('sync.router.ready')
    expect(await isOwnServerReady(server)).toBe(false)
    expect(other.hits()).toBe(1)
  })

  it('the line of another port, or of a longer number, is not this server', async () => {
    const other = await stranger(0, { role: 'owner-aware-ws-router' })
    for (const port of [other.port + 1, `${other.port}1`]) {
      for (const said of [`MapleSpire sync server running on http://localhost:${port}`, `{"event":"sync.router.ready","port":${port},"partitionCount":1}`]) {
        const server = child(other.port, `console.log('${said}'); setInterval(() => {}, 1000)`)
        await expect.poll(() => server.output(), { timeout: 20_000 }).toContain(said)
        expect(await isOwnServerReady(server), said).toBe(false)
      }
    }
  })

  it('a child that listened and then died is not ready, whoever answers now', async () => {
    const other = await stranger()
    const server = child(other.port, 'cell()')
    await once(server.child, 'close')
    expect(await isOwnServerReady(server)).toBe(false)
    await expect(untilOwnServerReady(server)).rejects.toThrow(/exited 0/)
  })

  it('nor one that a signal ended', async () => {
    const other = await stranger()
    const server = child(other.port, 'cell(); setInterval(() => {}, 1000)')
    await expect.poll(() => server.output(), { timeout: 20_000 }).toContain('running on')
    server.child.kill('SIGKILL')
    await once(server.child, 'close')
    expect(server.child.exitCode).toBeNull()
    expect(await isOwnServerReady(server)).toBe(false)
    await expect(untilOwnServerReady(server)).rejects.toThrow(/exited SIGKILL/)
  })
})

describe('claimPort', () => {
  it('gives a port the OS does not hand out by itself, and one that can be bound', async () => {
    const port = await claimPort()
    expect(port).toBeGreaterThanOrEqual(TEST_PORTS.from)
    expect(port).toBeLessThanOrEqual(TEST_PORTS.to)
    // Linux starts at 32768, macOS and Windows at 49152.
    expect(TEST_PORTS.to).toBeLessThan(30_000)
    expect((await stranger(port)).port).toBe(port)
  })

  /** Draws these ports first, then at random; `asked` counts the draws. */
  function drawing(...ports: number[]) {
    const draw = { asked: 0, random: () => {
      const port = ports[draw.asked]
      draw.asked += 1
      return port === undefined ? Math.random() : (port - TEST_PORTS.from + 0.5) / (TEST_PORTS.to - TEST_PORTS.from + 1)
    } }
    return draw
  }

  it('never gives the same port twice, before anybody listens on it', async () => {
    const claimed = [await claimPort(), await claimPort(), await claimPort()]
    const draw = drawing(...claimed)
    expect(claimed).not.toContain(await claimPort(draw.random))
    expect(draw.asked).toBeGreaterThan(3)
  })

  it('nor one that another process claimed', async () => {
    const holder = spawn(process.execPath, ['-e', `(function hold() {
      const token = require('node:dgram').createSocket('udp4')
      const port = ${TEST_PORTS.from} + Math.floor(Math.random() * 9000)
      token.once('error', hold).bind(port, '127.0.0.1', () => console.log(port))
    })()`], { stdio: ['ignore', 'pipe', 'inherit'] })
    cleanups.push(() => { holder.kill('SIGKILL') })
    const other = Number(String((await once(holder.stdout!, 'data'))[0]))
    const draw = drawing(other)
    expect(await claimPort(draw.random)).not.toBe(other)
    expect(draw.asked).toBeGreaterThan(1)
  })

  it('nor one a server listens on, on the loopback or on every address, until that server closes', async () => {
    for (const host of ['127.0.0.1', undefined]) {
      const held = net.createServer()
      let port = 0
      await expect.poll(async () => {
        port = TEST_PORTS.from + Math.floor(Math.random() * 9_000)
        return new Promise((resolve) => { held.once('error', () => resolve(false)); held.listen({ port, host }, () => resolve(true)) })
      }).toBe(true)
      const draw = drawing(port)
      expect(await claimPort(draw.random)).not.toBe(port)
      expect(draw.asked).toBeGreaterThan(1)
      await new Promise((resolve) => { held.close(resolve) })
      // The refusal kept no claim.
      expect(await claimPort(drawing(port).random)).toBe(port)
    }
  })
})

describe('the tests that start a server', () => {
  /** `listen(0)`, closed, and its number returned: free again until used. */
  const givesAFreedPort = (text: string) => [...text.matchAll(/\.listen\(\s*0\b/g)].some(({ index }) => {
    const after = text.slice(index, index + 420)
    return /\.close\(/.test(after) && /return (?:free|\w*[pP]ort)\b|resolve\w*\(port/.test(after)
  })

  it('claim their port, and none gives away one it closed', () => {
    expect(givesAFreedPort("probe.listen(0, '127.0.0.1')\nconst { port } = probe.address()\nprobe.close()\nreturn port")).toBe(true)
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !/(?:ownServer|connectionCeiling\.integration)\.test\.ts$/.test(file)) // they quote the spellings
      .map((file) => ({ file: file.replaceAll(path.sep, '/'), text: readFileSync(path.join(SRC, file), 'utf8') }))
    // The backup drill's cold server: application code, with its own check.
    expect(files.filter(({ text }) => givesAFreedPort(text)).map(({ file }) => file)).toEqual(['backup/coldServer.ts'])
    const starting = files.filter(({ text }) => /\bspawn\([^;{]{0,200}?src\/(?:index|syncCells\/routerMain|backup\/drillScheduler)\.ts['"`]/.test(text))
    expect(starting.length, 'VACUITY').toBeGreaterThanOrEqual(9)
    expect(starting.filter(({ text }) => !text.includes('claimPort(')).map(({ file }) => file)).toEqual([])
  })
})
