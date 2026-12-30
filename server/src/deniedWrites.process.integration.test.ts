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
 * an editor who becomes a reader while edits still wait, on a real
 * server process with the real rights (org, team, grant, epoch revocation).
 *
 * The write gate drops his edits, so the server's Repo hears heads it does not
 * have and asks for them in answer to every message; the tab answers every ask.
 * Verify that the peers stop exchanging empty messages.
 */

import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repo, type AutomergeUrl, type DocHandle, type PeerId } from '@automerge/automerge-repo'
import { BrowserWebSocketClientAdapter } from '@automerge/automerge-repo-network-websocket'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTemporaryRestoreDatabase } from './backup/backupRestore.js'
import { startColdServer, type ColdServerHandle } from './backup/coldServer.js'
import { guardIdleClientErrors } from './db/poolErrorGuard.js'

const TEST_DATABASE_URL = process.env.BACKUP_RESTORE_TEST_DATABASE_URL
/** One or two late messages are no exchange without end (thousands a second). */
const AT_REST = 2
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface Diagram { name: string; description?: string }

/** One user's browser: it holds the session cookie, which the sync client of a
 * test cannot send by itself, and it can lose the network. */
class Browser {
  cookie = ''
  online = true
  /** Messages this tab sent on the sync socket. */
  sent = 0
  /** Connections the server accepted. */
  accepted = 0
  /** Connections asked for while online. */
  attempts = 0
  private readonly sockets = new Set<Socket>()
  private http!: Server
  repo!: Repo

  constructor(readonly email: string, private readonly server: ColdServerHandle) {}

  async signIn(): Promise<void> {
    const response = await fetch(`${this.server.baseUrl}/api/auth/dev-login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: this.email }),
    })
    if (response.status !== 200) throw new Error(`dev login: ${response.status}`)
    this.cookie = response.headers.getSetCookie().map((one) => one.split(';')[0]).join('; ')
  }

  async get<T>(path: string): Promise<T> {
    const response = await fetch(`${this.server.baseUrl}${path}`, { headers: { cookie: this.cookie } })
    if (!response.ok) throw new Error(`${path}: ${response.status}`)
    return await response.json() as T
  }

  async open(query: string, peerId = this.email): Promise<void> {
    this.http = createServer()
    this.http.on('upgrade', (request, socket: Socket) => {
      if (!this.online) { socket.destroy(); return }
      this.attempts += 1
      const upstream = connect(this.server.port, '127.0.0.1', () => {
        const headers = Object.entries(request.headers).map(([name, value]) => `${name}: ${String(value)}\r\n`).join('')
        upstream.write(`GET ${request.url} HTTP/1.1\r\n${headers}cookie: ${this.cookie}\r\n\r\n`)
        upstream.once('data', (head) => { if (String(head).startsWith('HTTP/1.1 101')) this.accepted += 1 })
        upstream.pipe(socket)
        socket.pipe(upstream)
      })
      for (const [one, other] of [[socket, upstream], [upstream, socket]]) {
        this.sockets.add(one)
        one.on('error', () => other.destroy())
        one.on('close', () => { this.sockets.delete(one); other.destroy() })
      }
    })
    await new Promise<void>((resolve) => this.http.listen(0, '127.0.0.1', resolve))
    const { port } = this.http.address() as { port: number }
    const adapter = new BrowserWebSocketClientAdapter(`ws://127.0.0.1:${port}/automerge?${query}`, 300)
    const send = adapter.send.bind(adapter)
    adapter.send = (message) => { this.sent += 1; send(message) }
    this.repo = new Repo({ network: [adapter], sharePolicy: async () => true, peerId: peerId as PeerId })
  }

  cut(): void { for (const socket of this.sockets) socket.destroy() }

  async rate(ms: number): Promise<number> {
    const before = this.sent
    await sleep(ms)
    return (this.sent - before) / (ms / 1_000)
  }

  async close(): Promise<void> {
    await this.repo?.shutdown().catch(() => undefined)
    this.cut()
    this.http?.closeAllConnections()
    await new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()))
  }
}

