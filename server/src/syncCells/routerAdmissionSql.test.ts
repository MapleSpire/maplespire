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
 * The router's admission path over real sockets: no PostgreSQL for a held key
 *, and what happens when the cell it chose refuses.
 *
 * The SQL gate has two halves here. G1 runs the real handler and the real
 * directory on a pool that fails every read after the first load. G2 reads the
 * source, because a query put back beside the directory could also be fast and
 * succeed. `workspaceDirectory.integration.test.ts` counts on a real server.
 */

import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOwnerAwareWsUpgradeHandler, type OwnerAwareWsRouterOptions } from './ownerAwareWsRouter.js'
import type { SyncCellOwnerRoute } from './ownership.js'
import { WorkspaceDirectory } from './workspaceDirectory.js'
import { StoredPlacementResolver } from './workspacePlacement.js'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.restoreAllMocks()
})

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => {
    server.closeAllConnections()
    return new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return (server.address() as AddressInfo).port
}

/** A cell door: `answer` is what its own `owns()` would decide. */
async function cell(answer: () => number) {
  const asked: string[] = []
  const server = http.createServer()
  const sockets = new Set<net.Socket>()
  server.on('upgrade', (request, stream) => {
    const socket = stream as net.Socket
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    asked.push(request.url ?? '')
    const status = answer()
    if (status === 101) socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    else socket.end(`HTTP/1.1 ${status} No\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  })
  const port = await listen(server)
  cleanups.push(() => { for (const socket of sockets) socket.destroy() })
  return { asked, url: `http://127.0.0.1:${port}` }
}

async function router(options: Partial<OwnerAwareWsRouterOptions>) {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const handler = createOwnerAwareWsUpgradeHandler({
    partitionCount: 1,
    ownerRecheckMs: 60_000,
    resolveWorkspace: (requested) => requested,
    residentOwner: () => null,
    resolveOwner: async () => null,
    refreshPlacement: async () => {},
    ...options,
  })
  const server = http.createServer()
  server.on('upgrade', (request, socket, head) => { void handler(request, socket, head) })
  const port = await listen(server)
  cleanups.push(() => handler.stop())
  return { handler, port }
}

function upgrade(port: number, landscapeId = 'L1', versionId = 'current') {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, agent: false,
      path: `/automerge?landscapeId=${landscapeId}&versionId=${versionId}`,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') },
    })
    request.on('upgrade', (response, socket) => {
      socket.on('error', () => socket.destroy())
      socket.destroy()
      resolve({ status: 101, headers: response.headers })
    })
    request.on('response', (response) => { response.resume(); resolve({ status: response.statusCode ?? 0, headers: response.headers }) })
    request.on('error', reject)
    request.end()
  })
}

const owner = (advertiseUrl: string, cellId = 'cell-a', token = '1', partition = 0): SyncCellOwnerRoute => (
  { partition, cellId, token, advertiseUrl })

/** Serves the directory's first load, then fails every catalogue read. */
function poolThatFailsAfterLoad() {
  let reads = 0
  const answer = async (config: { text: string }) => {
    if (config.text.includes('pg_class')) return { rows: [{ schema: 'app' }] }
    if (config.text.startsWith('LISTEN') || config.text.includes('pg_notify')) return { rows: [] }
    reads += 1
    if (reads > 1) throw new Error('PostgreSQL asked on the admission path')
    return { rows: [{ id: 'L1', default_version_id: 'V1', active: ['V1'], parents: null }] }
  }
  return {
    reads: () => reads,
    pool: { options: { max: 4 }, query: answer, connect: async () => Object.assign(new EventEmitter(), { query: answer, release: () => {} }) } as never,
  }
}

describe('G1: a held key costs no PostgreSQL query', () => {
  it('admits 200 upgrades on a pool that fails every read after the first load', async () => {
    const database = poolThatFailsAfterLoad()
    const errors = vi.fn()
    const directory = new WorkspaceDirectory({ db: database.pool, onError: errors })
    await directory.start()
    cleanups.push(() => directory.stop())
    const target = await cell(() => 101)
    const resolveOwner = vi.fn(async () => null)
    const { port, handler } = await router({
      resolveWorkspace: (requested) => directory.resolve(requested),
      residentOwner: () => owner(target.url), resolveOwner,
    })
    for (let batch = 0; batch < 10; batch += 1) {
      const answers = await Promise.all(Array.from({ length: 20 }, (_, index) => upgrade(port, 'L1', index % 2 ? 'V1' : 'current')))
      expect(answers.map((answer) => answer.status)).toEqual(Array(20).fill(101))
    }
    expect(database.reads()).toBe(1)
    expect(resolveOwner, 'the resident owner map costs no Redis GET either').not.toHaveBeenCalled()
    expect(handler.metricsSnapshot().admissions.connected).toBe(200)
    expect(target.asked.every((url) => url.endsWith('landscapeId=L1&versionId=V1'))).toBe(true)

    // CONTROL: the counter counts, and an unheld key does reach PostgreSQL.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await upgrade(port, 'absent')).status).toBe(503)
    expect(database.reads()).toBe(2)
    expect(directory.snapshot().misses).toEqual({ absent: 1, unconfirmed: 0 })
  })
})

