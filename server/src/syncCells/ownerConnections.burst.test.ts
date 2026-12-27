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
 * THE DEFECT the relay's kept connections repair, isolated.
 *
 * Node accepts one connection per turn of its event loop. With a fresh
 * connection per relayed call, an owner whose turns are long accepts a few
 * calls per second, whatever they cost: the others wait in the kernel's queue
 * and the relay gives them up, although the owner may still run them.
 *
 * The owner here is a real server on its own thread whose every turn lasts
 * 50 ms: 120 fresh connections need 6 s, and each call has 5 s. (Under 128
 * calls: past that, macOS refuses connections, which is another failure.)
 */

import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import { requestWorkspaceOwnerJson } from './httpProxy.js'

const TURN_MS = 50
const CALLS = 120

const OWNER = `
  const http = require('node:http')
  const { parentPort } = require('node:worker_threads')
  let connections = 0, runs = 0
  const server = http.createServer((request, response) => {
    request.resume()
    request.on('end', () => { runs += 1; response.setHeader('content-type', 'application/json').end('{"result":1}') })
  })
  server.on('connection', () => { connections += 1 })
  server.listen(0, '127.0.0.1', () => parentPort.postMessage({ port: server.address().port }))
  parentPort.on('message', () => parentPort.postMessage({ connections, runs }))
  const turn = () => { const end = performance.now() + ${TURN_MS}; while (performance.now() < end); setImmediate(turn) }
  turn()
`

describe('a burst of relayed calls towards an owner whose loop is slow', () => {
  let owner: Worker | undefined
  afterEach(async () => { await owner?.terminate() })
  const say = <T>(): Promise<T> => new Promise((resolve) => owner!.once('message', resolve))

  it('is answered whole, over a bounded number of connections, each call run once', async () => {
    owner = new Worker(OWNER, { eval: true })
    const { port } = await say<{ port: number }>()
    const answers = await Promise.all(Array.from({ length: CALLS }, () => requestWorkspaceOwnerJson({
      advertiseUrl: `http://127.0.0.1:${port}`, path: '/api/ai/tools/create_object', body: {}, headers: {},
      sourceCellId: 'landing-cell', timeoutMs: 5_000,
    })))
    const outcomes: Record<string, number> = {}
    for (const answer of answers) {
      const key = 'reason' in answer ? `${answer.kind} ${String(answer.reason)}` : answer.kind
      outcomes[key] = (outcomes[key] ?? 0) + 1
    }
    expect(outcomes).toEqual({ answered: CALLS })
    owner.postMessage('?')
    const seen = await say<{ connections: number; runs: number }>()
    expect(seen.runs).toBe(CALLS)
    // A literal, not the constant of the code under test.
    expect(seen.connections).toBeLessThanOrEqual(64)
  })
})