async function until(what: string, probe: () => unknown, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms
  for (;;) {
    if (await Promise.resolve().then(probe).catch(() => false)) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}

async function find<T>(repo: Repo, url: AutomergeUrl): Promise<DocHandle<T>> {
  let handle: DocHandle<T> | undefined
  await until(`document ${url}`, async () => {
    try {
      handle = await repo.find<T>(url)
      return true
    } catch {
      repo.removeFromCache?.(url.replace(/^automerge:/, '') as never)
      return false
    }
  }, 60_000)
  return handle!
}

describe.skipIf(!TEST_DATABASE_URL)('an editor who becomes a reader with edits waiting (real server, AUTH=on)', () => {
  let target: Awaited<ReturnType<typeof createTemporaryRestoreDatabase>>
  let assets: string
  let server: ColdServerHandle
  let pool: Pool
  let alice: Browser
  let bob: Browser
  let query: string
  let hers: DocHandle<Diagram>
  let his: DocHandle<Diagram>

  const record = (line: Record<string, unknown>) => {
    if (process.env.DENIED_WRITES_OUT) appendFileSync(process.env.DENIED_WRITES_OUT, `${JSON.stringify(line)}\n`)
  }
  /** CPU seconds the server process has used. */
  const cpu = (): number => {
    if (!process.env.DENIED_WRITES_OUT) return 0
    const pid = execFileSync('/usr/sbin/lsof', ['-ti', `tcp:${server.port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim().split('\n')[0]
    const [seconds, minutes, hours = 0] = execFileSync('/bin/ps', ['-o', 'time=', '-p', pid], { encoding: 'utf8' }).trim().split(':').reverse().map(Number)
    return seconds + minutes * 60 + hours * 3_600
  }
  const during = async (label: string, ms: number) => {
    const before = cpu()
    const messagesPerSecond = await bob.rate(ms)
    record({ label, messagesPerSecond, seconds: ms / 1_000, serverCores: Number(((cpu() - before) / (ms / 1_000)).toFixed(2)) })
    return messagesPerSecond
  }
  const grant = (sql: string) => pool.query(sql, ['editors-team'])
  const reconnect = async () => {
    bob.cut()
    await bob.signIn()
    bob.online = true
  }

  beforeAll(async () => {
    target = await createTemporaryRestoreDatabase(TEST_DATABASE_URL!)
    assets = await mkdtemp(join(tmpdir(), 'maplespire-denied-writes-'))
    server = await startColdServer({
      databaseUrl: target.url, serverRoot: process.cwd(), assetDirectory: assets, bootTimeoutMs: 180_000,
      env: { AUTH: 'on', AUTH_SECRET: randomBytes(32).toString('hex'), AUTH_DEV_LOGIN: 'on' },
    })
    pool = guardIdleClientErrors(new Pool({ connectionString: target.url, max: 2 }), 'deniedWrites')
    alice = new Browser('alice@example.test', server)
    bob = new Browser('bob@example.test', server)
    await until('the sign-in route', async () => { await alice.signIn(); return true }, 120_000)
    await bob.signIn()

    let landscape: { id: string; defaultVersionId: string } | undefined
    await until('the landscape of Alice', async () => {
      landscape = (await alice.get<{ landscapes: { id: string; defaultVersionId: string }[] }>('/api/landscapes')).landscapes[0]
      return landscape
    }, 60_000)
    const { id: landscapeId, defaultVersionId: versionId } = landscape!
    query = new URLSearchParams({ landscapeId, versionId }).toString()

    // Bob joins the org of Alice; a team grant lets him edit.
    const { rows: [scope] } = await pool.query<{ id: string; org_id: string }>(
      `SELECT id, org_id FROM scopes WHERE kind = 'version' AND landscape_id = $1 AND version_id = $2`, [landscapeId, versionId])
    const { rows: [user] } = await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [bob.email])
    await pool.query('DELETE FROM org_members WHERE user_id = $1', [user.id])
    await pool.query(`INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, 'member')`, [scope.org_id, user.id])
    await pool.query('UPDATE users SET last_org_id = $1 WHERE id = $2', [scope.org_id, user.id])
    await pool.query(`INSERT INTO teams (id, org_id, name) VALUES ('editors-team', $1, 'Editors')`, [scope.org_id])
    await pool.query(`INSERT INTO team_members (team_id, user_id) VALUES ('editors-team', $1)`, [user.id])
    await pool.query(
      `INSERT INTO team_scope_permissions (team_id, scope_id, can_read, can_write) VALUES ('editors-team', $1, true, true)`, [scope.id])
    await bob.signIn()

    await alice.open(query)
    await bob.open(query)
    let rootUrl: AutomergeUrl | undefined
    await until('the root', async () => {
      rootUrl = (await alice.get<{ url: AutomergeUrl }>(`/api/automerge/root?${query}`)).url
      return rootUrl
    }, 60_000)
    const root = await find<{ shardUrls: AutomergeUrl[] }>(alice.repo, rootUrl!)
    const shard = await find<{ diagrams: Record<string, { docUrl: AutomergeUrl }> }>(alice.repo, root.doc()!.shardUrls[0])
    const { docUrl } = Object.values(shard.doc()!.diagrams)[0]
    hers = await find<Diagram>(alice.repo, docUrl)
    his = await find<Diagram>(bob.repo, docUrl)
  }, 480_000)

  afterAll(async () => {
    // Each step runs even if the one before fails: a server or a database left
    // behind would weigh on every later file.
    const failures: unknown[] = []
    for (const step of [
      () => alice?.close(), () => bob?.close(), () => server?.stop(), () => pool?.end(), () => target?.drop(),
      () => (assets ? rm(assets, { recursive: true, force: true }) : undefined),
    ]) await Promise.resolve().then(step).catch((error) => failures.push(error))
    expect(failures).toEqual([])
  }, 120_000)

  it('control: while he may write, his edit reaches Alice and the exchange ends', async () => {
    his.change((doc) => { doc.description = 'Bob may write' })
    await until('his edit', () => hers.doc()?.description === 'Bob may write')
    await sleep(500)
    expect(await during('may write, at rest', 2_000)).toBeLessThan(AT_REST)
  }, 60_000)

  it('refused, he keeps what the others write, and does not keep the server busy', async () => {
    bob.online = false
    bob.cut()
    his.change((doc) => { doc.description = 'Bob, offline' })
    await grant('UPDATE team_scope_permissions SET can_write = false WHERE team_id = $1')
    await reconnect()
    await until('he is connected again', async () => {
      hers.change((doc) => { doc.name = `Alice ${Date.now()}` })
      await sleep(200)
      return his.doc()?.name === hers.doc()?.name
    })
    await sleep(1_000)
    const quiet = await during('refused, nobody else writes', 3_000)
    // The exchange without end started with the next edit of somebody else.
    hers.change((doc) => { doc.name = 'Alice, after the refusal' })
    await until('he still receives', () => his.doc()?.name === 'Alice, after the refusal', 20_000)
    await sleep(500)
    const first = await during('refused, after an edit of Alice', 5_000)
    const later = await during('refused, later', 15_000)
    expect(hers.doc()?.description, 'his edit is refused').toBe('Bob may write')
    const { rows: refusals } = await pool.query(`SELECT 1 FROM audit_log WHERE action = 'sync.write-denied'`)
    expect(refusals.length, 'VACUITY: the rights refused a write').toBeGreaterThan(0)
    for (const rate of [quiet, first, later]) expect(rate, 'messages a second').toBeLessThan(AT_REST)
    hers.change((doc) => { doc.name = 'Alice, once more' })
    await until('he receives again', () => his.doc()?.name === 'Alice, once more', 20_000)
  }, 150_000)

  it('up to three of his tabs that connected with a refused edit keep nobody from opening the document', async () => {
    const more: Browser[] = []
    const newcomer = async (n: number) => {
      const page = new Browser(alice.email, server)
      try {
        await page.signIn()
        await page.open(query, `new-page-${n}`)
        const from = Date.now()
        const handle = await Promise.race([page.repo.find<Diagram>(hers.url), sleep(10_000)])
        const ms = Date.now() - from
        record({ label: 'new page', refusedTabs: n, opensAfterMs: handle ? ms : null })
        expect(handle?.doc()?.name).toBe(hers.doc()?.name)
        expect(ms).toBeLessThan(1_000)
      } finally { await page.close() }
    }
    try {
      await newcomer(1)
      for (const n of [2, 3]) {
        const tab = new Browser(bob.email, server)
        more.push(tab)
        await tab.signIn()
        await tab.open(query, `bob-${n}`)
        const copy = await find<Diagram>(tab.repo, hers.url)
        tab.online = false
        tab.cut()
        copy.change((doc) => { doc.description = `Bob, tab ${n}` })
        const { accepted } = tab
        tab.online = true
        await until('the tab is connected again', () => tab.accepted > accepted)
        await sleep(1_000)
        await newcomer(n)
        hers.change((doc) => { doc.name = `Alice, ${n} tabs` })
        await until('the tab still receives', () => copy.doc()?.name === `Alice, ${n} tabs`, 20_000)
      }
      expect(hers.doc()?.description, 'every edit is refused').toBe('Bob may write')
    } finally { for (const tab of more) await tab.close() }
  }, 150_000)

  it('his right given back, the waiting edit arrives at the next edit of Alice, in the same connection', async () => {
    const { attempts } = bob
    await grant('UPDATE team_scope_permissions SET can_write = true WHERE team_id = $1')
    // The verdicts of the server are cached for a while: Alice edits until one is fresh.
    const from = Date.now()
    await until('his edit', async () => {
      hers.change((doc) => { doc.name = `Alice ${Date.now()}` })
      await sleep(500)
      return hers.doc()?.description === 'Bob, offline'
    }, 60_000)
    record({ label: 'right given back', arrivesAfterMs: Date.now() - from })
    expect(bob.attempts, 'the same connection').toBe(attempts)
    his.change((doc) => { doc.description = 'Bob writes again' })
    await until('and the next one', () => hers.doc()?.description === 'Bob writes again')
    await sleep(500)
    expect(await during('right given back, at rest', 5_000)).toBeLessThan(AT_REST)
  }, 90_000)

  it('all access taken away with an edit waiting: nothing arrives, and the server is not kept busy', async () => {
    bob.online = false
    bob.cut()
    his.change((doc) => { doc.description = 'Bob, without access' })
    await grant('DELETE FROM team_scope_permissions WHERE team_id = $1')
    const { attempts, accepted } = bob
    await reconnect()
    await until('VACUITY: he tries to connect again', () => bob.attempts > attempts)
    await sleep(2_000)
    const rate = await during('no access', 3_000)
    expect(hers.doc()?.description).toBe('Bob writes again')
    expect(bob.accepted, 'the server lets him in no more').toBe(accepted)
    expect(rate).toBeLessThan(AT_REST)
  }, 60_000)
})