describe('G2: SQL cannot come back on the connection path unseen', () => {
  const code = (name: string) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, ' ').split(/\r?\n/).map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n')
  const SQL_ENTRY = /\.query\(|from 'pg'|\bdb\b|\bpool\b|resolveWorkspaceRoute|WorkspaceRouteResolver/
  const handlerBlock = (source: string) => source.match(/createOwnerAwareWsUpgradeHandler\(\{([\s\S]*?)\n {2}\}\)/)?.[1] ?? ''
  const wired = /resolveWorkspace: \(requested\) => workspaces\.resolve\(requested\),/

  it('the handler names no database, and the entry point hands it the directory', () => {
    const handler = code('./ownerAwareWsRouter.ts')
    expect(handler).toContain('options.resolveWorkspace(parsed.workspace)')
    expect(handler).not.toMatch(SQL_ENTRY)
    const block = handlerBlock(code('./routerMain.ts'))
    expect(block).toMatch(wired)
    expect(block).not.toMatch(SQL_ENTRY)
  })

  it('the entry point wires and starts every resident source, and adds nothing to the upgrade listener', () => {
    const main = code('./routerMain.ts')
    expect(handlerBlock(main)).toContain('residentOwner: (partitionIndex) => residentOwners.resolve(partitionIndex),')
    expect(handlerBlock(main)).toContain('refreshPlacement: () => routerPlacement.refreshAfterRefusal(),')
    expect(main).toContain('Promise.all([placement.start(), workspaces.start(), residentOwners.start()])')
    expect(main).toContain("server.on('upgrade', (request, socket, head) => { void upgrade(request, socket, head) })")
    expect(main.match(/\.on\('upgrade'/g)).toHaveLength(1)
  })

  it('CONTROL: the same patterns go red on the shapes they exist for', () => {
    const block = handlerBlock(code('./routerMain.ts'))
    const before = block.replace('workspaces.resolve(requested)', 'resolveWorkspaceRoute(pool, requested)')
    expect(before).not.toBe(block)
    expect(before).toMatch(SQL_ENTRY)
    expect(before).not.toMatch(wired)
  })
})

describe('a refusal by the cell (the cell is the judge, the router retries once)', () => {
  it('sends the same browser connection to the owner a fresh read names', async () => {
    const stale = await cell(() => 503)
    const current = await cell(() => 101)
    const resolveOwner = vi.fn(async () => owner(current.url, 'cell-b', '2'))
    const { port, handler } = await router({ residentOwner: () => owner(stale.url), resolveOwner })
    expect((await upgrade(port)).status).toBe(101)
    expect([stale.asked.length, current.asked.length]).toEqual([1, 1])
    expect(handler.metricsSnapshot()).toMatchObject({ admissions: { connected: 1, failed: 0, rejected: 0 }, reroutes: 1 })
  })

  it('does the same when the owner it knew is gone', async () => {
    const current = await cell(() => 101)
    const { port } = await router({
      residentOwner: () => owner('http://127.0.0.1:1'),
      resolveOwner: async () => owner(current.url, 'cell-b', '2'),
    })
    expect((await upgrade(port)).status).toBe(101)
  })

  it('follows a placement that moved, read again before the owner', async () => {
    const stale = await cell(() => 503)
    const current = await cell(() => 101)
    let partition = 0
    const refreshPlacement = vi.fn(async () => { partition = 1 })
    const resolveOwner = vi.fn(async (asked: number) => owner(asked === 1 ? current.url : stale.url, `cell-${asked}`, '1', asked))
    const { port } = await router({
      partitionCount: 2, partitionOf: () => partition, refreshPlacement, resolveOwner,
      residentOwner: (asked) => owner(stale.url, `cell-${asked}`, '1', asked),
    })
    expect((await upgrade(port)).status).toBe(101)
    expect(refreshPlacement).toHaveBeenCalledTimes(1)
    expect(resolveOwner).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('answers 503 without a second attempt when the fresh read names the same owner', async () => {
    const only = await cell(() => 503)
    const { port, handler } = await router({ residentOwner: () => owner(only.url), resolveOwner: async () => owner(only.url) })
    expect((await upgrade(port)).status).toBe(503)
    expect(only.asked).toHaveLength(1)
    expect(handler.metricsSnapshot()).toMatchObject({ admissions: { failed: 1 }, reroutes: 0 })
  })

  it('retries once, not until something accepts', async () => {
    const cells = [await cell(() => 503), await cell(() => 503), await cell(() => 101)]
    let next = 1
    const { port } = await router({
      residentOwner: () => owner(cells[0]!.url),
      resolveOwner: async () => owner(cells[next]!.url, `cell-${next}`, String(++next)),
    })
    expect((await upgrade(port)).status).toBe(503)
    expect(cells.map((entry) => entry.asked.length)).toEqual([1, 1, 0])
  })

  it.each([401, 403, 404])('passes %s through: that is a verdict on the browser, not on the route', async (status) => {
    const target = await cell(() => status)
    const resolveOwner = vi.fn(async () => owner('http://127.0.0.1:1', 'cell-b', '2'))
    const { port } = await router({ residentOwner: () => owner(target.url), resolveOwner })
    expect((await upgrade(port)).status).toBe(status)
    expect(resolveOwner).not.toHaveBeenCalled()
  })

  it('shares one fresh owner read between refusals that arrive together', async () => {
    const stale = await cell(() => 503)
    const current = await cell(() => 101)
    const resolveOwner = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
      return owner(current.url, 'cell-b', '2')
    })
    const { port } = await router({ residentOwner: () => owner(stale.url), resolveOwner })
    const answers = await Promise.all(Array.from({ length: 20 }, () => upgrade(port)))
    expect(answers.every((answer) => answer.status === 101)).toBe(true)
    expect(resolveOwner).toHaveBeenCalledTimes(1)
  })

  it('does not wait for a placement read that does not answer', async () => {
    const stale = await cell(() => 503)
    const current = await cell(() => 101)
    const { port } = await router({
      residentOwner: () => owner(stale.url), refreshPlacement: () => new Promise(() => {}),
      resolveOwner: async () => owner(current.url, 'cell-b', '2'),
    })
    const startedAt = performance.now()
    expect((await upgrade(port)).status).toBe(101)
    expect(performance.now() - startedAt).toBeLessThan(3_000)
  })
})

describe('before the directory has loaded', () => {
  it('answers 503 with Retry-After, counted as a rejection and without an error line per browser', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const directory = new WorkspaceDirectory({ db: { options: { max: 4 } } as never, onError: () => {} })
    const { port, handler } = await router({ resolveWorkspace: (requested) => directory.resolve(requested) })
    const answer = await upgrade(port)
    expect(answer.status).toBe(503)
    expect(answer.headers['retry-after']).toBe('1')
    expect(handler.metricsSnapshot().admissions).toEqual({ connected: 0, rejected: 1, failed: 0 })
    expect(error).not.toHaveBeenCalled()
  })
})

