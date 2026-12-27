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

import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { createTcpProxy, type TcpProxy } from '../testing/tcpProxy.js'
import { ensureSyncCellOwnershipSchema } from './ownership.js'
import { DIRECTORY_CURRENT_MAX_AGE_MS, WorkspaceDirectory, WorkspaceDirectoryLoadingError } from './workspaceDirectory.js'

const ROUTE_SQL = 'FROM landscapes'
const key = (landscapeId: string, versionId = 'current') => ({ landscapeId, versionId })

/** Real triggers, real NOTIFY, and the directory's pool behind a proxy that can
 * refuse, count statements, or leave the LISTEN connection half-open. The
 * writer does not go through the proxy. */
describe.skipIf(!process.env.TEST_DATABASE_URL)('router workspace directory on PostgreSQL (router directory)', () => {
  let db: IsolatedSchemaDb
  let proxy: TcpProxy
  let pool: pg.Pool
  let directory: WorkspaceDirectory
  const errors: unknown[] = []

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(process.env.TEST_DATABASE_URL!, 'workspace_directory')
    await db.pool.query(`
      CREATE TABLE landscapes (id TEXT PRIMARY KEY, default_version_id TEXT, name TEXT);
      CREATE TABLE versions (
        id TEXT PRIMARY KEY,
        landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
        parent_version_id TEXT,
        kind TEXT NOT NULL DEFAULT 'version',
        status TEXT NOT NULL DEFAULT 'active',
        base_manifest JSONB
      );
    `)
    await ensureSyncCellOwnershipSchema(db.pool)
  })
  afterAll(async () => { await db?.teardown() })

  beforeEach(async () => {
    errors.length = 0
    await db.pool.query('DELETE FROM landscapes')
    await db.pool.query("INSERT INTO landscapes(id, default_version_id) VALUES ('L1', 'V1'), ('L2', 'W1'), ('L3', 'gone')")
    await db.pool.query("INSERT INTO versions(id, landscape_id) VALUES ('V1', 'L1'), ('V2', 'L1'), ('W1', 'L2')")
    proxy = await createTcpProxy(process.env.TEST_DATABASE_URL!)
    pool = guardIdleClientErrors(new pg.Pool({ connectionString: proxy.url, max: 4,
      connectionTimeoutMillis: 3_000, options: `-c search_path=${db.schema}` }), 'directory-test')
    directory = new WorkspaceDirectory({ db: pool, onError: (error) => errors.push(error) })
  })
  afterEach(async () => {
    await directory.stop()
    await pool.end()
    await proxy.stop()
  })

  it('G3: 500 held keys send no route statement, counted on the wire; an unheld one sends exactly one', async () => {
    await directory.start()
    const before = proxy.sent(ROUTE_SQL)
    expect(before, 'the counter sees the full read').toBe(1)
    for (let index = 0; index < 500; index += 1) {
      expect(directory.resolve(key('L1', index % 2 ? 'current' : 'V2'))).toEqual(key('L1', index % 2 ? 'V1' : 'V2'))
    }
    expect(proxy.sent(ROUTE_SQL)).toBe(before)
    const unheld = await Promise.all(Array.from({ length: 50 }, () => directory.resolve(key('nowhere'))))
    expect(unheld).toEqual(Array(50).fill(null))
    expect(proxy.sent(ROUTE_SQL)).toBe(before + 1)
  })

  it('resolves what the SQL resolver resolves: no default, unknown default and merged versions are null', async () => {
    await directory.start()
    expect(await directory.resolve(key('L3'))).toBeNull()
    expect(await directory.resolve(key('L1', 'W1'))).toBeNull()
    await db.pool.query("UPDATE versions SET status = 'merged' WHERE id = 'V1'")
    await vi.waitFor(async () => expect(await directory.resolve(key('L1', 'V1'))).toBeNull(), { timeout: 2_000, interval: 5 })
    expect(await directory.resolve(key('L1'))).toBeNull()
    expect(directory.resolve(key('L1', 'V2'))).toEqual(key('L1', 'V2'))
  })

  it('follows commits, ignores a rollback, and admits a landscape born a moment ago', async () => {
    await directory.start()
    const client = await db.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query("UPDATE landscapes SET default_version_id = 'V2' WHERE id = 'L1'")
      await client.query('ROLLBACK')
    } finally { client.release() }
    await db.pool.query("UPDATE landscapes SET default_version_id = NULL WHERE id = 'L2'")
    // L2's notification was committed after the rollback: once it is here,
    // nothing of the rolled-back change is still on its way.
    await vi.waitFor(async () => expect(await directory.resolve(key('L2'))).toBeNull(), { timeout: 2_000, interval: 5 })
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V1'))
    await db.pool.query("UPDATE landscapes SET default_version_id = 'V2' WHERE id = 'L1'")
    await vi.waitFor(() => expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2')), { timeout: 2_000, interval: 5 })
    await db.pool.query("WITH born AS (INSERT INTO landscapes(id, default_version_id) VALUES ('L4', 'N1') RETURNING id) SELECT * FROM born")
    await db.pool.query("INSERT INTO versions(id, landscape_id) VALUES ('N1', 'L4')")
    expect(await directory.resolve(key('L4'))).toEqual(key('L4', 'N1'))
  })

  it('holds the parent of active drafts only, read by the same statement', async () => {
    await db.pool.query(`INSERT INTO versions(id, landscape_id, kind, parent_version_id, status) VALUES
      ('D1', 'L1', 'draft', 'V1', 'active'), ('D2', 'L1', 'draft', 'V2', 'active'), ('D3', 'L1', 'draft', NULL, 'active'),
      ('D4', 'L1', 'draft', 'V1', 'merged'), ('F1', 'L1', 'version', 'V1', 'active')`)
    await directory.start()
    expect(proxy.sent(ROUTE_SQL)).toBe(1)
    const parents = () => ['D1', 'D2', 'D3', 'D4', 'F1', 'V1'].map((draft) => directory.draftParent('L1', draft))
    expect(parents()).toEqual(['V1', 'V2', null, null, null, null])
    // The active set is what it was before the parents were added.
    expect(directory.snapshot()).toMatchObject({ landscapes: 3, activeVersions: 7 })
    // Created, then merged: through the shipped triggers, which do not watch
    // parent_version_id or kind (written at INSERT only).
    await db.pool.query("INSERT INTO versions(id, landscape_id, kind, parent_version_id) VALUES ('D5', 'L1', 'draft', 'V2')")
    await vi.waitFor(() => expect(directory.draftParent('L1', 'D5')).toBe('V2'), { timeout: 2_000, interval: 5 })
    await db.pool.query("UPDATE versions SET status = 'merged' WHERE id = 'D5'")
    await vi.waitFor(() => {
      expect(directory.draftParent('L1', 'D5')).toBeNull()
      expect(directory.draftParent('L1', 'D1')).toBe('V1')
    }, { timeout: 2_000, interval: 5 })
  })

  it('ends a miss whose connection went half-open, and recovers', async () => {
    await directory.start()
    await vi.waitFor(() => expect(proxy.sent('pg_notify')).toBeGreaterThan(1), { timeout: 5_000 })
    // The miss must reuse a silenced connection: with none idle the pool opens
    // a new one, which answers.
    await vi.waitFor(() => expect(pool.idleCount).toBeGreaterThan(0), { timeout: 5_000, interval: 5 })
    expect(proxy.silence('')).toBeGreaterThan(1)
    const miss = Promise.resolve(directory.resolve(key('absent'))).then(() => 'answered', () => 'refused')
    // The bound is the 5 s query timeout; a hang is what this rules out.
    expect(await Promise.race([miss, new Promise((resolve) => setTimeout(() => resolve('hung'), 12_000))])).toBe('refused')
    expect(directory.resolve(key('L1', 'V1'))).toEqual(key('L1', 'V1'))
    await vi.waitFor(() => expect(directory.snapshot().state).toBe('confirmed'), { timeout: 25_000, interval: 50 })
    expect(await directory.resolve(key('absent'))).toBeNull()
  }, 60_000)

  it('bounds a half-open LISTEN: the alias goes to PostgreSQL in time and the listener is replaced', async () => {
    await directory.start()
    await vi.waitFor(() => expect(proxy.sent('pg_notify')).toBeGreaterThan(0), { timeout: 3_000 })
    expect(proxy.silence('LISTEN workspace_route_changed')).toBe(1)
    await db.pool.query("UPDATE landscapes SET default_version_id = 'V2' WHERE id = 'L1'")
    const committedAt = performance.now()
    let staleUntil = 0
    for (;;) {
      const answer = await directory.resolve(key('L1'))
      if (answer?.versionId === 'V2') break
      expect(answer).toEqual(key('L1', 'V1'))
      staleUntil = performance.now() - committedAt
      expect(staleUntil).toBeLessThan(10_000)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    console.log(JSON.stringify({ event: 'test.directory.half_open', staleForMs: Math.round(staleUntil) }))
    // CONTROL: the socket really was silent; a healthy one takes milliseconds.
    expect(staleUntil).toBeGreaterThan(500)
    expect(staleUntil).toBeLessThanOrEqual(DIRECTORY_CURRENT_MAX_AGE_MS + 50)
    await vi.waitFor(() => expect(directory.snapshot()).toMatchObject({ state: 'confirmed', listenerLosses: 1 }), { timeout: 10_000 })
    await db.pool.query("UPDATE landscapes SET default_version_id = 'V1' WHERE id = 'L1'")
    await vi.waitFor(() => expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V1')), { timeout: 2_000, interval: 5 })
  })

  it('starts without PostgreSQL, refuses, and loads when it comes back', async () => {
    proxy.refuse()
    await directory.start()
    expect(directory.loaded).toBe(false)
    expect(errors.length).toBeGreaterThan(0)
    expect(() => directory.resolve(key('L1'))).toThrow(WorkspaceDirectoryLoadingError)
    proxy.allow()
    await vi.waitFor(() => expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V1')), { timeout: 10_000 })
  })

  it('survives a reset of every connection, and catches a commit made in between', async () => {
    await directory.start()
    proxy.refuse()
    await db.pool.query("UPDATE landscapes SET default_version_id = 'V2' WHERE id = 'L1'")
    expect(directory.resolve(key('L1', 'V1')), 'a concrete version outlives the outage').toEqual(key('L1', 'V1'))
    await vi.waitFor(() => expect(directory.snapshot().state).toBe('unconfirmed'), { timeout: 6_000 })
    await expect(Promise.resolve(directory.resolve(key('L1')))).rejects.toThrow()
    proxy.allow()
    await vi.waitFor(() => expect(directory.snapshot().state).toBe('confirmed'), { timeout: 10_000 })
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
  })
})
