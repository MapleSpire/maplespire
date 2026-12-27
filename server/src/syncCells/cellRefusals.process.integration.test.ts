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
 * REAL CELLS, TWO SLOTS: the merge and the draft diff.
 *
 * `index.ts` cannot be imported, so the two draft handlers are reached here the
 * only way they can be: server processes, one PostgreSQL, one Redis, two
 * partitions, real leases. Three cells: two hold a slot, the third is a spare.
 *
 *  - a draft sits in its parent's slot whatever its own hash says,
 *    so its merge finds both halves on one cell. Drafts are created
 *    until one hashes to each slot: before that rule the one that hashed to the
 *    other slot was refused 409, and before that its edits were lost;
 *  - `GET …/changes` placed by a router (the routed marker) is refused by a
 *    cell that does not own the draft, with `x-maplespire-sync-route: refused`,
 *    and served by its owner; unmarked, it is served wherever it lands.
 *
 * The 409 stays as a safety net: `mergeTwoOwners.integration.test.ts`.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createClient } from 'redis'
import { Repo } from '@automerge/automerge-repo'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { workspacePartition } from './assignment.js'
import { CellPool } from './routerCellPool.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const REDIS = process.env.TEST_REDIS_URL
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url))
const ROUTED = { 'x-maplespire-sync-http-routed': 'router' }

