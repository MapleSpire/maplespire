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
 * the default-version carry work (G1): the durable-heads route's default-version read bounds its WORK,
 * not only its wait, against a real PostgreSQL. `askedDefaultVersion`'s 500 ms
 * deadline alone only stops the WAIT: each ack's read kept its client until
 * the database answered, so a burst of acks exhausted the pool it ran on — the
 * primary pool, every route's. Measured on 2026-12-18 with the read on a
 * primary-like pool (no timeouts, max 3): six acks under a held lock left 3
 * clients out, 3 callers waiting and 3 backends waiting on the lock, and
 * another query on that pool got no answer. Through
 * `defaultVersionReadPoolConfig` each bound is exercised here by the case it
 * exists for:
 *   - a locked table: `lock_timeout`, PostgreSQL cancels the statement;
 *   - a database gone silent after connect: `query_timeout`, the client is
 *     removed (`release(err)`);
 *   - a connect that never completes: `connectionTimeoutMillis`.
 * The silent cases run through a TCP proxy that stops forwarding: no lock and no `pg_sleep` can make a database silent.
 */
import net from 'node:net'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defaultVersionReadPoolConfig } from '../dbConfig.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { askedDefaultVersion } from './workspaceGate.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL
const APPLICATION = 'rc10-g1-default-version'

/** A TCP proxy to PostgreSQL that can stop forwarding in both directions. */
function silencingProxy(target: URL) {
  let silent = false
  const sockets = new Set<net.Socket>()
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname)
    sockets.add(client); sockets.add(upstream)
    client.on('data', (chunk) => { if (!silent) upstream.write(chunk) })
    upstream.on('data', (chunk) => { if (!silent) client.write(chunk) })
    const close = () => { client.destroy(); upstream.destroy() }
    client.on('error', close); upstream.on('error', close)
    client.on('close', close); upstream.on('close', close)
  })
  return {
    listen: () => new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port))),
    silence: (value: boolean) => { silent = value },
    dropAll: () => { for (const socket of sockets) socket.destroy(); sockets.clear() },
    close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()) }),
  }
}

