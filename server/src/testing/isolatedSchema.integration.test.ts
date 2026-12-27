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

import type { Socket } from 'node:net'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from './isolatedSchema.js'

const CONNECTION = process.env.TEST_DATABASE_URL

describe.skipIf(!CONNECTION)('createIsolatedSchemaDb', () => {
  /** A connection of `db` whose server process cannot end: `holder` reads its temporary table. */
  const held = async (db: IsolatedSchemaDb, holder: pg.Client) => {
    const client = await db.pool.connect()
    client.on('error', () => {})
    await client.query('CREATE TEMP TABLE shadow (id TEXT)')
    const { rows: [session] } = await client.query<{ pid: number; temp: string }>(
      `SELECT pg_backend_pid() AS pid, nspname AS temp FROM pg_namespace WHERE oid = pg_my_temp_schema()`)
    await holder.query('BEGIN')
    await holder.query(`LOCK TABLE ${session!.temp}.shadow IN ACCESS SHARE MODE`)
    // pg_stat_activity is one snapshot per transaction unless told otherwise.
    await holder.query(`SET LOCAL stats_fetch_consistency = 'none'`)
    const state = async () => (await holder.query<{ waits: string | null }>(
      'SELECT wait_event_type AS waits FROM pg_stat_activity WHERE pid = $1', [session!.pid])).rows
    return { client, pid: session!.pid, state }
  }
  const exists = async (holder: pg.Client, schema: string) => (await holder.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema])).rowCount === 1
  const connected = async (body: (holder: pg.Client) => Promise<void>) => {
    const holder = new pg.Client({ connectionString: CONNECTION })
    await holder.connect()
    try {
      await body(holder)
    } finally {
      await holder.end()
    }
  }

  // The second one closes our side at once: only the server can tell that its process still runs.
  it.each([
    ['released', (client: pg.PoolClient) => { client.release(true) }],
    ['cut', (client: pg.PoolClient) => { (client as unknown as { connection: { stream: Socket } }).connection.stream.destroy(); client.release(true) }],
  ])('teardown waits for the server process of a connection that was %s before it drops the schema', async (_, close) => {
    await connected(async (holder) => {
      const db = await createIsolatedSchemaDb(CONNECTION!, 'isolated_teardown')
      const { client, state } = await held(db, holder)
      close(client)
      await expect.poll(state, { timeout: 10_000 }).toEqual([{ waits: 'Lock' }])
      const torn = db.teardown().then(() => 'dropped')
      expect(await Promise.race([torn, new Promise((resolve) => setTimeout(() => resolve('waiting'), 1_000))])).toBe('waiting')
      await holder.query('COMMIT')
      expect(await torn).toBe('dropped')
      expect(await state()).toEqual([])
      expect(await exists(holder, db.schema)).toBe(false)
    })
  }, 30_000)

  it('teardown names the server process that does not end, and leaves the schema', async () => {
    await connected(async (holder) => {
      const db = await createIsolatedSchemaDb(CONNECTION!, 'isolated_teardown', { endWithinMs: 200 })
      const { client, pid } = await held(db, holder)
      client.release(true)
      await expect(db.teardown()).rejects.toThrow(`server processes ${pid} still run`)
      expect(await exists(holder, db.schema)).toBe(true)
      await holder.query('COMMIT')
      await holder.query(`DROP SCHEMA ${db.schema} CASCADE`)
    })
  }, 30_000)
})
