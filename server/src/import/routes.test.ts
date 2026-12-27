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
 * The import routes: validation before any gate, the write gate
 * (`refuseLandscapeMutation`, the one the draft merge takes) before any read
 * of the version, drafts refused, the queue switch, and the three
 * enqueue answers (202 created + nudge, 200 replayed, 409 active). Reads take
 * the org gate AND the workspace gate.
 */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import type { Pool } from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const gate = vi.hoisted(() => ({
  mutationRefused: false,
  inOrg: true,
  access: true,
  calls: [] as string[],
  mutationScope: [] as unknown[][],
}))
const store = vi.hoisted(() => ({
  enqueue: vi.fn(),
  get: vi.fn(),
  list: vi.fn(),
}))

vi.mock('../rbac/workspaceGate.js', () => ({
  refuseLandscapeMutation: vi.fn(async (_pool: unknown, _req: unknown, res: { status(code: number): { json(body: unknown): void } }, landscapeId: unknown, versionId: unknown) => {
    gate.calls.push('mutation')
    gate.mutationScope.push([landscapeId, versionId])
    if (gate.mutationRefused) {
      res.status(403).json({ error: 'Forbidden' })
      return true
    }
    return false
  }),
  requireLandscapeInOrg: vi.fn(async (_pool: unknown, _req: unknown, res: { status(code: number): { json(body: unknown): void } }) => {
    gate.calls.push('org')
    if (!gate.inOrg) res.status(404).json({ error: 'Landscape not found' })
    return gate.inOrg
  }),
  checkWorkspaceAccess: vi.fn(async () => {
    gate.calls.push('access')
    return gate.access
  }),
}))

vi.mock('./jobs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./jobs.js')>()),
  enqueueModelImport: store.enqueue,
  getModelImport: store.get,
  listModelImports: store.list,
}))

const { registerModelImportRoutes } = await import('./routes.js')

const BASE = '/api/landscapes/ls-1/versions/v-1/imports'
const job = { id: 'job-1', state: 'pending', phase: 'queued' }

