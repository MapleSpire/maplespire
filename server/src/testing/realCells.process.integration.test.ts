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
 * `createRealCells` never takes a stranger for its cell. On 2026-12-27 one held
 * the cell's port and answered 200 `{}`: `boot` returned, and the test created
 * its landscape there.
 */
import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createRealCells } from './realCells.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const REDIS = process.env.TEST_REDIS_URL

describe.skipIf(!CONNECTION || !REDIS)('createRealCells (real server process)', () => {
  it('refuses to boot on a port where a stranger answers', async () => {
    const asked: string[] = []
    const stranger = http.createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`)
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    })
    stranger.listen(0, '127.0.0.1')
    await once(stranger, 'listening')
    const cells = await createRealCells({ connectionString: CONNECTION!, redisUrl: REDIS!, name: 'port_taken' })
    try {
      const port = String((stranger.address() as AddressInfo).port)
      await expect(cells.boot('taken', { PORT: port })).rejects.toThrow(/cell taken exited 1 before it was ready[^]*EADDRINUSE/)
      expect(asked).toEqual([])
    } finally {
      await cells.cleanup()
      stranger.closeAllConnections()
      stranger.close()
    }
  }, 150_000)
})
