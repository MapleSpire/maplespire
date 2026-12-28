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

import * as A from '@automerge/automerge'
import { Repo, type DocHandle } from '@automerge/automerge-repo'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { listDuplicateOverrides } from '../readModel/modelEpochOverrides.js'
import { fencedTransactionOn } from '../readModel/modelEpochStep.js'
import { ensureReadModelSchema } from '../readModel/schema.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { createDuplicateShardSweep, createDuplicateShardSweepTick, type DuplicateShardSweepDeps } from './duplicateShardSweep.js'
import { createProcessExclusion } from './processExclusion.js'

type Shard = { objects: Record<string, Record<string, unknown>> }
const KEY = { landscapeId: 'l', versionId: 'v' }
const X = { id: 'x', name: 'Before', type: 'system' }

describe.skipIf(!process.env.TEST_DATABASE_URL)('the sweep of the elements held twice', () => {
  let db: IsolatedSchemaDb
  beforeAll(async () => {
    db = await createIsolatedSchemaDb(process.env.TEST_DATABASE_URL!, 'duplicate_shard_sweep')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE IF NOT EXISTS versions (landscape_id text, id text, root_url text);
      CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq;
      CREATE TABLE IF NOT EXISTS automerge_storage (
        key text PRIMARY KEY, data bytea NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        arrival_seq bigint DEFAULT nextval('automerge_arrival_seq'))`)
  })
  afterAll(async () => { await db?.teardown() })
  beforeEach(async () => { await db.pool.query('TRUNCATE versions, automerge_storage, read_model_model_epoch_overrides, read_model_projection_state') })

  const open = () => new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 0 })

  /** The write head took its copy at second 1000, the user typed in the other after. */
  async function world({ usual = false } = {}) {
    const repo = open()
    const at = (handle: DocHandle<Shard>, time: number, change: (objects: Shard['objects']) => void) =>
      handle.update((doc) => A.change(doc, { time }, (d) => { change(d.objects) }))
    const [head, late] = [repo.create<Shard>({ objects: {} }), repo.create<Shard>({ objects: {} })]
    for (const shard of [head, late]) at(shard, 1, (objects) => { objects.other = { id: 'other', name: 'Other' } })
    at(late, 10, (objects) => { objects.x = { ...X } })
    at(head, 1000, (objects) => { objects.x = { ...X, name: 'AI' } })
    at(late, 1500, (objects) => { Object.assign(objects.x!, { name: 'user', description: 'user' }) })
    const meta = repo.create({
      objectShardUrls: usual ? [late.url, head.url] : [head.url, late.url], editsObjectShardUrls: [head.url], editsObjectShardUrl: head.url, connectionShardUrls: [],
    })
    // Listed before every segment: never opened.
    const early = repo.create<Shard>({ objects: { x: { ...X } } })
    meta.change((d) => { (d.objectShardUrls as string[]).unshift(early.url) })
    const root = repo.create({ modelMetaUrl: meta.url })
    await repo.flush()
    await db.pool.query('INSERT INTO versions VALUES ($1, $2, $3)', [KEY.landscapeId, KEY.versionId, root.url])
    await db.pool.query(`INSERT INTO read_model_projection_state (landscape_id, version_id, write_fence, projector_attached, projector_instance_id)
      VALUES ($1, $2, 'mine', true, 'mine')`, [KEY.landscapeId, KEY.versionId])
    // A server that holds the root and the ModelMeta, and not the shards.
    const server = open()
    for (const url of [root.url, meta.url]) await server.find(url)
    const released: string[] = []
    const deps: DuplicateShardSweepDeps = {
      repo: server, db: db.pool, connect: () => db.pool.connect(), residentProjectorInstanceId: () => 'mine', staticFence: () => null,
      owns: () => true, isShuttingDown: () => false,
      release: async (id) => { released.push(id); await server.flush(); await server.removeFromCache(id as never); return true },
    }
    const shown = async () => (await open().find<Shard>(head.url)).doc()!.objects.x
    return { head, late, meta, deps, released, shown, repo }
  }
  const offered = async () => (await listDuplicateOverrides(db.pool, KEY)).map((row) => row.lateValue)

  it('joins and offers, gives back the shards it opened, then stays idle until something new is stored', async () => {
    const t = await world()
    const sweep = createDuplicateShardSweep(t.deps)
    expect(await sweep(KEY)).toMatchObject({ outcome: 'swept', report: { merged: 1, offered: 1, moved: 0 } })
    expect(await t.shown()).toEqual({ ...X, name: 'AI', description: 'user' })
    expect(await offered()).toEqual(['user'])
    expect(t.released.sort()).toEqual([t.head.documentId, t.late.documentId].sort())
    // Its own write is new; then nothing is.
    expect(await sweep(KEY)).toMatchObject({ outcome: 'swept', report: { merged: 0, offered: 0 } })
    t.released.length = 0
    expect(await sweep(KEY)).toEqual({ outcome: 'unchanged' })
    expect(t.released).toEqual([])
    // An old tab writes in the older copy.
    t.late.change((doc) => { doc.objects.x!.status = 'old tab' })
    await t.repo.flush()
    expect(await sweep(KEY)).toMatchObject({ outcome: 'swept', report: { merged: 1, offered: 0 } })
    expect(await t.shown()).toMatchObject({ status: 'old tab' })
  })

  it('opens no shard in the usual order', async () => {
    const t = await world({ usual: true })
    expect(await createDuplicateShardSweep(t.deps)(KEY)).toEqual({ outcome: 'usual_order' })
    expect(t.released).toEqual([])
  })

  it('looks at the connections too: their list alone can be out of order', async () => {
    const t = await world({ usual: true })
    const shard = (time: number, label: string) => {
      const handle = t.repo.create<{ connections: Record<string, Record<string, unknown>> }>({ connections: {} })
      handle.update((doc) => A.change(doc, { time }, (d) => { d.connections.c = { id: 'c', fromId: 'x', toId: 'y', label } }))
      return handle
    }
    const now = Math.floor(Date.now() / 1000)
    const [head, late] = [shard(now, 'AI'), shard(now, 'Before')]
    late.update((doc) => A.change(doc, { time: now + 100 }, (d) => { d.connections.c!.label = 'user' }))
    t.meta.change((d) => { Object.assign(d, { connectionShardUrls: [head.url, late.url], editsConnectionShardUrls: [head.url], editsConnectionShardUrl: head.url }) })
    await t.repo.flush()
    expect(await createDuplicateShardSweep({ ...t.deps, repo: open() })(KEY)).toMatchObject({ outcome: 'swept', report: { offered: 1 } })
    expect(await offered()).toEqual(['user'])
  })

  it('writes nothing on a server that another one replaced, on either plane, and tries again', async () => {
    const t = await world()
    let error: Error | undefined
    const connect = async () => {
      const client = await db.pool.connect()
      return { query: client.query.bind(client), release: (broken?: Error) => { error = broken; client.release(broken) } } as never
    }
    const lost = () => (client: never) => fencedTransactionOn(client, async () => { throw new Error('plane lost') })
    let statik = false
    const sweep = createDuplicateShardSweep({ ...t.deps, connect, residentProjectorInstanceId: () => (statik ? 'mine' : 'old'), staticFence: () => (statik ? lost() as never : null) })
    for (statik of [false, true]) {
      error = undefined
      await expect(sweep(KEY)).rejects.toThrow(statik ? 'plane lost' : /fence/)
      expect(error, 'its connection is destroyed').toBeInstanceOf(Error)
    }
    expect(await t.shown()).toEqual({ ...X, name: 'AI' })
    expect(await offered()).toEqual([])
  })

  it('does nothing without the workspace, while it stops, and during a compaction', async () => {
    const t = await world()
    expect(await createDuplicateShardSweep({ ...t.deps, owns: () => false })(KEY)).toEqual({ outcome: 'not_owned' })
    expect(await createDuplicateShardSweep({ ...t.deps, isShuttingDown: () => true })(KEY)).toEqual({ outcome: 'not_owned' })
    expect(await createDuplicateShardSweep({ ...t.deps, residentProjectorInstanceId: () => null })(KEY)).toEqual({ outcome: 'not_resident' })
    const exclusion = createProcessExclusion()
    const sweep = createDuplicateShardSweep({ ...t.deps, exclusion, exclusionWaitMs: 5 })
    await exclusion.run(async () => { expect(await sweep(KEY)).toEqual({ outcome: 'busy' }) })
    expect(await offered()).toEqual([])
    expect(await sweep(KEY)).toMatchObject({ outcome: 'swept' })
  })

  it('waits for the epoch sweep, which starts with it, and does not take its slot to see that nothing is owed', async () => {
    const t = await world()
    const exclusion = createProcessExclusion()
    const sweep = createDuplicateShardSweep({ ...t.deps, exclusion })
    let end = () => {}
    const other = exclusion.run(() => new Promise<void>((resolve) => { end = resolve }))
    const swept = sweep(KEY)
    await expect.poll(() => exclusion.waiting()).toBe(1)
    end()
    expect(await swept).toMatchObject({ outcome: 'swept', report: { offered: 1 } })
    await other
    await sweep(KEY)
    await exclusion.run(async () => { expect(await sweep(KEY)).toEqual({ outcome: 'unchanged' }) })
  })

  it('on the timer: each workspace held here, whatever fails in another, one turn at a time', async () => {
    const t = await world()
    await db.pool.query(`INSERT INTO versions VALUES ('a', 'broken', 'automerge:nothing'), ('a', 'elsewhere', 'automerge:nothing'), ('a', 'asleep', 'automerge:nothing'), ('a', 'empty', NULL)`)
    const log: Record<string, unknown>[] = []
    let turns = 0
    const tick = createDuplicateShardSweepTick({
      ...t.deps, log: (event) => { log.push(event) },
      db: { query: ((text: string, values?: unknown[]) => { turns += Number(text.includes('ORDER BY landscape_id')); return db.pool.query(text, values) }) as never },
      owns: ({ versionId }) => versionId !== 'elsewhere',
      residentProjectorInstanceId: ({ versionId }) => (versionId === 'asleep' ? null : 'mine'),
    })
    await Promise.all([tick(), tick()])
    expect(turns).toBe(1)
    expect(log.map(({ event, versionId }) => [event, versionId])).toEqual([['duplicate_shards.failed', 'broken'], ['duplicate_shards.repaired', 'v']])
    expect(await offered()).toEqual(['user'])
    await tick()
    expect(turns).toBe(2)
    await createDuplicateShardSweepTick({ ...t.deps, isShuttingDown: () => true, db: { query: () => { throw new Error('read') } } as never })()
  })
})