/** `r` is the router (`routerMain.ts`), which holds nothing. */
type CellName = 'a' | 'b' | 'c' | 'r'
interface Cell { child: ChildProcess; port: number; output: () => string }
interface Answer { status: number; route: string | null; retryAfter: string | null; json: Record<string, unknown>; text: string }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function freePort(): Promise<number> {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

describe.skipIf(!CONNECTION || !REDIS)('real cells, two slots', () => {
  const stamp = `${process.pid}_${Date.now()}`
  const database = `rc33_cells_${stamp}`
  const prefix = `rc33_${stamp}`
  const cells = {} as Record<CellName, Cell>
  let admin: pg.Client
  let landscapeId = ''
  let parentId = ''
  /** Another version of the landscape, neither draft nor default. */
  let thirdId = ''
  /** One draft whose own HASH is the parent's slot, one whose hash is the other. */
  let here = ''
  let elsewhere = ''
  let parentCell: CellName = 'a'
  /** The cell that holds the other slot. */
  let otherCell: CellName = 'b'
  const hashOf = (versionId: string) => workspacePartition({ landscapeId, versionId }, 2)

  async function boot(name: CellName): Promise<Cell> {
    const url = new URL(CONNECTION!)
    url.pathname = `/${database}`
    const port = await freePort()
    const child = spawn(process.execPath, ['--import', 'tsx', name === 'r' ? 'src/syncCells/routerMain.ts' : 'src/index.ts'], {
      cwd: SERVER_DIR,
      env: {
        ...process.env,
        PORT: String(port), BIND_ADDRESS: '127.0.0.1', DATABASE_URL: url.toString(),
        AUTH: 'off', NODE_ENV: 'development', READ_MODEL: 'on',
        REDIS_URL: REDIS!, REDIS_TLS: 'off', REDIS_KEY_PREFIX: prefix,
        SYNC_CELL_OWNERSHIP: 'on', SYNC_CELL_PARTITION_COUNT: '2', SYNC_CELL_MULTI_PARTITION: 'on',
        SYNC_CELL_ID: `rc33-${name}`, SYNC_CELL_ADVERTISE_URL: `http://127.0.0.1:${port}`,
        SYNC_CELL_RECONCILE_INTERVAL_MS: '1000',
        ...(name === 'r' ? {
          SYNC_ROUTER_METRICS_PORT: String(await freePort()),
          SYNC_ROUTER_CELLS: (['a', 'b', 'c'] as const).map((id) => `rc33-${id}=http://127.0.0.1:${cells[id].port}`).join(','),
        } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = ''
    child.stdout!.on('data', (chunk) => { out += String(chunk) })
    child.stderr!.on('data', (chunk) => { out += String(chunk) })
    const by = Date.now() + 120_000
    const bound = name === 'r' ? '' : `MapleSpire sync server running on http://localhost:${port}`
    while (!(out.includes(bound) && await fetch(`http://127.0.0.1:${port}/api/ready`).then((r) => r.ok).catch(() => false))) {
      if (child.exitCode !== null) throw new Error(`cell ${name} exited ${child.exitCode}:\n${out.slice(-4000)}`)
      if (Date.now() > by) { child.kill('SIGKILL'); throw new Error(`cell ${name} never ready:\n${out.slice(-4000)}`) }
      await sleep(250)
    }
    return { child, port, output: () => out }
  }

  async function call(cell: CellName, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const response = await fetch(`http://127.0.0.1:${cells[cell].port}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    let json: Record<string, unknown> = {}
    try { json = JSON.parse(text) as Record<string, unknown> } catch { /* an event stream, or no body */ }
    return {
      text,
      status: response.status,
      route: response.headers.get('x-maplespire-sync-route'),
      retryAfter: response.headers.get('retry-after'),
      json,
    }
  }

  /** A refusal that says "again" is asked again, as a client does: a lease is
   * taken a moment after the version exists. */
  async function retried(ask: () => Promise<Answer>): Promise<Answer> {
    const by = Date.now() + 15_000
    for (;;) {
      const answer = await ask()
      if (answer.status !== 503 || answer.json.retryable !== true || Date.now() > by) return answer
      await sleep(100)
    }
  }

  async function newDraft(cell: CellName, label: string): Promise<string> {
    const draft = await call(cell, 'POST', `/api/landscapes/${landscapeId}/drafts`, { label })
    expect(draft.status, JSON.stringify(draft.json)).toBe(200)
    return ((draft.json.draft ?? draft.json.version) as { id: string }).id
  }
  /** A draft whose own hash is not its parent's slot: what used to be refused. */
  async function newDraftHashedElsewhere(cell: CellName, label: string): Promise<string> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const id = await newDraft(cell, `${label} ${attempt}`)
      if (hashOf(id) !== hashOf(parentId)) return id
    }
    throw new Error('no draft hashed to the other slot in 40 attempts')
  }

  /** Which of `a` and `b` holds this version's lease, once one of them does. */
  async function ownerOf(versionId: string): Promise<CellName> {
    const by = Date.now() + 30_000
    for (;;) {
      const answer = await call('a', 'GET', `/api/automerge/root?landscapeId=${landscapeId}&versionId=${versionId}`)
      if (answer.status === 200) return answer.route === 'owner' ? 'a' : 'b'
      if (Date.now() > by) throw new Error(`nobody owns ${versionId}: ${JSON.stringify(answer)}`)
      await sleep(250)
    }
  }

  it('two real cells say who they are, and are what a router’s pool takes for ready', async () => {
    const pool = new CellPool((['a', 'b'] as const).map((name) => ({ id: `rc33-${name}`, url: `http://127.0.0.1:${cells[name].port}` })), {
      log: () => undefined, intervalMs: 50,
    })
    pool.start()
    try {
      // An address is learned from the right identity only.
      await vi.waitFor(() => expect(pool.snapshot().map(({ id, ready, address }) => [id, ready, address])).toEqual([
        ['rc33-a', true, '127.0.0.1'], ['rc33-b', true, '127.0.0.1'],
      ]), { timeout: 10_000, interval: 50 })
      expect(pool.snapshot().map(({ readyMisses, healthMisses }) => readyMisses + healthMisses)).toEqual([0, 0])
      for (const name of ['a', 'b'] as const) {
        expect((await call(name, 'GET', '/api/health')).json.cellId).toBe(`rc33-${name}`)
        expect((await call(name, 'GET', '/api/ready')).json.cellId).toBe(`rc33-${name}`)
      }
    } finally { await pool.stop() }
  }, 30_000)

  const changesPath = (draftId: string) => `/api/landscapes/${landscapeId}/drafts/${draftId}/changes`
  const mergePath = (draftId: string) => `/api/landscapes/${landscapeId}/drafts/${draftId}/merge`
  const sql = async (text: string, values: unknown[]): Promise<unknown[]> => {
    const url = new URL(CONNECTION!)
    url.pathname = `/${database}`
    const client = new pg.Client({ connectionString: url.toString() })
    await client.connect()
    try { return (await client.query(text, values)).rows } finally { await client.end() }
  }
  const row = async (versionId: string) => (await sql(
    'SELECT status, root_url, (SELECT count(*)::int FROM versions) AS versions FROM versions WHERE id = $1', [versionId],
  ))[0] as { status: string; root_url: string; versions: number }

  /** Give a version a durable root that needs the repair of `workspaceRootGuard.ts`. */
  async function breakRoot(versionId: string): Promise<string> {
    const chunks = new Map<string, Uint8Array>()
    const repo = new Repo({ network: [], saveDebounceRate: 0, storage: {
      load: async (key: string[]) => chunks.get(key.join('/')),
      save: async (key: string[], data: Uint8Array) => { chunks.set(key.join('/'), data) },
      remove: async () => undefined, loadRange: async () => [], removeRange: async () => undefined,
    } })
    const root = repo.create<Record<string, unknown>>({})
    await repo.flush([root.documentId])
    for (const [key, data] of chunks) {
      if (key.startsWith(root.documentId)) await sql('INSERT INTO automerge_storage (key, data) VALUES ($1, $2)', [key, Buffer.from(data)])
    }
    await sql('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)',
      [root.documentId, landscapeId, versionId])
    await sql('UPDATE versions SET root_url = $2 WHERE id = $1', [versionId, root.url])
    return root.url
  }

  async function addObject(versionId: string, name: string, cell: CellName = 'a'): Promise<void> {
    const made = await retried(() => call(cell, 'POST', '/api/ai/tools/create_model_object', { landscapeId, versionId, input: { type: 'system', name } }))
    expect(made.status, JSON.stringify(made.json)).toBe(200)
  }
  async function objectNames(versionId: string, cell: CellName = 'a'): Promise<string> {
    const read = await retried(() => call(cell, 'POST', '/api/ai/tools/list_model_objects', { landscapeId, versionId, input: {} }))
    expect(read.status, JSON.stringify(read.json)).toBe(200)
    return JSON.stringify(read.json)
  }

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: CONNECTION })
    await admin.connect()
    await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`)
    cells.a = await boot('a')
    cells.b = await boot('b')

    const created = await call('a', 'POST', '/api/landscapes', { name: 'rc3-3' })
    expect(created.status, JSON.stringify(created.json)).toBe(200)
    const landscape = created.json.landscape as { id: string; defaultVersionId: string }
    landscapeId = landscape.id
    parentId = landscape.defaultVersionId
    parentCell = await ownerOf(parentId)
    otherCell = parentCell === 'a' ? 'b' : 'a'
    const third = await call('a', 'POST', `/api/landscapes/${landscapeId}/versions`, { label: 'third' })
    expect(third.status, JSON.stringify(third.json)).toBe(200)
    thirdId = (third.json.version as { id: string }).id
    // Last, so that both slots are already taken: it has none.
    cells.c = await boot('c')
    cells.r = await boot('r')
    for (let attempt = 0; attempt < 24 && !(here && elsewhere); attempt += 1) {
      const id = await newDraft(parentCell, `draft ${attempt}`)
      if (hashOf(id) === hashOf(parentId)) here ||= id
      else elsewhere ||= id
    }
    expect([here, elsewhere].every(Boolean), 'a draft hashed to each slot').toBe(true)
    await addObject(elsewhere, 'Drawn on the draft hashed elsewhere')
    await addObject(here, 'Drawn beside the parent')
  }, 300_000)

  afterAll(async () => {
    for (const cell of Object.values(cells)) {
      if (cell.child.exitCode !== null || cell.child.signalCode !== null) continue
      const exited = once(cell.child, 'exit')
      cell.child.kill('SIGTERM')
      const timer = setTimeout(() => cell.child.kill('SIGKILL'), 30_000)
      await exited
      clearTimeout(timer)
    }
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

  it('every draft is held by its parent’s cell, whatever its own hash', async () => {
    expect(hashOf(elsewhere), 'the premise').not.toBe(hashOf(parentId))
    expect([await ownerOf(here), await ownerOf(elsewhere)]).toEqual([parentCell, parentCell])
    expect(await sql(`SELECT DISTINCT cell_id FROM sync_workspace_ownership
      WHERE version_id = ANY($1) AND released_at IS NULL`, [[parentId, here, elsewhere]])).toEqual([{ cell_id: `rc33-${parentCell}` }])
  }, 60_000)

  it('the diff of a draft held elsewhere: refused when a router placed it here, served otherwise', async () => {
    const refused = await call(otherCell, 'GET', changesPath(elsewhere), undefined, ROUTED)
    expect(refused).toMatchObject({ status: 503, route: 'refused', json: { retryable: true } })
    expect(Number(refused.retryAfter)).toBeGreaterThan(0)

    const atOwner = await call(parentCell, 'GET', changesPath(elsewhere), undefined, ROUTED)
    expect(atOwner, JSON.stringify(atOwner.json)).toMatchObject({ status: 200, route: null })
    expect(JSON.stringify(atOwner.json.changes)).toContain('Drawn on the draft hashed elsewhere')

    const unmarked = await call(otherCell, 'GET', changesPath(elsewhere))
    expect(unmarked, 'nothing places it yet: it is served where it lands').toMatchObject({ status: 200, route: null })
  }, 60_000)

  it('through the router, the diff always reaches the cell that holds the draft, just after an edit of each half', async () => {
    const draftId = await newDraftHashedElsewhere('r', 'read through the router')
    await addObject(draftId, 'On the draft', 'r')
    await addObject(parentId, 'On the parent meanwhile', 'r')
    const diff = await retried(() => call('r', 'GET', changesPath(draftId)))
    expect(diff.status, JSON.stringify(diff.json)).toBe(200)
    // The parent's own addition is no change of the draft: a stale parent, or a
    // stale draft, would show here as something else.
    expect((diff.json.changes as Array<{ kind: string; label: string }>).map(({ kind, label }) => [kind, label])).toEqual([['created', 'On the draft']])
  }, 60_000)

  it.each(['a', 'b', 'c', 'r'] as const)('get_draft_changes asked of %s from another version answers with the edit just made, by /mcp too', async (door) => {
    const draftId = await newDraftHashedElsewhere(door, `reviewed through ${door}`)
    await addObject(draftId, 'Just drawn', door)
    const direct = await retried(() => call(door, 'POST', '/api/ai/tools/get_draft_changes', { landscapeId, versionId: thirdId, input: { draftId } }))
    expect(direct.status, JSON.stringify(direct.json)).toBe(200)
    expect(JSON.stringify(direct.json)).toContain('Just drawn')
    const mcp = await call(door, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_draft_changes', arguments: { landscapeId, versionId: thirdId, draftId } } }, { accept: 'application/json, text/event-stream' })
    expect(mcp.status).toBe(200)
    expect(mcp.text).toContain('Just drawn')
    const merge = await call(door, 'POST', '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'merge_draft', arguments: { landscapeId, draftId } } }, { accept: 'application/json, text/event-stream' })
    expect(merge.text).toMatch(/merged\W+true/)
    expect(await objectNames(parentId, door)).toContain('Just drawn')
  }, 60_000)

  it('the diff of an unknown draft stays a 404 for a routed request, with no refusal header', async () => {
    expect(await call(parentCell, 'GET', changesPath('no-such-draft'), undefined, ROUTED)).toMatchObject({ status: 404, route: null })
  })

  it.each(['a', 'b', 'c', 'r'] as const)('a draft hashed to the other slot, created, edited and merged at once through cell %s: the edit is in the parent', async (cell) => {
    const draftId = await newDraftHashedElsewhere(cell, `through ${cell}`)
    // No wait anywhere: neither for a reconcile nor for the debounced save.
    await addObject(draftId, `Merged through ${cell}`, cell)
    const diff = await call(parentCell, 'GET', changesPath(draftId))
    expect(JSON.stringify(diff.json.changes)).toContain(`Merged through ${cell}`)
    const answer = await call(cell, 'POST', mergePath(draftId), {})
    expect(answer.status, JSON.stringify(answer.json)).toBe(200)
    expect(await objectNames(parentId, cell)).toContain(`Merged through ${cell}`)
    expect((await row(draftId)).status).toBe('merged')
  }, 120_000)

  it.each(['a', 'b', 'c', 'r'] as const)('a merge asked of cell %s just after the creation is never the definitive 409', async (cell) => {
    const draftId = await newDraftHashedElsewhere(otherCell, `at once ${cell}`)
    const answer = await call(cell, 'POST', mergePath(draftId), {})
    expect([200, 503], JSON.stringify(answer.json)).toContain(answer.status)
    if (answer.status === 503) expect(answer.json.retryable).toBe(true)
  }, 120_000)

  it('a spare cell without a slot learns the drafts: it relays, it does not refuse for ever', async () => {
    expect(await objectNames(elsewhere, 'c')).toContain('Drawn on the draft hashed elsewhere')
    expect(await sql("SELECT 1 FROM sync_workspace_ownership WHERE cell_id = 'rc33-c' AND released_at IS NULL", [])).toEqual([])
  }, 60_000)

  it('CONTROL — a draft in the parent’s slot merges, and stays readable by a routed request once merged', async () => {
    const merged = await call(parentCell, 'POST', mergePath(here), {})
    expect(merged.status, JSON.stringify(merged.json)).toBe(200)
    expect(await objectNames(parentId)).toContain('Drawn beside the parent')
    for (const cell of ['a', 'b'] as const) {
      const diff = await call(cell, 'GET', changesPath(here), undefined, ROUTED)
      expect(diff, `${cell}: ${JSON.stringify(diff.json).slice(0, 300)}`).toMatchObject({ status: 200, route: null })
    }
    expect((await call(parentCell, 'POST', mergePath(here), {})).status, 'a second merge stays a success').toBe(200)
  }, 60_000)

  it('the owner is killed: parent and drafts go together to the spare, with every merged edit, read by a process that never saw them', async () => {
    const draftId = await newDraftHashedElsewhere(parentCell, 'across a crash')
    await addObject(draftId, 'Drawn before the crash')
    await sleep(1_500) // Past the debounced save: a SIGKILL loses what is not durable, as with one cell.
    const exited = once(cells[parentCell].child, 'exit')
    cells[parentCell].child.kill('SIGKILL')
    await exited
    const dead = parentCell
    await vi.waitFor(async () => expect(await sql(`SELECT DISTINCT cell_id FROM sync_workspace_ownership
      WHERE version_id = ANY($1) AND released_at IS NULL`, [[parentId, elsewhere, draftId]])).toEqual([{ cell_id: 'rc33-c' }]),
    { timeout: 60_000, interval: 250 })
    for (const name of ['Merged through a', 'Merged through b', 'Merged through c', 'Merged through r', 'Drawn beside the parent']) {
      expect(await objectNames(parentId, 'c')).toContain(name)
    }
    const merged = await retried(() => call(otherCell, 'POST', mergePath(draftId), {}))
    expect(merged.status, JSON.stringify(merged.json)).toBe(200)
    expect(await objectNames(parentId, 'c')).toContain('Drawn before the crash')
    // The dead cell comes back as the spare; the tests below ask `a` and `b`.
    cells[dead] = await boot(dead)
    parentCell = 'c'
  }, 240_000)

  // Last: these two leave broken roots behind.
  it('a draft root that needs a repair: a cell without the draft repairs nothing by the diff; its owner does', async () => {
    const broken = await breakRoot(elsewhere)
    const diff = await call(otherCell, 'GET', changesPath(elsewhere))
    expect(diff, JSON.stringify(diff.json)).toMatchObject({ status: 503, route: null, json: { retryable: true } })
    expect(Number(diff.retryAfter)).toBeGreaterThan(0)
    expect((await row(elsewhere)).root_url, 'nobody but its owner replaces it').toBe(broken)

    const atOwner = await call(parentCell, 'GET', changesPath(elsewhere))
    expect(atOwner.status, JSON.stringify(atOwner.json)).toBe(200)
    expect(JSON.stringify(atOwner.json.changes)).toContain('Drawn on the draft hashed elsewhere')
    expect((await row(elsewhere)).root_url).not.toBe(broken)
  }, 60_000)

  it('the live version’s id in place of a draft’s: a cell without it repairs nothing either', async () => {
    const broken = await breakRoot(parentId)
    expect(await call(otherCell, 'GET', changesPath(parentId), undefined, ROUTED)).toMatchObject({ status: 503, route: 'refused' })
    expect(await call(otherCell, 'GET', changesPath(parentId))).toMatchObject({ status: 503, route: null })
    expect((await row(parentId)).root_url).toBe(broken)
  }, 60_000)
})
