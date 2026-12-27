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

import http, { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeHttpServer, holdMutatingRoutes, InFlightHandlers, LongLivedResponses } from '../../../httpShutdown.js'
import type { McpDeps } from './buildServer.js'
import { registerMcpHttpRoutes } from './http.js'

/** `GET /mcp`: this server is stateless and never speaks first, so the
 * event stream a client opens after `initialize` would stay silent, and hold
 * the shutdown of the cell, which keeps its leases meanwhile. */
describe('GET /mcp', () => {
  let server: Server
  let url: URL
  let inFlight: InFlightHandlers
  const seen: string[] = []

  beforeEach(async () => {
    vi.stubEnv('AUTH', 'off')
    seen.length = 0
    inFlight = new InFlightHandlers()
    const app = holdMutatingRoutes(express(), inFlight)
    app.use(inFlight.middleware())
    app.use(express.json())
    app.use((request, response, next) => {
      // At the headers, not at the end: an endless stream never ends.
      const { writeHead } = response
      response.writeHead = function (this: typeof response, ...args: Parameters<typeof writeHead>) {
        seen.push(`${request.method} ${args[0]}`)
        return writeHead.apply(this, args)
      } as typeof writeHead
      next()
    })
    registerMcpHttpRoutes(app, {} as McpDeps)
    server = createServer(app)
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  })

  const get = () => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((done, fail) => {
    const request = http.get(url, { agent: false, headers: { accept: 'text/event-stream' } }, (response) => {
      let body = ''
      response.on('error', fail)
      response.on('data', (chunk) => { body += String(chunk) })
      response.on('end', () => done({ status: response.statusCode!, headers: response.headers, body }))
    })
    request.on('error', fail)
    request.setTimeout(1_000, () => request.destroy(new Error('the answer never ended')))
  })

  it('answers 405, says what it allows, and ends', async () => {
    const answer = await get()
    expect(answer.status).toBe(405)
    expect(answer.headers.allow).toBe('POST')
    expect(JSON.parse(answer.body)).toMatchObject({ jsonrpc: '2.0', error: { code: -32000 }, id: null })
  })

  it('asks who is calling first: the 401 is what starts the sign-in of a client', async () => {
    vi.stubEnv('AUTH', 'on')
    const answer = await get()
    expect(answer.status).toBe(401)
    expect(answer.headers['www-authenticate']).toContain('resource_metadata=')
  })

  it('the SDK client takes it as "no stream", works, and does not hold the shutdown', async () => {
    const client = new Client({ name: 'test', version: '1' })
    const errors: Error[] = []
    client.onerror = (error) => errors.push(error)
    await client.connect(new StreamableHTTPClientTransport(url))
    try {
      // The client asks for its stream by itself, after `initialized`.
      await vi.waitFor(() => expect(seen.some((line) => line.startsWith('GET'))).toBe(true), { timeout: 2_000, interval: 5 })
      expect((await client.listTools()).tools.length).toBeGreaterThan(10)
      await client.ping()
      expect(errors).toEqual([])
      const outcome = await closeHttpServer(server, { inFlight, longLived: new LongLivedResponses(), graceMs: 800, handlerDeadlineAt: performance.now() + 1_500, log: () => {} })
      expect(outcome.forcedConnections).toBe(false)
      expect(seen.filter((line) => line.startsWith('GET'))).toEqual(['GET 405'])
    } finally {
      await client.close()
    }
  })
})
