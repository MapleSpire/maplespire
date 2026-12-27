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

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { AutomergeResidencyLeases } from '../automergeResidency.js'
import { cachedHandles } from '../automergeRepoCompat.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { setWorkspaceDocumentsRegistrationForTest } from '../rbac/docScope.js'
import { ensureReadModelSchema } from './schema.js'
import { shardsRankedAbove } from './ordinaryShardPrecedence.js'
import { startReadModelProjector } from './projectorService.js'
import type { OrdinaryHeadRotationConfig } from './ordinaryHeadRotation.js'
import type { WorkspaceKey } from './projector.js'

/**
 * What a base-shard delta reads the shards ranked above it FROM, one test per
 * source: the resident documents, a parked retired head's snapshot, a parked
 * sealed fold product's index. Real rotations, folds, leases and storage.
 */
const connection = process.env.TEST_DATABASE_URL
const suite = describe.skipIf(!connection)
const WS: WorkspaceKey = { landscapeId: 'ls-shard-sources', versionId: 'v1' }
/** Changes per head: its creating change plus three entities. */
const THRESHOLD = 4
/** Two heads of three entities fold into six: sealed. */
const CEILING = 5
let db: IsolatedSchemaDb

type Entity = { id: string; [field: string]: unknown }
type Field = 'objects' | 'connections'
type Shard = Record<Field, Record<string, Entity>>
type Meta = {
  objectShardUrls: string[]; connectionShardUrls: string[]
  editsObjectShardUrl: string; editsObjectShardUrls: string[]
  editsConnectionShardUrl: string; editsConnectionShardUrls: string[]
  groups: Record<string, unknown>
}

