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
 * The watch that names a full PostgreSQL, and the rule that keeps it from
 * filling: a test that starts a real server gives its idle connections back early.
 */
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { describeConnectionPeak, watchConnections, type ConnectionWatch } from './connectionCeiling.js'
import { SPAWNED_SERVER_POOLS } from './spawnedServerPools.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const SRC = fileURLToPath(new URL('..', import.meta.url))

describe('describeConnectionPeak', () => {
  const byDatabase = [{ database: 'rc33_refusals', connections: 60 }, { database: 'maplespire_ci', connections: 37 }]

  it('at the ceiling: full, with the databases that hold the connections', () => {
    const { full, line } = describeConnectionPeak({ peak: 97, usable: 97, samples: 5, missed: 0, byDatabase })
    expect(full).toBe(true)
    expect(line).toContain('POSTGRES IS FULL: 97 of 97')
    expect(line).toContain('rc33_refusals 60, maplespire_ci 37')
  })

  it('one below: a plain count', () => {
    const { full, line } = describeConnectionPeak({ peak: 96, usable: 97, samples: 5, missed: 0, byDatabase })
    expect(full).toBe(false)
    expect(line).not.toContain('FULL')
    expect(line).not.toContain('NOT ANSWERED')
  })

  it('says that samples got no answer', () => {
    expect(describeConnectionPeak({ peak: 1, usable: 97, samples: 5, missed: 3, byDatabase }).line).toContain('3 NOT ANSWERED')
  })
})