describe.skipIf(!TEST_DATABASE_URL)('askedDefaultVersion bounds its work (live Postgres)', () => {
  let db: IsolatedSchemaDb
  const rejections: unknown[] = []
  const uncaught: unknown[] = []
  const onRejection = (reason: unknown) => { rejections.push(reason) }
  const onUncaught = (error: unknown) => { uncaught.push(error) }

  beforeAll(async () => {
    process.on('unhandledRejection', onRejection)
    process.on('uncaughtException', onUncaught)
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'asked_default_version')
    await db.pool.query('CREATE TABLE landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT)')
    await db.pool.query("INSERT INTO landscapes (id, name, default_version_id) VALUES ('L1', 'One', 'V2')")
  })

  afterAll(async () => {
    process.off('unhandledRejection', onRejection)
    process.off('uncaughtException', onUncaught)
    await db?.teardown()
  })

  const routePoolFor = (url: string) => guardIdleClientErrors(new pg.Pool({
    ...defaultVersionReadPoolConfig({ DATABASE_URL: url }),
    application_name: APPLICATION,
    options: `-c search_path=${db.schema}`,
  }), 'asked-default-version:test')
  const ask = (pool: pg.Pool) => askedDefaultVersion(pool, { default: '1' }, 'L1')
  const burst = (pool: pg.Pool, n: number) => Promise.all(Array.from({ length: n }, () => ask(pool)))
  /** Polls until nothing is out and nobody waits, then reports the pool. */
  const settled = async (pool: pg.Pool, ms: number) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline && (pool.totalCount - pool.idleCount > 0 || pool.waitingCount > 0)) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return { checkedOut: pool.totalCount - pool.idleCount, waiting: pool.waitingCount, total: pool.totalCount }
  }
  const waitingOnTheLock = async () => Number((await db.pool.query<{ n: string }>(
    "SELECT count(*) AS n FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'", [APPLICATION],
  )).rows[0]!.n)
  const nothingEscaped = () => expect({ uncaught, rejections }).toEqual({ uncaught: [], rejections: [] })

  it('a locked table: every ack omits the field, the clients come back, no backend is left waiting, another route answers', async () => {
    const pool = routePoolFor(TEST_DATABASE_URL!)
    const locker = await db.pool.connect()
    try {
      await expect(ask(pool), 'void-run guard: unlocked, it answers').resolves.toBe('V2')
      await locker.query('BEGIN')
      await locker.query('LOCK TABLE landscapes IN ACCESS EXCLUSIVE MODE')
      // Sequential, like successive acks, then a burst six times the pool.
      for (let i = 0; i < 6; i++) await expect(ask(pool)).resolves.toBeUndefined()
      const started = Date.now()
      await expect(burst(pool, 12)).resolves.toEqual(Array(12).fill(undefined))
      expect(Date.now() - started, 'the burst is answered at the deadline').toBeLessThan(1_000)
      const after = await settled(pool, 3_000)
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline && await waitingOnTheLock() > 0) await new Promise((resolve) => setTimeout(resolve, 100))
      expect({ checkedOut: after.checkedOut, waiting: after.waiting, backendsWaitingOnTheLock: await waitingOnTheLock() })
        .toEqual({ checkedOut: 0, waiting: 0, backendsWaitingOnTheLock: 0 })
      const other = await Promise.race([
        db.pool.query('SELECT 1 AS one').then((result) => result.rows[0]?.one),
        new Promise((resolve) => setTimeout(() => resolve('no answer'), 1_000)),
      ])
      expect(other, 'another route answers while the lock holds').toBe(1)
      await locker.query('ROLLBACK')
      await expect(ask(pool), 'the pool serves again').resolves.toBe('V2')
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined)
      locker.release()
      await pool.end().catch(() => undefined)
    }
    nothingEscaped()
  }, 30_000)

  it('a database silent after connect: answered at the deadline, every slot comes back, it serves again (query_timeout)', async () => {
    const proxy = silencingProxy(new URL(TEST_DATABASE_URL!))
    const url = new URL(TEST_DATABASE_URL!); url.hostname = '127.0.0.1'; url.port = String(await proxy.listen())
    const pool = routePoolFor(url.toString())
    try {
      await expect(ask(pool), 'void-run guard: through the proxy, it answers').resolves.toBe('V2')
      proxy.silence(true)
      const started = Date.now()
      await expect(burst(pool, 6)).resolves.toEqual(Array(6).fill(undefined))
      expect(Date.now() - started).toBeLessThan(1_000)
      const after = await settled(pool, 4_000)
      expect({ checkedOut: after.checkedOut, waiting: after.waiting }).toEqual({ checkedOut: 0, waiting: 0 })
      proxy.silence(false)
      proxy.dropAll()
      let served: string | undefined
      const until = Date.now() + 5_000
      while (Date.now() < until && served !== 'V2') served = await ask(pool)
      expect(served, 'the pool serves again once the network is back').toBe('V2')
    } finally {
      proxy.silence(false)
      await pool.end().catch(() => undefined)
      await proxy.close()
    }
    nothingEscaped()
  }, 30_000)

  it('a connect that never completes: answered at the deadline, nothing stays out (connectionTimeoutMillis)', async () => {
    const proxy = silencingProxy(new URL(TEST_DATABASE_URL!))
    const url = new URL(TEST_DATABASE_URL!); url.hostname = '127.0.0.1'; url.port = String(await proxy.listen())
    proxy.silence(true)
    const pool = routePoolFor(url.toString())
    try {
      const started = Date.now()
      await expect(burst(pool, 6)).resolves.toEqual(Array(6).fill(undefined))
      expect(Date.now() - started).toBeLessThan(1_000)
      expect(await settled(pool, 5_000)).toEqual({ checkedOut: 0, waiting: 0, total: 0 })
    } finally {
      await pool.end().catch(() => undefined)
      await proxy.close()
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
    nothingEscaped()
  }, 30_000)
})