describe('model import routes', () => {
  let server: Server
  let url: string
  let kind: string | null
  let versionStatus: string
  let running: boolean
  let nudges: number
  let queries: string[]

  beforeEach(async () => {
    gate.mutationRefused = false
    gate.inOrg = true
    gate.access = true
    gate.calls = []
    gate.mutationScope = []
    store.enqueue.mockReset()
    store.get.mockReset()
    store.list.mockReset()
    kind = 'version'
    versionStatus = 'active'
    running = true
    nudges = 0
    queries = []
    const pool = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql)
        return { rows: kind === null ? [] : [{ kind, status: versionStatus }] }
      }),
    } as unknown as Pool
    const app = express()
    app.use(express.json({ limit: '50mb' }))
    app.use((req, _res, next) => { (req as unknown as { auth: unknown }).auth = { userId: 'user-1' }; next() })
    registerModelImportRoutes(app, { pool, queueRunning: () => running, nudge: () => { nudges += 1 } })
    server = createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const post = (body: unknown) => fetch(`${url}${BASE}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const valid = { format: 'structurizr-dsl', source: 'workspace { model { } }', clientRequestId: 'req-00000001' }

  it.each([
    ['a wrong format', { ...valid, format: 'json' }, 400],
    ['an empty source', { ...valid, source: '   ' }, 400],
    ['a short request id', { ...valid, clientRequestId: 'abc' }, 400],
    ['a request id with a slash', { ...valid, clientRequestId: 'abc/defgh' }, 400],
    ['a source over 2 MiB', { ...valid, source: 'x'.repeat(2 * 1024 * 1024 + 1) }, 413],
  ])('refuses %s before any gate or query', async (_label, body, status) => {
    const response = await post(body)
    expect(response.status).toBe(status)
    expect(gate.calls).toEqual([])
    expect(queries).toEqual([])
    expect(store.enqueue).not.toHaveBeenCalled()
  })

  it('takes the write gate first: a refused writer reads nothing and enqueues nothing', async () => {
    gate.mutationRefused = true
    const response = await post(valid)
    expect(response.status).toBe(403)
    expect(gate.calls).toEqual(['mutation'])
    expect(queries).toEqual([])
    expect(store.enqueue).not.toHaveBeenCalled()
  })

  // The gate is the VERSION's, not the landscape's: a writer of this version
  // only (dropping the version left every test green).
  it('asks the write gate for this landscape AND this version', async () => {
    gate.mutationRefused = true
    await post(valid)
    expect(gate.mutationScope).toEqual([['ls-1', 'v-1']])
  })

  it('404 on an unknown version, 409 draft-unsupported on a draft, 503 when the queue is off', async () => {
    kind = null
    expect((await post(valid)).status).toBe(404)
    kind = 'draft'
    const draft = await post(valid)
    expect(draft.status).toBe(409)
    expect(await draft.json()).toEqual({ error: 'draft-unsupported' })
    kind = 'version'
    versionStatus = 'active'
    running = false
    const off = await post(valid)
    expect(off.status).toBe(503)
    expect(await off.json()).toEqual({ error: 'import-queue-off' })
    expect(store.enqueue).not.toHaveBeenCalled()
    expect(nudges).toBe(0)
  })

  // A copy still being prepared, or one that failed, takes
  // no import — refused here, before anything is queued.
  for (const status of ['preparing', 'copy-failed'] as const) {
    it(`409 version-not-active on a « ${status} » version, nothing queued`, async () => {
      versionStatus = status
      const refused = await post(valid)
      expect(refused.status).toBe(409)
      expect(await refused.json()).toEqual({ error: 'version-not-active', status })
      expect(store.enqueue).not.toHaveBeenCalled()
      expect(nudges).toBe(0)
    })
  }

  it('202 and a nudge on a new job; 200 and no nudge on a replay; 409 import-active with the running job', async () => {
    store.enqueue.mockResolvedValueOnce({ kind: 'created', job })
    const created = await post(valid)
    expect(created.status).toBe(202)
    expect(await created.json()).toEqual({ job })
    expect(nudges).toBe(1)
    expect(store.enqueue).toHaveBeenCalledWith(expect.anything(), {
      workspace: { landscapeId: 'ls-1', versionId: 'v-1' },
      requestedBy: 'user-1',
      clientRequestId: valid.clientRequestId,
      source: valid.source,
    })

    store.enqueue.mockResolvedValueOnce({ kind: 'replayed', job })
    const replayed = await post(valid)
    expect(replayed.status).toBe(200)
    expect(nudges).toBe(1)

    store.enqueue.mockResolvedValueOnce({ kind: 'active', job: { ...job, id: 'job-0' } })
    const active = await post({ ...valid, clientRequestId: 'req-00000002' })
    expect(active.status).toBe(409)
    expect(await active.json()).toEqual({ error: 'import-active', job: { ...job, id: 'job-0' } })
    expect(nudges).toBe(1)
  })

  it('reads take the org gate and the workspace gate', async () => {
    store.list.mockResolvedValue([job])
    store.get.mockResolvedValue(job)
    const list = await fetch(`${url}${BASE}?active=1`)
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual({ jobs: [job] })
    expect(store.list).toHaveBeenCalledWith(expect.anything(), { landscapeId: 'ls-1', versionId: 'v-1' }, { activeOnly: true })
    expect((await fetch(`${url}${BASE}/job-1`)).status).toBe(200)
    expect(gate.calls).toEqual(['org', 'access', 'org', 'access'])

    gate.access = false
    gate.calls = []
    expect((await fetch(`${url}${BASE}`)).status).toBe(403)
    expect((await fetch(`${url}${BASE}/job-1`)).status).toBe(403)
    gate.inOrg = false
    expect((await fetch(`${url}${BASE}/job-1`)).status).toBe(404)
    expect(store.list).toHaveBeenCalledTimes(1)
    expect(store.get).toHaveBeenCalledTimes(1)
  })

  it('404 on a job of another workspace (the store answers null)', async () => {
    store.get.mockResolvedValue(null)
    expect((await fetch(`${url}${BASE}/job-x`)).status).toBe(404)
    expect(store.get).toHaveBeenCalledWith(expect.anything(), { landscapeId: 'ls-1', versionId: 'v-1' }, 'job-x')
  })
})