async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = await fn()
    if (ok(v) || Date.now() - start > ms) return v
    await new Promise((r) => setTimeout(r, 20))
  }
}
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms))
const docId = (url: string) => url.replace(/^automerge:/, '')
const served = async (field: Field, id: string) => (await db.pool.query<{ data: Entity }>(
  `SELECT data FROM ${field === 'objects' ? 'ro_objects' : 'ro_connections'} WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
  [WS.landscapeId, WS.versionId, id])).rows[0]?.data
/** An entity of either kind; `tag` is the field the assertions read. */
const entity = (field: Field, id: string, tag: string): Entity => field === 'objects'
  ? { id, name: id, type: 'system', tag }
  : { id, fromId: 'o1', toId: 'o2', label: id, tag }

async function workspace() {
  const repo = new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 60_000 })
  const base = repo.create({ objects: {
    o1: entity('objects', 'o1', 'base'), o2: entity('objects', 'o2', 'base'), x: entity('objects', 'x', 'base'), y: entity('objects', 'y', 'base'),
  } })
  const connBase = repo.create({ connections: { x: entity('connections', 'x', 'base'), y: entity('connections', 'y', 'base') } })
  const head = repo.create({ objects: {}, writeBatchIds: [] })
  const connHead = repo.create({ connections: {}, writeBatchIds: [] })
  const meta = repo.create<Meta>({
    objectShardUrls: [base.url, head.url], connectionShardUrls: [connBase.url, connHead.url],
    editsObjectShardUrl: head.url, editsObjectShardUrls: [head.url],
    editsConnectionShardUrl: connHead.url, editsConnectionShardUrls: [connHead.url], groups: {},
  })
  const registry = repo.create({ diagrams: {} })
  const root = repo.create({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [registry.url] })
  const handles = [base, connBase, head, connHead, meta, registry, root] as Array<DocHandle<unknown>>
  await Promise.all(handles.map((h) => h.whenReady()))
  await repo.flush()
  for (const handle of handles) await register(String(handle.documentId))
  return {
    repo, meta, rootUrl: root.url,
    baseOf: (field: Field) => (field === 'objects' ? base : connBase) as unknown as DocHandle<Shard>,
    headUrl: (field: Field) => field === 'objects' ? meta.doc()!.editsObjectShardUrl : meta.doc()!.editsConnectionShardUrl,
  }
}
type Workspace = Awaited<ReturnType<typeof workspace>>
const register = (documentId: string) => db.pool.query(
  'INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
  [documentId, WS.landscapeId, WS.versionId])

/** Write `first` then fillers into the current head until it rotates. */
async function fillAndRotate(ws: Workspace, field: Field, tag: string, first?: Entity): Promise<string> {
  const url = ws.headUrl(field)
  const head = await ws.repo.find<Shard>(url as AutomergeUrl)
  if (first) head.change((d) => { d[field][first.id] = { ...first } })
  for (let n = 0; A.stats(head.doc() as A.Doc<unknown>).numChanges < THRESHOLD; n += 1) {
    head.change((d) => { d[field][`${tag}-${n}`] = entity(field, `${tag}-${n}`, tag) })
  }
  expect(await until(() => ws.headUrl(field), (now) => now !== url, 45_000)).not.toBe(url)
  return docId(url)
}

const config = (fold: boolean): OrdinaryHeadRotationConfig => ({
  mode: 'on', allowlist: 'all', maxActors: 1_000_000, maxChanges: THRESHOLD, deferral: { quietMs: 0, maxMs: 0 },
  ...(fold ? { chainFold: { minChain: 2, budget: 2, retainMs: 86_400_000, segmentCeiling: CEILING, windowEntities: 4 * CEILING } } : {}),
})
const start = (ws: Workspace, residency: AutomergeResidencyLeases, fold: boolean) => startReadModelProjector(
  ws.repo, ws.rootUrl, db.pool, WS, residency, 0, undefined, undefined, undefined, undefined, config(fold))

describe('shardsRankedAbove', () => {
  it('ranks a shard listed twice by its LAST position, as the cold build does', () => {
    expect(shardsRankedAbove('s1', ['s1', 's2', 's1', 's3'], [], undefined)).toEqual(['s3'])
  })
})

suite('ordinary shard precedence: every source a shard ranked above is read from', () => {
  let lines: Array<Record<string, unknown>> = []
  let restore: Array<() => void> = []
  const urlsOf = (event: string) => lines.filter((line) => line.event === event).map((line) => docId(String(line.url)))
  beforeAll(async () => {
    db = await createIsolatedSchemaDb(connection!, 'ordinary_shard_precedence_sources')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query('CREATE TABLE scopes (kind TEXT, landscape_id TEXT, version_id TEXT, org_id TEXT)')
  })
  afterAll(async () => { await settle(500); await db?.teardown() })
  beforeEach(() => {
    // One landscape per test: a stopped projector's last pass may still be
    // running, and a TRUNCATE under it can deadlock.
    WS.landscapeId = `ls-shard-sources-${Math.random().toString(36).slice(2)}`
    process.env.AM_ORDINARY_FOLD_ARRIVAL_POLL_MS = '200'
    process.env.AM_ORDINARY_RETIRED_HEAD_PARK_MS = '300'
    lines = []
    const capture = (...args: unknown[]) => {
      if (typeof args[0] !== 'string' || !args[0].startsWith('{')) return
      try { lines.push(JSON.parse(args[0]) as Record<string, unknown>) } catch { /* not ours */ }
    }
    restore = (['log', 'warn', 'error'] as const).map((level) => {
      const spy = vi.spyOn(console, level).mockImplementation(capture)
      return () => spy.mockRestore()
    })
    restore.push(setWorkspaceDocumentsRegistrationForTest(async ({ documentIds }) => {
      for (const documentId of documentIds) await register(documentId)
      return { claimed: documentIds, alreadyOurs: [], foreign: [], missingVersion: false }
    }))
  })
  afterEach(() => {
    for (const undo of restore) undo()
    delete process.env.AM_ORDINARY_FOLD_ARRIVAL_POLL_MS
    delete process.env.AM_ORDINARY_RETIRED_HEAD_PARK_MS
  })

  /** The base shard writes `y`; `x` must stay what the shard above serves. */
  async function baseWriteLeavesX(ws: Workspace, field: Field, above: string) {
    expect(await served(field, 'x')).toMatchObject({ tag: above })
    ws.baseOf(field).change((d) => { d[field].y!.tag = 'base2' })
    expect(await until(() => served(field, 'y'), (row) => row?.tag === 'base2')).toMatchObject({ tag: 'base2' })
    expect(await served(field, 'x')).toMatchObject({ tag: above })
  }

  for (const field of ['objects', 'connections'] as const) {
    it(`${field}: held by a PARKED retired head, evicted`, async () => {
      const ws = await workspace()
      const residency = new AutomergeResidencyLeases(ws.repo)
      const stop = await start(ws, residency, false)
      try {
        const retired = await fillAndRotate(ws, field, 'h0', entity(field, 'x', 'head'))
        expect(await until(() => urlsOf('read_model.ordinary_retired_head_parked'), (ids) => ids.includes(retired), 20_000)).toContain(retired)
        expect(await until(async () => {
          await residency.drain()
          return Object.prototype.hasOwnProperty.call(cachedHandles(ws.repo), retired)
        }, (resident) => !resident, 15_000)).toBe(false)
        await baseWriteLeavesX(ws, field, 'head')
      } finally { stop() }
    }, 90_000)

    it(`${field}: held by a PARKED sealed fold product, evicted`, async () => {
      const ws = await workspace()
      const residency = new AutomergeResidencyLeases(ws.repo)
      const stop = await start(ws, residency, true)
      try {
        await fillAndRotate(ws, field, 'h0', entity(field, 'x', 'product'))
        await fillAndRotate(ws, field, 'h1')
        for (let n = 2; n < 6 && !urlsOf('read_model.ordinary_sealed_product_parked').length; n += 1) {
          await fillAndRotate(ws, field, `h${n}`)
          await until(() => urlsOf('read_model.ordinary_sealed_product_parked').length, (count) => count > 0, 8_000)
        }
        const product = urlsOf('read_model.ordinary_sealed_product_parked')[0]!
        expect(product).toBeDefined()
        expect(await until(async () => {
          await residency.drain()
          return Object.prototype.hasOwnProperty.call(cachedHandles(ws.repo), product)
        }, (resident) => !resident, 15_000)).toBe(false)
        await baseWriteLeavesX(ws, field, 'product')
      } finally { stop() }
    }, 150_000)

    it(`${field}: held by a RETIRED head only, resident (not the write head)`, async () => {
      process.env.AM_ORDINARY_RETIRED_HEAD_PARK_MS = '600000'
      const ws = await workspace()
      const stop = await start(ws, new AutomergeResidencyLeases(ws.repo), false)
      try {
        await fillAndRotate(ws, field, 'h0', entity(field, 'x', 'head'))
        await baseWriteLeavesX(ws, field, 'head')
      } finally { stop() }
    }, 90_000)

    it(`${field}: a base shard listed AFTER a retired overlay does not go over it (ModelMeta's overlay list is read)`, async () => {
      process.env.AM_ORDINARY_RETIRED_HEAD_PARK_MS = '600000'
      const ws = await workspace()
      const late = ws.repo.create({ [field]: { x: entity(field, 'x', 'late'), z: entity(field, 'z', 'late') } }) as unknown as DocHandle<Shard>
      await late.whenReady()
      await ws.repo.flush()
      await register(String(late.documentId))
      ws.meta.change((m) => { m[field === 'objects' ? 'objectShardUrls' : 'connectionShardUrls'].push(late.url) })
      const stop = await start(ws, new AutomergeResidencyLeases(ws.repo), false)
      try {
        await fillAndRotate(ws, field, 'h0', entity(field, 'x', 'head'))
        expect(await until(() => served(field, 'x'), (row) => row?.tag === 'head')).toMatchObject({ tag: 'head' })
        late.change((d) => { d[field].z!.tag = 'late2' })
        expect(await until(() => served(field, 'z'), (row) => row?.tag === 'late2')).toMatchObject({ tag: 'late2' })
        expect(await served(field, 'x')).toMatchObject({ tag: 'head' })
      } finally { stop() }
    }, 90_000)

    it(`${field}: decided when the rows are written, not when the shard was sampled`, async () => {
      const ws = await workspace()
      const stop = await start(ws, new AutomergeResidencyLeases(ws.repo), false)
      const baseId = ws.baseOf(field).documentId
      const flush = ws.repo.flush.bind(ws.repo)
      let release = () => {}
      const gate = new Promise<void>((resolve) => { release = resolve })
      let held = false
      const spy = vi.spyOn(ws.repo, 'flush').mockImplementation(async (ids) => {
        if (ids?.length === 1 && ids[0] === baseId && !held) { held = true; await gate }
        return flush(ids)
      })
      try {
        // The base pass has sampled its shard and waits for its flush; the
        // head takes `x` and is projected first.
        ws.baseOf(field).change((d) => { d[field].y!.tag = 'base2' })
        expect(await until(() => held, Boolean)).toBe(true)
        const head = await ws.repo.find<Shard>(ws.headUrl(field) as AutomergeUrl)
        head.change((d) => { d[field].x = entity(field, 'x', 'head') })
        expect(await until(() => served(field, 'x'), (row) => row?.tag === 'head')).toMatchObject({ tag: 'head' })
        release()
        expect(await until(() => served(field, 'y'), (row) => row?.tag === 'base2')).toMatchObject({ tag: 'base2' })
        expect(await served(field, 'x')).toMatchObject({ tag: 'head' })
      } finally { release(); spy.mockRestore(); stop() }
    }, 60_000)
  }

  it('an entity that leaves the base shard while only a RETIRED head holds it loses its row (the write head alone keeps one)', async () => {
    process.env.AM_ORDINARY_RETIRED_HEAD_PARK_MS = '600000'
    const ws = await workspace()
    const stop = await start(ws, new AutomergeResidencyLeases(ws.repo), false)
    try {
      await fillAndRotate(ws, 'objects', 'h0', entity('objects', 'x', 'head'))
      expect(await served('objects', 'x')).toMatchObject({ tag: 'head' })
      ws.baseOf('objects').change((d) => { delete d.objects.x })
      expect(await until(() => served('objects', 'x'), (row) => row === undefined)).toBeUndefined()
    } finally { stop() }
  }, 90_000)
})
