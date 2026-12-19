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
 * does PostgreSQL deliver notifications in COMMIT order?
 *
 * The router directory's staleness bound rests on one property: when a listener
 * receives its own heartbeat, it has already received every invalidation whose
 * COMMIT was acknowledged before that heartbeat was sent. This probe tries to
 * break that property. It needs a disposable database:
 *
 *   PROBE_DATABASE_URL=postgres://... npx tsx qa/routerDirectory/notify-order-probe.ts
 *
 * Arms:
 *   ordered    two hand-interleaved transactions: the one that notified FIRST
 *              and committed LAST must arrive last; a rollback must not arrive.
 *   concurrent many writers holding their transaction open after pg_notify,
 *              against heartbeats on the same channel.
 *     - missedAtHeartbeat: commits acknowledged before the heartbeat was sent
 *       and not received when it arrived. The property says 0.
 *     - invisibleRows: a notification received whose row a fresh SELECT on
 *       another connection cannot see. Must be 0.
 *     - openAtHeartbeat (CONTROL): writes whose pg_notify STATEMENT returned
 *       before the heartbeat and that had not arrived with it. It must be
 *       greater than 0, or the instrument could not have seen a miss.
 */

import pg from 'pg'
import { envNumber } from '../../src/envNumber.js'

const url = process.env.PROBE_DATABASE_URL
if (!url) throw new Error('PROBE_DATABASE_URL is required (a disposable database)')
const writers = envNumber('PROBE_WRITERS', { fallback: 16, minimum: 1, maximum: 64, integer: true })
const perWriter = envNumber('PROBE_WRITES', { fallback: 500, minimum: 1, maximum: 100_000, integer: true })
const channel = 'rc2_order_probe'
const table = 'rc2_order_probe'

const pool = new pg.Pool({ connectionString: url, max: writers + 8 })
const listener = new pg.Client({ connectionString: url })
const received = new Map<string, number>()
let sequence = 0
let onMessage: (payload: string) => void = () => {}

async function until(label: string, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function orderedArm() {
  const first = await pool.connect()
  const second = await pool.connect()
  const aborted = await pool.connect()
  try {
    await first.query('BEGIN')
    await first.query('SELECT pg_notify($1, $2)', [channel, 'ordered-notified-first'])
    await aborted.query('BEGIN')
    await aborted.query('SELECT pg_notify($1, $2)', [channel, 'ordered-rolled-back'])
    await second.query('BEGIN')
    await second.query('SELECT pg_notify($1, $2)', [channel, 'ordered-notified-second'])
    await second.query('COMMIT')
    await aborted.query('ROLLBACK')
    await first.query('COMMIT')
    await pool.query('SELECT pg_notify($1, $2)', [channel, 'ordered-barrier'])
    await until('ordered barrier', () => received.has('ordered-barrier'))
  } finally {
    first.release()
    second.release()
    aborted.release()
  }
  const order = [...received.entries()].filter(([name]) => name.startsWith('ordered-'))
    .sort((left, right) => left[1] - right[1]).map(([name]) => name)
  return {
    order,
    commitOrder: JSON.stringify(order)
      === JSON.stringify(['ordered-notified-second', 'ordered-notified-first', 'ordered-barrier']),
  }
}

async function concurrentArm() {
  const acknowledged = new Set<string>()
  const notified = new Set<string>()
  const visibility: Promise<void>[] = []
  let invisibleRows = 0
  let visibilityChecks = 0
  let missedAtHeartbeat = 0
  let openAtHeartbeat = 0
  let heartbeats = 0
  const pending = new Map<string, { acknowledged: string[]; notified: string[] }>()
  onMessage = (payload) => {
    if (payload.startsWith('w-')) {
      // One in eight: enough to catch a visibility gap without queueing
      // thousands of SELECTs behind the writers.
      if (++visibilityChecks % 8 === 0) {
        visibility.push(pool.query(`SELECT 1 FROM ${table} WHERE id = $1`, [payload])
          .then((result) => { if (result.rowCount !== 1) invisibleRows += 1 }))
      }
      return
    }
    const sent = pending.get(payload)
    if (!sent) return
    pending.delete(payload)
    heartbeats += 1
    missedAtHeartbeat += sent.acknowledged.filter((id) => !received.has(id)).length
    openAtHeartbeat += sent.notified.filter((id) => !received.has(id)).length
  }
  let writing = true
  const beat = async (name: string) => {
    for (let index = 0; writing; index += 1) {
      const id = `h-${name}-${index}`
      // Only what is still unreceived can be missed; copying the whole history
      // at every beat would make the probe quadratic.
      pending.set(id, {
        acknowledged: [...acknowledged].filter((write) => !received.has(write)),
        notified: [...notified].filter((write) => !received.has(write)),
      })
      await pool.query('SELECT pg_notify($1, $2)', [channel, id])
    }
  }
  const beats = ['a', 'b'].map(beat)
  await Promise.all(Array.from({ length: writers }, async (_, writer) => {
    const client = await pool.connect()
    try {
      for (let index = 0; index < perWriter; index += 1) {
        const id = `w-${writer}-${index}`
        await client.query('BEGIN')
        await client.query(`INSERT INTO ${table}(id) VALUES ($1)`, [id])
        await client.query('SELECT pg_notify($1, $2)', [channel, id])
        notified.add(id)
        if (index % 3 === 0) await client.query('SELECT pg_sleep(0.002)')
        await client.query('COMMIT')
        acknowledged.add(id)
      }
    } finally {
      client.release()
    }
  }))
  writing = false
  await Promise.all(beats)
  await until('every heartbeat', () => pending.size === 0)
  await Promise.all(visibility)
  return {
    writes: acknowledged.size,
    receivedWrites: [...acknowledged].filter((id) => received.has(id)).length,
    heartbeats,
    missedAtHeartbeat,
    openAtHeartbeat,
    visibilitySelects: visibility.length,
    invisibleRows,
  }
}

await listener.connect()
listener.on('notification', (message) => {
  const payload = message.payload ?? ''
  received.set(payload, ++sequence)
  onMessage(payload)
})
await pool.query(`DROP TABLE IF EXISTS ${table}`)
await pool.query(`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`)
await listener.query(`LISTEN ${channel}`)
const version = (await pool.query<{ v: string }>('SELECT version() AS v')).rows[0]?.v
const ordered = await orderedArm()
const concurrent = await concurrentArm()
await pool.query(`DROP TABLE ${table}`)
await listener.end()
await pool.end()

const pass = ordered.commitOrder && concurrent.receivedWrites === concurrent.writes
  && concurrent.heartbeats > 0 && concurrent.missedAtHeartbeat === 0
  && concurrent.visibilitySelects > 0 && concurrent.invisibleRows === 0
const controlValid = concurrent.openAtHeartbeat > 0
console.log(JSON.stringify({ version, writers, perWriter, ordered, concurrent, controlValid, pass: pass && controlValid }, null, 2))
process.exit(pass && controlValid ? 0 : 1)
