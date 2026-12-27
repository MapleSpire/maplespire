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
 * THE REAL `index.ts` STARTS THROUGH THE ROUTE GATE, AND REFUSES TO
 * START WITHOUT IT.
 *
 * `routeClasses.test.ts` drives the gate on an Express app of its own and pins
 * the line that installs it. Neither shows that the cell, with every module
 * that registers on its app, gets through it: an Express internal that calls a
 * wrapped verb (one did: `app.get` calls `this.route`), or a route registered
 * under a spelling the source scan reads differently, would refuse the boot.
 * So the server is started, out of process (`index.ts` boots on import), with
 * EVERY conditional mount switched on — MCP and its OAuth, the dev outbox, dev
 * login, the org seed, the read model — so no route exists only in a
 * configuration nobody boots here:
 *
 *  - it STARTED: the gate refused nothing it registers;
 *  - the gate SAW every row of the table (the wire): without
 *    `classifyRouteRegistrations` in `index.ts` the census is empty;
 *  - the NEGATIVE control: one unclassified route injected into the same real
 *    app (a preload, `server/qa/routeClasses/injectUnclassifiedRoute.mjs`) makes the process
 *    EXIT NON-ZERO, naming the route and the file that registered it, and the
 *    census is never logged;
 *  - and that refusal, with sync-cell ownership ON (`TEST_REDIS_URL`), hands
 *    its partition lease back before it exits: the fence key proves the
 *    lease was taken, the owner key's absence that it was released — with a
 *    30 s lease TTL, so expiry cannot pass for a release.
 */

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'
import pg from 'pg'
import { createClient } from 'redis'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ROUTE_TABLE } from './routeClasses.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const REDIS = process.env.TEST_REDIS_URL
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url))
// Out of src/, so they are not compiled into the image.
const INJECT = fileURLToPath(new URL('../../qa/routeClasses/injectUnclassifiedRoute.mjs', import.meta.url))
const PAST_GATE = fileURLToPath(new URL('../../qa/routeClasses/injectPastTheGate.mjs', import.meta.url))
const CENSUS = '"http.route_classes"'

