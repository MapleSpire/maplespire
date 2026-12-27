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
 * Real `index.ts` processes over a database of their own. `index.ts` cannot be
 * imported, so what only it wires is reached this way or not at all.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createClient } from 'redis'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'

const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url))
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface RealCell { id: string; child: ChildProcess; port: number; output: () => string }
export interface CellAnswer { status: number; json: Record<string, unknown> }

async function freePort(): Promise<number> {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

export interface RealCells {
  /** The database's name and the default Redis key prefix. */
  stamp: string
  db: pg.Pool
  /** The process, without waiting for it to be ready. `env` wins over the defaults. */
  start(id: string, env: NodeJS.ProcessEnv): Promise<RealCell>
  /** `start`, and ready to serve when it resolves. */
  boot(id: string, env: NodeJS.ProcessEnv): Promise<RealCell>
  stop(cell: RealCell, signal?: 'SIGTERM' | 'SIGKILL'): Promise<void>
  /** Asked again while the refusal says "again", as a client does. */
  call(cell: RealCell, method: string, path: string, body?: unknown): Promise<CellAnswer>
  /** `call`, and throws on anything but a 200. */
  ok(cell: RealCell, method: string, path: string, body?: unknown): Promise<Record<string, unknown>>
  cleanup(): Promise<void>
}

export async function createRealCells(options: { connectionString: string; redisUrl: string; name: string }): Promise<RealCells> {
  const stamp = `${options.name}_${process.pid}_${Date.now()}`
  const url = Object.assign(new URL(options.connectionString), { pathname: `/${stamp}` }).toString()
  const running = new Set<RealCell>()
  const admin = guardIdleClientErrors(new pg.Pool({ connectionString: options.connectionString, max: 1 }), 'real-cells:admin')
  await admin.query(`CREATE DATABASE "${stamp}" TEMPLATE template0`)
  const db = guardIdleClientErrors(new pg.Pool({ connectionString: url, max: 2 }), 'real-cells:db')

  const start = async (id: string, env: NodeJS.ProcessEnv): Promise<RealCell> => {
    const port = await freePort()
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: SERVER_DIR,
      env: {
        ...process.env,
        PORT: String(port), BIND_ADDRESS: '127.0.0.1', DATABASE_URL: url,
        AUTH: 'off', NODE_ENV: 'development', READ_MODEL: 'on',
        REDIS_URL: options.redisUrl, REDIS_TLS: 'off', REDIS_KEY_PREFIX: stamp,
        SYNC_CELL_OWNERSHIP: 'on', SYNC_CELL_ID: id, SYNC_CELL_ADVERTISE_URL: `http://127.0.0.1:${port}`,
        SYNC_CELL_RECONCILE_INTERVAL_MS: '1000',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    let out = ''
    child.stdout!.on('data', (chunk) => { out += String(chunk) })
    child.stderr!.on('data', (chunk) => { out += String(chunk) })
    const cell = { id, child, port, output: () => out }
    running.add(cell)
    return cell
  }

  const boot = async (id: string, env: NodeJS.ProcessEnv): Promise<RealCell> => {
    const cell = await start(id, env)
    const { child, port, output } = cell
    const by = Date.now() + 120_000
    while (!await fetch(`http://127.0.0.1:${port}/api/ready`).then((response) => response.ok).catch(() => false)) {
      if (child.exitCode !== null) throw new Error(`cell ${id} exited ${child.exitCode}:\n${output().slice(-4000)}`)
      if (Date.now() > by) throw new Error(`cell ${id} never ready:\n${output().slice(-4000)}`)
      await sleep(100)
    }
    return cell
  }

  const stop = async (cell: RealCell, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): Promise<void> => {
    running.delete(cell)
    if (cell.child.exitCode !== null || cell.child.signalCode !== null) return
    const exited = once(cell.child, 'exit')
    cell.child.kill(signal)
    const timer = setTimeout(() => cell.child.kill('SIGKILL'), 30_000)
    await exited
    clearTimeout(timer)
  }

  const call = async (cell: RealCell, method: string, path: string, body?: unknown): Promise<CellAnswer> => {
    const by = Date.now() + 20_000
    for (;;) {
      const response = await fetch(`http://127.0.0.1:${cell.port}${path}`, {
        method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      })
      const answer = { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, unknown> }
      if (answer.status !== 503 || answer.json.retryable !== true || Date.now() > by) return answer
      await sleep(100)
    }
  }

  return {
    stamp, db, start, boot, stop, call,
    ok: async (cell, method, path, body) => {
      const answer = await call(cell, method, path, body)
      if (answer.status !== 200) throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.json)}`)
      return answer.json
    },
    cleanup: async () => {
      await Promise.all([...running].map((cell) => stop(cell)))
      await db.end()
      await admin.query(`DROP DATABASE IF EXISTS "${stamp}" WITH (FORCE)`)
      await admin.end()
      const redis = createClient({ url: options.redisUrl })
      await redis.connect()
      const mine = await redis.keys(`${stamp}*`)
      if (mine.length) await redis.del(mine)
      await redis.quit()
    },
  }
}