describe('before placement has loaded', () => {
  it('answers the same 503 with Retry-After', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const placement = new StoredPlacementResolver('placed')
    const { port, handler } = await router({ partitionOf: (workspace, count) => placement.partitionOf(workspace, count) })
    expect(await upgrade(port)).toMatchObject({ status: 503, headers: { 'retry-after': '1' } })
    expect(handler.metricsSnapshot().admissions).toEqual({ connected: 0, rejected: 1, failed: 0 })
    expect(error).not.toHaveBeenCalled()
  })
})

describe('a browser that resets while the router is still resolving', () => {
  it('is not an uncaught exception', async () => {
    const uncaught = vi.fn()
    process.on('uncaughtException', uncaught)
    cleanups.push(() => { process.removeListener('uncaughtException', uncaught) })
    let entered!: () => void
    const resolving = new Promise<void>((resolve) => { entered = resolve })
    const { port, handler } = await router({
      resolveWorkspace: () => { entered(); return new Promise((resolve) => setTimeout(() => resolve(null), 300)) },
    })
    const browser = net.connect(port, '127.0.0.1')
    browser.on('error', () => {})
    browser.write('GET /automerge?landscapeId=L1&versionId=V1 HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    await resolving
    browser.resetAndDestroy()
    await vi.waitFor(() => expect(handler.metricsSnapshot().admissions.rejected).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(uncaught).not.toHaveBeenCalled()
  })
})