async function freePort(): Promise<number> {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

interface Boot { out: string; census: string | undefined; exitCode: number | null }

/** Starts `index.ts` with every conditional mount on, and returns once it has
 *  logged its census (then stops it) or exited by itself. */
async function boot(database: string, preload: string[] = [], extraEnv: Record<string, string> = {}): Promise<Boot> {
  const url = new URL(CONNECTION!)
  url.pathname = `/${database}`
  const port = await freePort()
  const child = spawn(process.execPath, ['--import', 'tsx', ...preload.flatMap((file) => ['--import', pathToFileURL(file).href]), 'src/index.ts'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_ADDRESS: '127.0.0.1',
      DATABASE_URL: url.toString(),
      AUTH: 'off',
      READ_MODEL: 'on',
      NODE_ENV: 'development',
      REDIS_URL: '',
      // The conditional mounts: the local mail outbox, dev login, the org seed.
      // MCP and the AI feature mount by default (checked by the census below).
      EMAIL_PROVIDER: 'local',
      AUTH_DEV_LOGIN: 'on',
      ORG_SEED: 'on',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let out = ''
  child.stdout!.on('data', (chunk) => { out += String(chunk) })
  child.stderr!.on('data', (chunk) => { out += String(chunk) })
  const exited = once(child, 'exit')
  const by = Date.now() + 150_000
  try {
    for (;;) {
      const census = out.split('\n').find((candidate) => candidate.includes(CENSUS))
      if (census) {
        child.kill('SIGTERM')
        await exited
        return { out, census, exitCode: child.exitCode }
      }
      if (child.exitCode !== null) return { out, census: undefined, exitCode: child.exitCode }
      if (Date.now() > by) throw new Error(`neither a census nor an exit:\n${out.slice(-4000)}`)
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
}

describe.skipIf(!CONNECTION)('the real server and the route gate', () => {
  const stamp = `${process.pid}_${Date.now()}`
  const databases = [`rc34_routes_${stamp}`, `rc34_refused_${stamp}`, `rc34_leases_${stamp}`, `rc34_leases_late_${stamp}`]
  let admin: pg.Client

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: CONNECTION })
    await admin.connect()
    for (const database of databases) await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`)
  })
  afterAll(async () => {
    for (const database of databases) {
      await admin?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined)
    }
    await admin?.end()
  })

  it('every conditional mount on: it starts, and registers EVERY row of the table', async () => {
    const { out, census } = await boot(databases[0]!)
    expect(census, `no census:\n${out.slice(-4000)}`).toBeDefined()
    expect(out, 'the gate refused a registration').not.toContain('UnclassifiedRouteError')
    const parsed = JSON.parse(census!.slice(census!.indexOf('{'))) as { registered: number; distinct: number; unregistered: string[] }
    if (process.env.RC34_CENSUS_OUT) writeFileSync(process.env.RC34_CENSUS_OUT, `${census}\n---\n${out}`)
    // No row of the table is left off in this configuration: a route that only
    // some other configuration mounts would show here, and so would a row no
    // configuration registers any more.
    expect(parsed.unregistered).toEqual([])
    expect(parsed.distinct, 'the gate saw every row').toBe(ROUTE_TABLE.length)
    // `USE /api` is registered twice (bearer bridge, then the auth gate).
    expect(parsed.registered).toBe(ROUTE_TABLE.length + 1)
  }, 200_000)

  it('NEGATIVE CONTROL: one unclassified route and the server refuses to start, naming it and its file', async () => {
    const { out, census, exitCode } = await boot(databases[1]!, [INJECT])
    expect(census, 'a server with an unclassified route logged its census: it started').toBeUndefined()
    expect(exitCode, out.slice(-4000)).not.toBe(0)
    expect(exitCode).not.toBeNull()
    expect(out).toContain('UnclassifiedRouteError')
    expect(out).toContain('GET /api/rc34-unclassified-probe')
    expect(out).toMatch(/registered at \S*injectUnclassifiedRoute\.mjs:\d+:\d+/)
  }, 200_000)

  // Both refusal points, with ownership ON: at REGISTRATION (before Automerge
  // attaches: a partition lease only) and at the END-OF-BOOT read (after it:
  // workspace leases held, projectors running).
  for (const [label, preload, probe, database] of [
    ['at registration', INJECT, 'GET /api/rc34-unclassified-probe', 2],
    ['at the end-of-boot read', PAST_GATE, 'GET /api/rc34-past-the-gate-probe', 3],
  ] as const) {
    it.skipIf(!REDIS)(`…refused ${label} with sync-cell ownership ON, it hands every lease back before it exits`, async () => {
      const prefix = `rc34_leases_${database}_${stamp}`
      const redisUrl = new URL(REDIS!)
      const { out, census, exitCode } = await boot(databases[database]!, [preload], {
        REDIS_URL: REDIS!,
        REDIS_TLS: redisUrl.protocol === 'rediss:' ? 'on' : 'off',
        REDIS_KEY_PREFIX: prefix,
        SYNC_CELL_OWNERSHIP: 'on',
        // Long enough that an expired lease cannot pass for a released one.
        SYNC_CELL_PARTITION_LEASE_TTL_MS: '30000',
        SYNC_CELL_LEASE_TTL_MS: '120000',
      })
      expect(census).toBeUndefined()
      expect(exitCode, out.slice(-4000)).not.toBe(0)
      expect(out).toContain(probe)
      const client = createClient({ url: REDIS! })
      await client.connect()
      try {
        const partitionFences = await client.keys(`${prefix}:sync-cell:partition:*:fence`)
        const partitionOwners = await client.keys(`${prefix}:sync-cell:partition:*:owner`)
        const workspaceOwners = await client.keys(`${prefix}:sync-cell:owner:*`)
        // CONTROL: the cell did take a partition lease (its fence stays).
        expect(partitionFences.length, `no partition was ever leased:\n${out.slice(-3000)}`).toBeGreaterThan(0)
        // and holds nothing any more, well inside the TTLs.
        expect(partitionOwners, 'the refused cell exited still holding its partition lease').toEqual([])
        expect(workspaceOwners, 'the refused cell exited still holding workspace leases').toEqual([])
        if (label === 'at the end-of-boot read') {
          // CONTROL of the later point: Automerge attached and this cell took the
          // workspace it boots (a workspace fence stays after the release).
          const workspaceFences = await client.keys(`${prefix}:sync-cell:fence:*`)
          expect(workspaceFences.length, `no workspace was ever leased:\n${out.slice(-3000)}`).toBeGreaterThan(0)
          // and the refusal came from the end-of-boot read, not registration.
          expect(out).toContain('app.router.stack, read at the end of boot')
        }
      } finally {
        const mine = await client.keys(`${prefix}:*`)
        if (mine.length) await client.del(mine)
        await client.quit()
      }
    }, 200_000)
  }
})
