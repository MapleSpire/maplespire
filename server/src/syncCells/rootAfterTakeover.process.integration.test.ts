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
 * WHAT A CELL READS IN A ROOT ANOTHER CELL CHANGED, once it takes the
 * workspace over. Two server processes, ONE partition: the shipped topology,
 * an owner and a standby.
 *
 * `AM_SHARD_SIZE=1` makes every new diagram add a registry shard to the root,
 * which takes 200 diagrams otherwise. What is durable is asked of a cold repo.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createClient } from 'redis'
import { Repo } from '@automerge/automerge-repo'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const REDIS = process.env.TEST_REDIS_URL
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url))

type CellName = 'a' | 'b'
interface Cell { child: ChildProcess; port: number; output: () => string }
interface Ref { landscapeId: string; versionId: string }
interface Root { shardUrls?: string[] }
interface Shard { diagrams?: Record<string, { name?: string; docUrl?: string }> }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function freePort(): Promise<number> {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

describe.skipIf(!CONNECTION || !REDIS)('the root after a takeover, one slot and a standby', () => {
  const stamp = `${process.pid}_${Date.now()}`
  const database = `rc31_cells_${stamp}`
  const prefix = `rc31_${stamp}`
  const cells = {} as Record<CellName, Cell>
  let admin: pg.Client
  let pool: pg.Pool
  /** Its root is loaded, and kept, by every cell from boot. */
  let atBoot: Ref
  /** Created once both cells run: the standby has never read its root. */
  let later: Ref

  async function boot(name: CellName): Promise<Cell> {
    const url = new URL(CONNECTION!)
    url.pathname = `/${database}`
    const port = await freePort()
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: SERVER_DIR,
      env: {
        ...process.env,
        PORT: String(port), BIND_ADDRESS: '127.0.0.1', DATABASE_URL: url.toString(),
        AUTH: 'off', NODE_ENV: 'development', READ_MODEL: 'on', AM_SHARD_SIZE: '1', GC_MINIMUM_AGE_MS: '1',
        REDIS_URL: REDIS!, REDIS_TLS: 'off', REDIS_KEY_PREFIX: prefix,
        SYNC_CELL_OWNERSHIP: 'on', SYNC_CELL_PARTITION_COUNT: '1',
        SYNC_CELL_ID: `rc31-${name}`, SYNC_CELL_ADVERTISE_URL: `http://127.0.0.1:${port}`,
        SYNC_CELL_RECONCILE_INTERVAL_MS: '1000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = ''
    child.stdout!.on('data', (chunk) => { out += String(chunk) })
    child.stderr!.on('data', (chunk) => { out += String(chunk) })
    const by = Date.now() + 120_000
    const bound = `MapleSpire sync server running on http://localhost:${port}`
    while (!(out.includes(bound) && await fetch(`http://127.0.0.1:${port}/api/ready`).then((r) => r.ok).catch(() => false))) {
      if (child.exitCode !== null) throw new Error(`cell ${name} exited ${child.exitCode}:\n${out.slice(-4000)}`)
      if (Date.now() > by) { child.kill('SIGKILL'); throw new Error(`cell ${name} never ready:\n${out.slice(-4000)}`) }
      await sleep(250)
    }
    return { child, port, output: () => out }
  }

  async function call(cell: CellName, method: string, path: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${cells[cell].port}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return {
      status: response.status,
      route: response.headers.get('x-maplespire-sync-route'),
      json: (await response.json().catch(() => ({}))) as Record<string, unknown>,
    }
  }

  async function untilOwner(cell: CellName, ref: Ref): Promise<void> {
    const by = Date.now() + 60_000
    for (;;) {
      const answer = await call(cell, 'GET', `/api/automerge/root?landscapeId=${ref.landscapeId}&versionId=${ref.versionId}`)
      if (answer.status === 200 && answer.route === 'owner') return
      if (Date.now() > by) throw new Error(`${cell} never owns ${ref.versionId}: ${JSON.stringify(answer)}\n${cells[cell].output().slice(-3000)}`)
      await sleep(250)
    }
  }

  async function tool(cell: CellName, ref: Ref, name: string, input: unknown): Promise<Record<string, unknown>> {
    const answer = await call(cell, 'POST', `/api/ai/tools/${name}`, { ...ref, input })
    expect(answer, `${name}: ${JSON.stringify(answer.json).slice(0, 600)}`).toMatchObject({ status: 200, route: 'owner' })
    return answer.json
  }
  const draw = (cell: CellName, ref: Ref, name: string) => tool(cell, ref, 'create_diagram', { name, type: 'context' })
  const listed = async (cell: CellName, ref: Ref) => JSON.stringify(await tool(cell, ref, 'list_diagrams', {}))

  /** Diagram name → DiagramDoc id, as a process that starts now would read it. */
  async function durableDiagrams(ref: Ref): Promise<Record<string, string>> {
    const repo = new Repo({ network: [], storage: new PostgresStorageAdapter({ db: pool }) })
    const { rows } = await pool.query('SELECT root_url FROM versions WHERE id = $1', [ref.versionId])
    const root = (await findReadyDocument<Root>(repo, rows[0].root_url)).doc()
    const found: Record<string, string> = {}
    for (const url of root?.shardUrls ?? []) {
      const shard = (await findReadyDocument<Shard>(repo, url)).doc()
      for (const { name, docUrl } of Object.values(shard?.diagrams ?? {})) found[name!] = docUrl!.replace('automerge:', '')
    }
    return found
  }
  async function untilDurable(ref: Ref, name: string): Promise<string> {
    const by = Date.now() + 15_000
    for (;;) {
      const id = (await durableDiagrams(ref))[name]
      if (id) return id
      if (Date.now() > by) throw new Error(`${name} never durable`)
      await sleep(250)
    }
  }
  const chunksOf = async (documentId: string): Promise<number> => Number((await pool.query(
    "SELECT count(*) AS n FROM automerge_storage WHERE split_part(key, '/', 1) = $1", [documentId],
  )).rows[0].n)

  async function kill(cell: CellName): Promise<void> {
    const { child } = cells[cell]
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: CONNECTION })
    await admin.connect()
    await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`)
    const url = new URL(CONNECTION!)
    url.pathname = `/${database}`
    pool = guardIdleClientErrors(new pg.Pool({ connectionString: url.toString(), max: 4 }), 'rc31-takeover')
    cells.a = await boot('a')
    cells.b = await boot('b')
    const { rows } = await pool.query('SELECT id, default_version_id FROM landscapes')
    atBoot = { landscapeId: rows[0].id, versionId: rows[0].default_version_id }
    const created = await call('a', 'POST', '/api/landscapes', { name: 'rc31' })
    const landscape = created.json.landscape as { id: string; defaultVersionId: string }
    later = { landscapeId: landscape.id, versionId: landscape.defaultVersionId }
    await untilOwner('a', atBoot)
    await untilOwner('a', later)
  }, 300_000)

  afterAll(async () => {
    for (const cell of Object.keys(cells) as CellName[]) await kill(cell)
    await pool?.end()
    await admin?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined)
    await admin?.end()
    if (REDIS) {
      const client = createClient({ url: REDIS })
      await client.connect()
      const mine = await client.keys(`${prefix}*`)
      if (mine.length) await client.del(mine)
      await client.quit()
    }
  }, 90_000)

  /** Move the slot between two living cells: drop the partition lease until the
   *  wanted one wins it. The loser never restarts, which is the point. */
  async function flipTo(cell: CellName, ...refs: [Ref, ...Ref[]]): Promise<void> {
    const client = createClient({ url: REDIS! })
    await client.connect()
    try {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const leases = (await client.keys(`${prefix}:sync-cell:partition:*`)).filter((key) => !/fence|authority/.test(key))
        for (const key of leases) await client.del(key)
        await sleep(1_500)
        const answer = await call(cell, 'GET', `/api/automerge/root?landscapeId=${refs[0].landscapeId}&versionId=${refs[0].versionId}`)
        if (answer.status !== 200 || answer.route !== 'owner') continue
        for (const ref of refs) await untilOwner(cell, ref)
        return
      }
      throw new Error(`the slot never moved to ${cell}`)
    } finally { await client.quit() }
  }
  const names = async (ref: Ref) => Object.keys(await durableDiagrams(ref))

  it('a slot that leaves and returns: the first cell sees, and merges, what the other one added', async () => {
    await draw('a', later, 'one')
    await untilDurable(later, 'one')
    const made = await call('a', 'POST', `/api/landscapes/${later.landscapeId}/drafts`, { label: 'draft' })
    expect(made.status, JSON.stringify(made.json)).toBe(200)
    const draft: Ref = { landscapeId: later.landscapeId, versionId: ((made.json.draft ?? made.json.version) as { id: string }).id }
    await untilOwner('a', draft)
    await draw('a', draft, 'draft, on A')
    await untilDurable(draft, 'draft, on A')

    await flipTo('b', later, draft)
    await draw('b', later, 'two, on B')
    await draw('b', draft, 'draft, on B')
    await untilDurable(later, 'two, on B')
    await untilDurable(draft, 'draft, on B')

    await flipTo('a', later, draft)
    expect(cells.a.child.exitCode, 'A never restarted').toBeNull()
    expect.soft(await listed('a', later)).toContain('two, on B')
    expect.soft(await listed('a', draft)).toContain('draft, on B')
    const merged = await call('a', 'POST', `/api/landscapes/${draft.landscapeId}/drafts/${draft.versionId}/merge`, {})
    expect(merged.status, JSON.stringify(merged.json)).toBe(200)
    await untilDurable(later, 'draft, on A')
    expect((await names(later)).sort()).toEqual(['draft, on A', 'draft, on B', 'one', 'two, on B'])
  }, 180_000)

  it('a standby that takes over for the first time: lists, copies and collects from the root as it is', async () => {
    await draw('a', atBoot, 'boot, on A')
    const added = await untilDurable(atBoot, 'boot, on A')
    await kill('a')
    await untilOwner('b', atBoot)

    expect.soft(await listed('b', atBoot)).toContain('boot, on A')
    const copy = await call('b', 'POST', `/api/landscapes/${atBoot.landscapeId}/versions`, { label: 'copy', forkFromVersionId: atBoot.versionId })
    expect(copy.status, JSON.stringify(copy.json)).toBe(200)
    const copyId = (copy.json.version as { id: string }).id
    expect.soft(await names({ landscapeId: atBoot.landscapeId, versionId: copyId })).toContain('boot, on A')
    await expect.poll(async () => {
      const answer = await call('b', 'GET',
        `/api/model/diagrams/page?landscapeId=${atBoot.landscapeId}&versionId=${atBoot.versionId}&limit=50`)
      return answer.status
    }, { timeout: 30_000, interval: 500 }).toBe(200)
    const collected = await call('b', 'POST', '/api/automerge/gc')
    expect(collected.json, 'the collection ran').toMatchObject({ aborted: false, reportOnly: false })
    expect(await chunksOf(added), 'the diagram is still stored').toBeGreaterThan(0)
  }, 180_000)

  it('a root that cannot be read holds back its own workspace only, says so, and is tried again', async () => {
    // B owns everything (previous test); the new A holds the boot root from its start.
    cells.a = await boot('a')
    const { rows: [version] } = await pool.query('SELECT root_url FROM versions WHERE id = $1', [atBoot.versionId])
    const rootId = (version.root_url as string).replace('automerge:', '')
    await kill('b')
    const { rows: chunks } = await pool.query<{ key: string; data: Buffer }>(
      "SELECT key, data FROM automerge_storage WHERE split_part(key, '/', 1) = $1 AND split_part(key, '/', 2) IN ('snapshot', 'incremental')", [rootId])
    expect(chunks.length).toBeGreaterThan(0)
    for (const { key } of chunks) await pool.query('UPDATE automerge_storage SET data = $2 WHERE key = $1', [key, Buffer.from('not a chunk')])

    await untilOwner('a', later)
    const refusals = () => cells.a.output().split(`root of ${atBoot.landscapeId}/${atBoot.versionId}`).length - 1
    await expect.poll(refusals, { timeout: 30_000, interval: 250 }).toBeGreaterThan(1)
    expect(await listed('a', later)).toContain('two, on B')
    const refused = await call('a', 'GET', `/api/automerge/root?landscapeId=${atBoot.landscapeId}&versionId=${atBoot.versionId}`)
    expect(refused.status, 'nobody serves the old root').not.toBe(200)
    const collected = await call('a', 'POST', '/api/automerge/gc')
    expect(collected.json, 'nothing is collected from it').not.toHaveProperty('deleted')

    for (const { key, data } of chunks) await pool.query('UPDATE automerge_storage SET data = $2 WHERE key = $1', [key, data])
    await untilOwner('a', atBoot)
    expect(await listed('a', atBoot)).toContain('boot, on A')
  }, 180_000)
})
