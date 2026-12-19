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

import type pg from 'pg'

/**
 * Turns a client the code under test never gives back into a failed test. Left
 * alone, it makes every later `connect()` and `pool.end()` wait for ever, and
 * the suite hangs instead of failing.
 *
 * Call the returned function after each test: it waits up to a second for the
 * clients still out, destroys the rest, and throws if there were any.
 */
export function watchCheckedOutClients(pool: pg.Pool): () => Promise<void> {
  const out = new Set<pg.PoolClient>()
  pool.on('acquire', (client) => { out.add(client) })
  pool.on('release', (_error, client) => { out.delete(client as pg.PoolClient) })
  return async () => {
    const deadline = Date.now() + 1_000
    while (out.size && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
    const leaked = [...out]
    out.clear()
    for (const client of leaked) client.release(true)
    if (leaked.length) throw new Error(`${leaked.length} pool client(s) never given back`)
  }
}
