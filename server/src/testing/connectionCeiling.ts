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
 * Names the one failure no test can name: the run filled PostgreSQL.
 *
 * Every file shares one PostgreSQL. Past `max_connections` it refuses whoever
 * asks next ("sorry, too many clients already"), so the files that go red are
 * the neighbours of the one that took the connections. This watch holds ONE
 * connection for the whole run, taken before any test, and samples who holds
 * the others.
 *
 * It samples: a peak shorter than `everyMs` can be missed. A sample PostgreSQL
 * does not answer is counted, and said: the peak is then only what was seen.
 * PostgreSQL shows an ordinary role only the sessions of its own role.
 */
import pg from 'pg'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'

export interface ConnectionPeak {
  /** Client connections at the highest sample, this watch's own included. */
  peak: number
  /** What PostgreSQL gives to THIS role before it refuses: all of them to a
   * superuser, which the CI role is; an ordinary role lacks the reserved ones. */
  usable: number
  samples: number
  /** Samples that got no answer. */
  missed: number
  /** At the peak, by database: the suites that start servers have their own. */
  byDatabase: { database: string; connections: number }[]
}

export interface ConnectionWatch { stop(): Promise<ConnectionPeak> }

export async function watchConnections(connectionString: string, everyMs = 200, answerMs = 2_000): Promise<ConnectionWatch> {
  // One connection, never idled out. If it is lost the pool takes another, and
  // the samples it could not make meanwhile are `missed`.
  const pool = guardIdleClientErrors(new pg.Pool({
    connectionString, application_name: 'vitest-connection-watch', max: 1, idleTimeoutMillis: 0,
    connectionTimeoutMillis: 5_000, query_timeout: answerMs,
  }), 'vitest-connection-watch')
  let client: pg.PoolClient | undefined
  let closed: Promise<void> = Promise.resolve()
  pool.on('connect', (connected) => {
    client = connected
    closed = new Promise((resolve) => { connected.once('end', () => resolve()) })
  })
  let usable: number
  try {
    usable = Number((await pool.query<{ usable: number }>(
      `SELECT current_setting('max_connections')::int - CASE WHEN rolsuper THEN 0
              ELSE current_setting('superuser_reserved_connections')::int END AS usable
         FROM pg_roles WHERE rolname = current_user`,
    )).rows[0].usable)
  } catch (error) {
    await pool.end().catch(() => {})
    throw error
  }
  const seen: ConnectionPeak = { peak: 0, usable, samples: 0, missed: 0, byDatabase: [] }
  const sample = async () => {
    const { rows } = await pool.query<{ database: string; connections: number }>(
      `SELECT coalesce(datname, '-') AS database, count(*)::int AS connections
         FROM pg_stat_activity WHERE backend_type = 'client backend'
        GROUP BY 1 ORDER BY 2 DESC, 1`,
    )
    const total = rows.reduce((sum, row) => sum + row.connections, 0)
    seen.samples += 1
    if (total > seen.peak) Object.assign(seen, { peak: total, byDatabase: rows })
  }
  let stopping = false
  let wake = () => {}
  const loop = (async () => {
    while (!stopping) {
      await sample().catch(() => { seen.missed += 1 })
      if (stopping) break
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, everyMs)
        wake = () => { clearTimeout(timer); resolve() }
      })
    }
  })()
  return {
    stop: async () => {
      stopping = true
      wake()
      await loop
      // A PostgreSQL that is frozen never answers the goodbye either, and
      // `pool.end()` does not wait for its clients: the client's own `end` does.
      let timer: ReturnType<typeof setTimeout> | undefined
      const left = await Promise.race([
        pool.end().catch(() => {}).then(() => closed).then(() => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), answerMs) }),
      ])
      clearTimeout(timer)
      if (!left) (client as unknown as { connection: { stream: { destroy(): void } } } | undefined)?.connection.stream.destroy()
      return seen
    },
  }
}

/** One line for the log, and whether the run reached what PostgreSQL gives. */
export function describeConnectionPeak(seen: ConnectionPeak): { full: boolean; line: string } {
  const holders = seen.byDatabase.slice(0, 5).map((row) => `${row.database} ${row.connections}`).join(', ')
  const full = seen.usable > 0 && seen.peak >= seen.usable
  const count = `${seen.peak} of ${seen.usable} usable connections at the peak (${holders || 'none seen'}; ${seen.samples} samples${seen.missed > 0 ? `; ${seen.missed} NOT ANSWERED, so the real peak may be higher` : ''})`
  return {
    full,
    line: full
      ? `POSTGRES IS FULL: ${count}. "sorry, too many clients already" can then fail ANY file, so read this before the red tests: `
        + 'the databases named here hold the connections. See that each closes its pools and servers, and that servers get src/testing/spawnedServerPools.ts; never smaller pools than production.'
      : `PostgreSQL connections: ${count}.`,
  }
}
