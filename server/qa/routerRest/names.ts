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
 * What a stopped CONTAINER does to the requests of the other cell. Its
 * name goes with it, and a resolution can then hold a libuv thread for seconds.
 * Run by `names.sh`, which stops and
 * restarts cell `a` while this process, the router, asks:
 *  - a workspace of cell `b`, 20 times a second: its latency is the witness;
 *  - a workspace of cell `a`, 20 times a second: they are what resolves the name;
 *  - a global route, 20 times a second.
 * ARM=pool is the shipped relay. ARM=control takes the shared addresses away
 * from it: one resolution per request, as Node does by itself.
 */

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { performance } from 'node:perf_hooks'
import { DraftParentLookup } from '../../src/syncCells/draftParentLookup.js'
import { CellPool } from '../../src/syncCells/routerCellPool.js'
import { createRouterHttpHandler } from '../../src/syncCells/routerHttpProxy.js'

const PORT = 3001
const EVERY_MS = 50

function cell(id: string): void {
  http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ cellId: id }))
  }).listen(PORT, '0.0.0.0')
  process.on('SIGTERM', () => process.exit(0))
}

function router(): void {
  const control = process.env.ARM === 'control'
  const url = (id: string) => `http://${process.env.PREFIX}-${id}:${PORT}`
  const started = performance.now()
  const at = () => Math.round(performance.now() - started)
  const events: Array<Record<string, unknown>> = []
  const cells = new CellPool(['a', 'b'].map((id) => ({ id, url: url(id) })), {
    log: (event, fields) => events.push({ atMs: at(), event, ...fields }),
  })
  if (control) cells.lookupFor = () => undefined
  cells.start()
  const owner = (partition: number) => {
    const id = partition === 0 ? 'a' : 'b'
    return { partition, cellId: id, token: '1', advertiseUrl: url(id) }
  }
  const relay = createRouterHttpHandler({
    directory: { resolve: (requested) => requested, draftParent: () => null, reread: async () => undefined },
    draftParents: new DraftParentLookup({ db: null as never, limit: 1 }),
    partitionOf: (workspace) => workspace.landscapeId === 'a' ? 0 : 1,
    sampleOwner: owner,
    freshOwner: async (partition) => owner(partition),
    refreshPlacement: async () => undefined,
    pool: cells, liveness: cells, log: () => undefined, onError: () => undefined,
  })
  const server = http.createServer(relay)
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo
    const samples: Array<{ kind: string; atMs: number; ms: number; status: number }> = []
    const ask = (kind: string, path: string) => {
      const atMs = at()
      const done = (status: number) => samples.push({ kind, atMs, ms: at() - atMs, status })
      http.get({ host: '127.0.0.1', port, path, agent: false }, (response) => {
        response.resume()
        response.on('end', () => done(response.statusCode ?? 0))
      }).on('error', () => done(0))
    }
    const timer = setInterval(() => {
      ask('b', '/api/model/lookup?landscapeId=b&versionId=v')
      ask('a', '/api/model/lookup?landscapeId=a&versionId=v')
      ask('global', '/api/themes')
    }, EVERY_MS)
    process.on('SIGTERM', () => {
      clearInterval(timer)
      const kinds = Object.fromEntries(['b', 'a', 'global'].map((kind) => {
        const own = samples.filter((sample) => sample.kind === kind)
        const times = own.map((sample) => sample.ms).sort((left, right) => left - right)
        const failed = own.filter((sample) => sample.status !== 200)
        return [kind, {
          requests: own.length, p50Ms: times[Math.floor(times.length / 2)], p99Ms: times[Math.floor(times.length * 0.99)], maxMs: times.at(-1),
          failed: failed.length, firstFailureAtMs: failed[0]?.atMs ?? null, lastFailureAtMs: failed.at(-1)?.atMs ?? null,
        }]
      }))
      console.log(JSON.stringify({ arm: control ? 'control' : 'pool', kinds, events, cells: cells.snapshot() }))
      process.exit(0)
    })
  })
}

if (process.env.ROLE === 'router') router()
else cell(process.env.ROLE!)