describe('a real server started by a test', () => {
  // Not seen: a path held in a constant, and `backup/coldServer.ts`, which is
  // application code and starts its server with the default pools.
  const code = (file: string) => readFileSync(path.join(SRC, file), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const startsServer = (text: string) => /\b(?:spawn|fork)\([^;{]{0,200}?src\/index\.ts['"`]/.test(text)
  const givesBack = (text: string) => text.lastIndexOf('...SPAWNED_SERVER_POOLS') > text.indexOf('...process.env')

  it('gives idle connections back early: every file that spawns `src/index.ts` spreads SPAWNED_SERVER_POOLS over `process.env`', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'))
    const spawning = files.filter((file) => startsServer(code(file)))
    expect(spawning.length, 'VACUITY: the spelling this looks for is gone').toBeGreaterThanOrEqual(8)
    expect(spawning.filter((file) => !givesBack(code(file)))).toEqual([])
  })

  it('control: the rule reads other spellings, and wants the settings last', () => {
    for (const call of ["spawn(\n  process.execPath, ['--import', 'tsx', 'src/index.ts',], {", 'spawn("npx", ["tsx", "src/index.ts", "x"], {', "fork('src/index.ts', [], {"]) {
      expect(startsServer(call), call).toBe(true)
    }
    expect(startsServer("readFileSync('src/index.ts')")).toBe(false)
    expect(givesBack('env: { ...process.env, ...SPAWNED_SERVER_POOLS }')).toBe(true)
    expect(givesBack('env: { ...SPAWNED_SERVER_POOLS, ...process.env }')).toBe(false)
    expect(givesBack('env: { ...process.env }')).toBe(false)
  })

  it('keeps production\'s pool sizes: a smaller pool is another server', () => {
    const lowers = (text: string) => /_POOL_MAX['"]?\s*:/.test(text)
    expect(lowers("env: { DB_READ_MODEL_POOL_MAX: '2' }")).toBe(true)
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'))
    // This file quotes both spellings.
    const others = files.filter((file) => !file.endsWith('connectionCeiling.integration.test.ts'))
    const usesCells = (text: string) => /\bcreateRealCells\(/.test(text)
    expect(others.filter((file) => usesCells(code(file))).length, 'VACUITY: createRealCells was renamed').toBeGreaterThanOrEqual(3)
    expect(others.filter((file) => (startsServer(code(file)) || usesCells(code(file))) && lowers(code(file)))).toEqual([])
    expect(Object.keys(SPAWNED_SERVER_POOLS).filter((name) => name.endsWith('_POOL_MAX'))).toEqual([])
  })

  it('SPAWNED_SERVER_POOLS gives idle connections back before the default 30 s', () => {
    expect(Number(SPAWNED_SERVER_POOLS.DB_IDLE_TIMEOUT_MS)).toBeGreaterThan(0)
    expect(Number(SPAWNED_SERVER_POOLS.DB_IDLE_TIMEOUT_MS)).toBeLessThan(30_000)
  })

  it('SPAWNED_SERVER_POOLS names settings `dbConfig.ts` reads', () => {
    const config = readFileSync(path.join(SRC, 'dbConfig.ts'), 'utf8')
    expect(Object.keys(SPAWNED_SERVER_POOLS).filter((name) => !config.includes(`env.${name}`))).toEqual([])
  })
})

describe.skipIf(!CONNECTION)('watchConnections (live Postgres)', () => {
  /** PostgreSQL behind a relay that can stop answering, as a frozen one does:
   * it then drops what it receives and never closes. */
  async function relay() {
    const target = new URL(CONNECTION!)
    const near = new Set<net.Socket>()
    const all = new Set<net.Socket>()
    let frozen = false
    let refused = 0
    const server = net.createServer({ allowHalfOpen: true }, (inner) => {
      const outer = net.connect(Number(target.port || 5432), target.hostname)
      near.add(inner)
      all.add(inner).add(outer)
      inner.on('error', () => { refused += 1 })
      outer.on('error', () => inner.destroy())
      inner.on('data', (data) => { if (!frozen) outer.write(data) })
      outer.on('data', (data) => { if (!frozen) inner.write(data) })
      inner.on('end', () => { if (!frozen) outer.end() })
      outer.on('end', () => { if (!frozen) inner.end() })
      inner.on('close', () => { near.delete(inner) })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const url = new URL(CONNECTION!)
    url.hostname = '127.0.0.1'
    url.port = String((server.address() as net.AddressInfo).port)
    return {
      url: url.toString(),
      open: () => near.size,
      freeze: () => { frozen = true },
      /** Writing to a socket whose other end is destroyed is refused. */
      peerIsGone: async () => {
        for (let i = 0; i < 40 && refused === 0; i += 1) {
          for (const socket of near) socket.write('N')
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        return refused > 0
      },
      close: async () => {
        for (const socket of all) socket.destroy()
        await new Promise((resolve) => { server.close(resolve) })
      },
    }
  }

  it('gives its own connection back', async () => {
    const through = await relay()
    try {
      // An answer time longer than the test: only the goodbye can close it.
      const watch = await watchConnections(through.url, 20, 60_000)
      expect(through.open()).toBe(1)
      await watch.stop()
      await expect.poll(through.open).toBe(0)
    } finally {
      await through.close()
    }
  })

  it('PostgreSQL frozen between two samples: the connection is closed all the same', async () => {
    const through = await relay()
    try {
      const watch = await watchConnections(through.url, 60_000, 200)
      await new Promise((resolve) => setTimeout(resolve, 300))
      through.freeze()
      const seen = await watch.stop()
      expect(seen).toMatchObject({ samples: 1, missed: 0 })
      expect(await through.peerIsGone()).toBe(true)
    } finally {
      await through.close()
    }
  })

  it('PostgreSQL frozen during a sample: counts what was not answered', async () => {
    const through = await relay()
    try {
      const watch = await watchConnections(through.url, 20, 200)
      through.freeze()
      await new Promise((resolve) => setTimeout(resolve, 100))
      const seen = await watch.stop()
      expect(seen.missed).toBeGreaterThan(0)
    } finally {
      await through.close()
    }
  })

  it('counts the connections of others, by database, at the highest moment', async () => {
    // The other test files share this PostgreSQL, and their connections come and
    // go: the highest moment of the whole server can fall outside this test's.
    // PostgreSQL shows an ordinary role only the sessions of its own role, so a
    // watch under a role made here counts this test's connections and no others.
    const database = new URL(CONNECTION!).pathname.slice(1)
    const role = `connection_watch_${randomBytes(6).toString('hex')}`
    const as = (name: string) => {
      const url = new URL(CONNECTION!)
      url.username = role
      url.password = role
      url.pathname = `/${name}`
      return url.toString()
    }
    const admin = new pg.Client({ connectionString: CONNECTION! })
    const held: pg.Client[] = []
    const watches: ConnectionWatch[] = []
    const sampleStart = async () => (await admin.query<{ at: string }>(
      `SELECT query_start::text AS at FROM pg_stat_activity
        WHERE usename = $1 AND application_name = 'vitest-connection-watch'`, [role],
    )).rows[0]?.at
    /** Returns once a sample that began after this call has been counted: the
     * watch only begins the next one when it is done with it. */
    const sampled = async () => {
      for (let i = 0; i < 2; i += 1) {
        const before = await sampleStart()
        await expect.poll(sampleStart, { timeout: 10_000, interval: 10 }).not.toBe(before)
      }
    }
    try {
      await admin.connect()
      await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${role}'`)
      const own = await watchConnections(as(database), 20)
      watches.push(own)
      await sampled()
      for (const name of [database, database, database, database, 'postgres']) {
        const client = new pg.Client({ connectionString: as(name) })
        held.push(client)
        await client.connect()
      }
      await sampled()
      // The CI role sees every role. All of these stay open for its whole watch,
      // so they are in each of its samples, the highest included.
      const every = await watchConnections(CONNECTION!, 20)
      watches.push(every)
      const all = await every.stop()
      await Promise.all(held.map((client) => client.end()))
      await sampled()
      const seen = await own.stop()

      // Its own connection and the four; and what was there before and after is not it.
      expect(seen.byDatabase).toEqual([{ database, connections: 5 }, { database: 'postgres', connections: 1 }])
      expect(seen.peak).toBe(6)
      expect(seen.samples).toBeGreaterThan(1)
      expect(seen.usable).toBeGreaterThan(0)
      // Those five, its own connection and the one that made the role.
      expect(all.byDatabase.find((row) => row.database === database)?.connections).toBeGreaterThanOrEqual(7)
      expect(all.byDatabase.find((row) => row.database === 'postgres')?.connections).toBeGreaterThanOrEqual(1)
      expect(all.peak).toBe(all.byDatabase.reduce((sum, row) => sum + row.connections, 0))
    } finally {
      await Promise.allSettled([...watches.map((watch) => watch.stop()), ...held.map((client) => client.end())])
      await admin.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {})
      await admin.end()
    }
  })
})
