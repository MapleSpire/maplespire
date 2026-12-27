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
 * THE ANNOUNCEMENT REACHES AN OPEN SOCKET, through the real wiring.
 *
 * `defaultVersionRepoint.test.ts` drives the handler with an injected
 * `announceSockets`, and the integration suites record what reaches
 * `announceDefaultVersionRepoint`. Neither crosses the line in
 * `startAutomergeSync` that hands the handler the connection registry:
 * replaced by `(_workspace, _frame) => 0`, the server stopped announcing and
 * every vitest suite stayed green (2026-12-20).
 *
 * This boots `src/index.ts` as a real process (AUTH off, no cells), opens a
 * socket on `current` (bound to V1), changes the default by the PUT, and reads
 * the `maplespire.workspace-repointed` frame off that same socket. A socket
 * bound to V2 by name is the negative witness: it must hear nothing.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { decode } from 'cbor-x'
import pg from 'pg'
import { WebSocket } from 'ws'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url))
const CONNECTION = process.env.TEST_DATABASE_URL

interface Workspace { landscapeId: string; versionId: string }
interface ServerProcess { child: ChildProcess; port: number; output: () => string }
interface Frame { type?: string; [key: string]: unknown }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function freePort(): Promise<number> {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

/**
 * `freePort` closes its probe before the child binds, and the server suite runs
 * files in parallel: another test can take the port in between. Then
 * `/api/ready` is answered by THAT server, and this test talks to a stranger.
 * Measured once, cause inferred, not observed: in a second CI run of
 * 2026-12-20 POST /api/landscapes answered 404 and the whole file took 2.2 s,
 * while the same boot, alone, answers 200. So the child must also say it bound
 * this port, and a child that died on its bind is replaced on another port.
 */
async function bootServer(databaseUrl: string): Promise<ServerProcess> {
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await bootServerOnce(databaseUrl)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

async function bootServerOnce(databaseUrl: string): Promise<ServerProcess> {
  const port = await freePort()
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_ADDRESS: '127.0.0.1',
      DATABASE_URL: databaseUrl,
      AUTH: 'off',
      NODE_ENV: 'development',
      REDIS_URL: '',
      SYNC_CELL_OWNERSHIP: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let out = ''
  child.stdout!.on('data', (chunk) => { out += String(chunk) })
  child.stderr!.on('data', (chunk) => { out += String(chunk) })
  const readyBy = Date.now() + 120_000
  const bound = `MapleSpire sync server running on http://localhost:${port}`
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode} before ready:\n${out.slice(-4000)}`)
    const ok = out.includes(bound)
      && await fetch(`http://127.0.0.1:${port}/api/ready`).then((r) => r.ok).catch(() => false)
    if (ok && child.exitCode === null) break
    if (Date.now() > readyBy) {
      child.kill('SIGKILL')
      throw new Error(`server never ready:\n${out.slice(-4000)}`)
    }
    await sleep(250)
  }
  return { child, port, output: () => out }
}

async function stopServer(server: ServerProcess): Promise<void> {
  if (server.child.exitCode !== null) return
  const exited = once(server.child, 'exit')
  server.child.kill('SIGTERM')
  const timer = setTimeout(() => server.child.kill('SIGKILL'), 30_000)
  await exited
  clearTimeout(timer)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped JSON answers, read field by field below
async function api(port: number, method: string, path: string, body: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, json: await response.json().catch(() => null) }
}

/** A raw socket that records every frame it can decode, and whether it closed. */
function openSocket(port: number, workspace: Workspace) {
  const frames: Frame[] = []
  let closed: number | null = null
  const ws = new WebSocket(`ws://127.0.0.1:${port}/automerge?${new URLSearchParams({ ...workspace })}`)
  ws.binaryType = 'nodebuffer'
  ws.on('message', (data) => {
    try { frames.push(decode(data as Buffer) as Frame) } catch { /* not ours */ }
  })
  ws.on('close', (code) => { closed = code })
  return { ws, frames, closedWith: () => closed }
}

async function until<T>(read: () => T | undefined, ms: number): Promise<T | undefined> {
  const by = Date.now() + ms
  for (;;) {
    const value = read()
    if (value !== undefined || Date.now() > by) return value
    await sleep(25)
  }
}

describe.skipIf(!CONNECTION)('a default-version change is announced on the open socket (real server process)', () => {
  const database = `rc9_announce_${process.pid}_${Date.now()}`
  let admin: pg.Client
  let server: ServerProcess | null = null
  const sockets: WebSocket[] = []

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: CONNECTION })
    await admin.connect()
    await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`)
    const url = new URL(CONNECTION!)
    url.pathname = `/${database}`
    server = await bootServer(url.toString())
  }, 180_000)

  afterAll(async () => {
    for (const ws of sockets) ws.terminate()
    if (server) await stopServer(server).catch(() => undefined)
    await admin?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined)
    await admin?.end()
  }, 60_000)

  it('the socket on `current` hears V1 → V2 before any drain; a socket on V2 hears nothing', async () => {
    const port = server!.port
    // Talking to OUR child: it said it bound this port (read from its own
    // output in bootServerOnce) and is still alive, so nobody else holds it.
    const ours = () => {
      expect(server!.output(), 'the child bound this port').toContain(`MapleSpire sync server running on http://localhost:${port}`)
      expect(server!.child.exitCode, `the child is alive\n${server!.output().slice(-2000)}`).toBeNull()
    }
    ours()
    const created = await api(port, 'POST', '/api/landscapes', { name: 'rc9 announce' })
    expect(created.status, JSON.stringify(created.json)).toBe(200)
    const landscapeId: string = created.json.landscape.id
    const v1: string = created.json.landscape.defaultVersionId
    const second = await api(port, 'POST', `/api/landscapes/${landscapeId}/versions`, { label: 'two' })
    expect(second.status, JSON.stringify(second.json)).toBe(200)
    const v2: string = second.json.version.id

    const onAlias = openSocket(port, { landscapeId, versionId: 'current' })
    const onV2 = openSocket(port, { landscapeId, versionId: v2 })
    sockets.push(onAlias.ws, onV2.ws)
    // Both bound before the change: the binding frame is the server's word.
    const bound = (s: typeof onAlias) => () => s.frames.find((f) => f.type === 'maplespire.workspace-binding')
    expect(await until(bound(onAlias), 10_000), 'the alias socket was bound').toMatchObject({ versionId: v1 })
    expect(await until(bound(onV2), 10_000), 'the V2 socket was bound').toMatchObject({ versionId: v2 })

    const answer = await api(port, 'PUT', `/api/landscapes/${landscapeId}/default-version`, { versionId: v2 })
    expect(answer.status, JSON.stringify(answer.json)).toBe(200)

    const repointed = (s: typeof onAlias) => () => s.frames.find((f) => f.type === 'maplespire.workspace-repointed')
    // Well inside the 6 s residual drain: this is the announcement, not the drain.
    const heard = await until(repointed(onAlias), 2_000)
    expect(heard, `no announcement on the open socket\n${server!.output().slice(-2000)}`).toMatchObject({
      landscapeId, previousVersionId: v1, versionId: v2,
    })
    expect(onAlias.closedWith(), 'announced on a socket left open, not drained').toBeNull()
    expect(repointed(onV2)(), 'a socket bound to the version moved TO is not told').toBeUndefined()
    ours()
  }, 60_000)
})
