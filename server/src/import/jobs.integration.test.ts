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
 * The fences of `model_import_jobs` against a REAL Postgres.
 *
 * With the first version, the only DB test
 * (`modelImport.integration.test.ts`) could not fail on them: removing
 * `generation` or `claimed_by` from the fence, the `claimed_by` filter of
 * `releaseOwnClaims`, or the partial unique index that keeps ONE pending
 * import per workspace across cells left it green — the in-memory store
 * of `importQueue.test.ts` was their only check. These cases began as
 * probes and are kept as they ran, plus the `written` marker
 * added afterwards.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Repo } from '@automerge/automerge-repo'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import * as jobs from './jobs.js'
import { createModelImportQueue } from './importQueue.js'

const CONNECTION = process.env.TEST_DATABASE_URL

describe.skipIf(!CONNECTION)('model_import_jobs fences against a real Postgres', () => {
  let database: IsolatedSchemaDb
  let n = 0
  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'imp1_jobs_fences')
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, root_url TEXT, kind TEXT NOT NULL DEFAULT 'version',
      status TEXT NOT NULL DEFAULT 'active')`)
    await jobs.ensureModelImportSchema(database.pool)
  }, 60_000)
  afterAll(async () => { await database?.teardown() })

  const workspace = async (rootUrl = 'automerge:none') => {
    n += 1
    const key = { landscapeId: `ls-${n}`, versionId: `v-${n}` }
    await database.pool.query('INSERT INTO versions (id, landscape_id, root_url) VALUES ($1, $2, $3)', [key.versionId, key.landscapeId, rootUrl])
    return key
  }
  const enqueue = async (key: { landscapeId: string; versionId: string }, req = 'request-0001', source = 'workspace { }') =>
    jobs.enqueueModelImport(database.pool, { workspace: key, requestedBy: 'u', clientRequestId: req, source })

  it('two cells claiming the same job at once: exactly one wins', async () => {
    const key = await workspace()
    const created = await enqueue(key)
    const a = jobs.modelImportPgStore(database.pool, 'cell-a', 60_000)
    const b = jobs.modelImportPgStore(database.pool, 'cell-b', 60_000)
    const wins = (await Promise.all([a.claim(created.job.id), b.claim(created.job.id), a.claim(created.job.id), b.claim(created.job.id)])).filter(Boolean)
    expect(wins).toHaveLength(1)
  })

  it('generation fence, SAME cell id: a stale claim records nothing after a re-claim', async () => {
    const key = await workspace()
    const created = await enqueue(key)
    const a = jobs.modelImportPgStore(database.pool, 'cell-gen', 60_000)
    const first = (await a.claim(created.job.id))!
    expect(await a.releaseOwnClaims()).toBe(1)
    const second = (await a.claim(created.job.id))!
    expect(second.generation).not.toBe(first.generation)
    expect(await a.progress(first, 'writing', { done: 1, total: 2 })).toBe(false)
    expect(await a.savePlan(first, { stale: true })).toBe(false)
    expect(await a.markWritten(first, { mode: 'summary', documents: 1 })).toBe(false)
    expect(await a.holds(first)).toBe(false)
    expect(await a.finish(first, { state: 'failed', outcome: { stale: true } })).toBe(false)
    expect(await a.holds(second)).toBe(true)
    expect(await a.finish(second, { state: 'applied', outcome: {} })).toBe(true)
  })

  it('releaseOwnClaims of cell B leaves cell A’s live claim alone', async () => {
    const key = await workspace()
    const created = await enqueue(key)
    const a = jobs.modelImportPgStore(database.pool, 'cell-a', 60_000)
    const b = jobs.modelImportPgStore(database.pool, 'cell-b', 60_000)
    const claim = (await a.claim(created.job.id))!
    await b.releaseOwnClaims()
    expect(await a.holds(claim)).toBe(true)
    expect(await b.claim(created.job.id)).toBeNull()
  })

  it('a claim handed back (not yet re-claimed) cannot be finished by its old run', async () => {
    const key = await workspace()
    const created = await enqueue(key)
    const a = jobs.modelImportPgStore(database.pool, 'cell-a', 60_000)
    const claim = (await a.claim(created.job.id))!
    await a.releaseOwnClaims()
    expect(await a.finish(claim, { state: 'applied', outcome: {} })).toBe(false)
  })

  it('at most one pending job per workspace; a finished one frees it', async () => {
    const key = await workspace()
    const first = await enqueue(key, 'request-0001')
    expect(first.kind).toBe('created')
    expect((await enqueue(key, 'request-0002')).kind).toBe('active')
    const a = jobs.modelImportPgStore(database.pool, 'cell-a', 60_000)
    const claim = (await a.claim(first.job.id))!
    await a.finish(claim, { state: 'failed', outcome: {} })
    expect((await enqueue(key, 'request-0003')).kind).toBe('created')
  })

  it('savePlan and markWritten are once; a re-claim reads `written` back', async () => {
    const key = await workspace()
    const created = await enqueue(key)
    const a = jobs.modelImportPgStore(database.pool, 'cell-a', 60_000)
    const claim = (await a.claim(created.job.id))!
    expect(claim.written).toBeNull()
    expect(await a.savePlan(claim, { v: 1 })).toBe(true)
    expect(await a.savePlan(claim, { v: 2 })).toBe(false)
    expect(await a.markWritten(claim, { mode: 'ordinary', documents: 3 })).toBe(true)
    expect(await a.markWritten(claim, { mode: 'summary', documents: 9 })).toBe(false)
    await a.releaseOwnClaims()
    const again = (await a.claim(created.job.id))!
    expect(again.written).toEqual({ mode: 'ordinary', documents: 3 })
    expect(again.plan).toEqual({ v: 1 })
  })

  // Authorization rests on the workspace in the URL: a job is read ONLY
  // through its own workspace (the route test mocks the store,
  // so dropping this filter left every test green: an IDOR).
  it('a job is never read through another workspace', async () => {
    const mine = await workspace()
    const other = await workspace()
    const created = await enqueue(mine)
    expect(await jobs.getModelImport(database.pool, mine, created.job.id)).toMatchObject({ id: created.job.id })
    expect(await jobs.getModelImport(database.pool, other, created.job.id)).toBeNull()
    expect(await jobs.getModelImport(database.pool, { landscapeId: other.landscapeId, versionId: mine.versionId }, created.job.id)).toBeNull()
    expect(await jobs.listModelImports(database.pool, other, { activeOnly: false })).toEqual([])
  })

  // The idempotence key is (version, AUTHOR, request id): another author's
  // request with the same id is a new import, never a replay of someone
  // else's job.
  it('the same request id from another author is not a replay', async () => {
    const key = await workspace()
    const first = await jobs.enqueueModelImport(database.pool, { workspace: key, requestedBy: 'alice', clientRequestId: 'shared-0001', source: 'workspace { }' })
    const a = jobs.modelImportPgStore(database.pool, 'cell-a', 60_000)
    await a.finish((await a.claim(first.job.id))!, { state: 'failed', outcome: {} })
    expect((await jobs.enqueueModelImport(database.pool, { workspace: key, requestedBy: 'alice', clientRequestId: 'shared-0001', source: 'workspace { }' })).kind).toBe('replayed')
    const other = await jobs.enqueueModelImport(database.pool, { workspace: key, requestedBy: 'bob', clientRequestId: 'shared-0001', source: 'workspace { }' })
    expect(other.kind).toBe('created')
    expect(other.job.id).not.toBe(first.job.id)
    expect(other.job.requestedBy).toBe('bob')
  })

  it('the version row deleted mid-write: the run yields, nothing thrown, the row gone with it', async () => {
    const repo = new Repo({ network: [] })
    const meta = repo.create({ domains: {} })
    const root = repo.create({ modelMetaUrl: meta.url })
    const key = await workspace(root.url)
    const created = await enqueue(key)
    let afterCheckpoint = false
    const queue = createModelImportQueue({
      store: jobs.modelImportPgStore(database.pool, 'cell-a', 60_000),
      db: database.pool,
      repo: () => repo,
      owns: (w) => w.versionId === key.versionId,
      killSwitch: () => true,
      cellId: 'cell-a',
      runPipeline: async () => ({ objects: [], connections: [], groups: [], tags: [], diagrams: [{ id: 'd1', name: 'D', type: 'context', objectIds: [], connectionIds: [], groupIds: [] }], diagramDocs: { d1: { id: 'd1' } }, stats: {}, layoutChosen: {}, flows: [], warnings: [], entryDiagramId: 'd1' }) as never,
      write: async (args) => {
        await database.pool.query('DELETE FROM versions WHERE id = $1', [key.versionId])
        await args.checkpoint()
        afterCheckpoint = true
        return { mode: 'summary', touchedDocumentIds: [] }
      },
      sleep: async () => {},
      log: () => {},
      warn: () => {},
    })
    await queue.tick()
    expect(afterCheckpoint).toBe(false)
    expect((await database.pool.query('SELECT 1 FROM model_import_jobs WHERE id = $1', [created.job.id])).rowCount).toBe(0)
    await repo.shutdown().catch(() => undefined)
  })

  it('a DSL parse error through the REAL worker fails the job at once, uncounted, no plan', async () => {
    const repo = new Repo({ network: [] })
    const meta = repo.create({ domains: { d: { id: 'domain-a' } } })
    const root = repo.create({ modelMetaUrl: meta.url })
    const key = await workspace(root.url)
    const created = await enqueue(key, 'request-0001', 'workspace {\n  model {\n    a = softwareSystem "A" {{{ \n')
    const queue = createModelImportQueue({
      store: jobs.modelImportPgStore(database.pool, 'cell-a', 60_000),
      db: database.pool,
      repo: () => repo,
      owns: (w) => w.versionId === key.versionId,
      killSwitch: () => true,
      cellId: 'cell-a',
      write: async () => { throw new Error('must not write') },
      sleep: async () => {},
      log: () => {},
      warn: () => {},
    })
    const results = await queue.tick()
    const job = await jobs.getModelImport(database.pool, key, created.job.id)
    const plan = await database.pool.query('SELECT plan FROM model_import_jobs WHERE id = $1', [created.job.id])
    expect(results).toEqual([{ id: created.job.id, result: 'finished', state: 'failed', recorded: true }])
    expect(job).toMatchObject({ state: 'failed', attempts: 0, outcome: { reason: 'parse' } })
    expect(plan.rows[0].plan).toBeNull()
    await repo.shutdown().catch(() => undefined)
  }, 60_000)
})
