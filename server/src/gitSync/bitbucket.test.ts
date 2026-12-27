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

/** The routes of the Git link: who may call which, under which key, and what never comes out. */

import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { bitbucket } from './bitbucket.js'

const servers: Server[] = []
const serve = async (listener: RequestListener) => {
  const server = createServer(listener)
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
afterEach(() => {
  vi.unstubAllEnvs()
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() }
})

it.each([301, 302, 307, 308])('does not follow a redirect (%i): the token stays with Bitbucket', async (status) => {
  const received: Array<string | undefined> = []
  const elsewhere = await serve((req, res) => { received.push(req.headers.authorization); res.writeHead(200, { 'content-type': 'application/json' }).end('{"target":{"hash":"a"}}') })
  vi.stubEnv('BITBUCKET_API_URL', await serve((req, res) => { res.writeHead(status, { location: `${elsewhere}${req.url}` }).end() }))
  await expect(bitbucket({ workspace: 'acme', repository: 'models' }, 'a-token').branchHead('main')).rejects.toMatchObject({ code: 'git-not-found' })
  expect(received).toEqual([])
})
