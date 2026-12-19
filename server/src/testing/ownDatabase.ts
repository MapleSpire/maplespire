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
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'

/**
 * A DATABASE of its own for a test file, not only a schema
 * (`createIsolatedSchemaDb`): for the files that run `CREATE INDEX
 * CONCURRENTLY` or `REINDEX ... CONCURRENTLY`.
 *
 * Both wait for every transaction holding a snapshot older than the build's
 * — in the SAME database, whatever its schema or table. Postgres 16,
 * `indexcmds.c` `WaitForOlderSnapshots`: `GetCurrentVirtualXIDs(limitXmin,
 * true, false, ...)`, the `false` being `allDbs`. Probed 2026-12-14 on
 * PG 16.15: an open snapshot on an unrelated table in
 * another schema held a CONCURRENTLY build until its 3 s lock_timeout; the
 * same build in another database took 4 ms. So in the shared test database
 * a parallel file's open transaction stalls the build, and the test times
 * out or the bounded build defers (55P03) at random.
 *
 * Advisory locks are per database too: a migration runner's key taken here
 * is not contended by the other files' migrations.
 *
 * Creating a database needs CREATEDB (the CI role is a superuser).
 */
export interface OwnDatabase {
  /** The connection string of the new database. */
  url: string
  /** Drop it (`WITH (FORCE)`: ends any session left on it). Never throws. */
  drop: () => Promise<void>
}

export async function createOwnDatabase(
  connectionString: string,
  name: string,
  options: { extensions?: readonly string[] } = {},
): Promise<OwnDatabase> {
  if (!/^[a-z][a-z0-9_]{0,30}$/.test(name)) {
    throw new Error(`own database name must be a short snake_case identifier, got: ${name}`)
  }
  const database = `${name}_${process.pid}_${Date.now()}`
  // A guarded one-connection pool, not a bare pg.Client (poolErrorGuard.test.ts):
  // an idle connection's error must not crash the test process.
  const onServer = async (url: string, sql: string) => {
    const admin = guardIdleClientErrors(new pg.Pool({ connectionString: url, max: 1 }), 'ownDatabase:admin')
    try { await admin.query(sql) } finally { await admin.end().catch(() => undefined) }
  }
  await onServer(connectionString, `CREATE DATABASE "${database}" TEMPLATE template0`)
  const url = new URL(connectionString)
  url.pathname = `/${database}`
  const drop = async () => {
    await onServer(connectionString, `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined)
  }
  try {
    for (const extension of options.extensions ?? []) {
      if (!/^[a-z][a-z0-9_]*$/.test(extension)) throw new Error(`extension name: ${extension}`)
      await onServer(url.toString(), `CREATE EXTENSION IF NOT EXISTS ${extension}`)
    }
  } catch (error) {
    await drop()
    throw error
  }
  return { url: url.toString(), drop }
}
