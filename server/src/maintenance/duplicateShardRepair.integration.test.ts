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
import { OVERLAY_COMPACTION_FOLD_MESSAGE } from '../readModel/compaction.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { listDuplicateOverrides, listOverridesForActors, pruneOverridesOfRetiredSources, resolveOverrides } from '../readModel/modelEpochOverrides.js'
import { declinedOverrideWrites } from '../readModel/overlayClearRematerialize.js'
import { ensureReadModelSchema } from '../readModel/schema.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { type RepairDeps, repairDuplicateShardCopies } from './duplicateShardRepair.js'

type Entity = Record<string, unknown>
type Shard = { objects: Record<string, Entity> }
const KEY = { landscapeId: 'l', versionId: 'v' }
const BATCH = '0b4e1f3a-6c1d-4d43-9a2e-5b8f7c6d5e4f'
const X = { id: 'x', name: 'Before', type: 'system' }
const DAY = 86_400

/** The elements two shards hold with different values, on a real Repo and
 * PostgreSQL. The write head takes its copy at second 1000. */
describe.skipIf(!process.env.TEST_DATABASE_URL)('the repair of the elements held twice', () => {
  let db: IsolatedSchemaDb
  beforeAll(async () => {
    db = await createIsolatedSchemaDb(process.env.TEST_DATABASE_URL!, 'duplicate_shard_repair')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq;
      CREATE TABLE IF NOT EXISTS automerge_storage (
        key text PRIMARY KEY, data bytea NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        arrival_seq bigint DEFAULT nextval('automerge_arrival_seq'))`)
  })
  afterAll(async () => { await db?.teardown() })
  beforeEach(async () => { await db.pool.query('TRUNCATE read_model_model_epoch_overrides, read_model_model_epoch_docs, automerge_storage') })

  const at = (handle: DocHandle<Shard>, time: number, change: (objects: Record<string, Entity>) => void) =>
    handle.update((doc) => A.change(doc, { time }, (d) => { change(d.objects) }))

  /** Created at second 0: a change dated before one it builds on is from a late clock. */
  const empty = (repo: Repo) => {
    const handle = repo.create<Shard>()
    handle.update(() => A.change(A.init<Shard>(), { time: 0 }, (d) => { d.objects = {} }))
    return handle
  }

  async function world({ order = 'late last', deleted = [] as string[] } = {}) {
    const repo = new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 0 })
    const [head, late] = [empty(repo), empty(repo)]
    const meta = repo.create<Record<string, unknown>>({
      objectShardUrls: order === 'late last' ? [head.url, late.url] : [late.url, head.url],
      editsObjectShardUrls: [head.url], editsObjectShardUrl: head.url, connectionShardUrls: [], deletedObjectIds: deleted,
    })
    const root = repo.create<Record<string, unknown>>({ modelMetaUrl: meta.url })
    // The first change of a document is the one a copy of the version makes: not here.
    for (const shard of [head, late]) at(shard, 1, (objects) => { objects.other = { id: 'other', name: 'Other' } })
    at(late, 10, (objects) => { objects.x = { ...X } })
    const deps: RepairDeps = {
      repo, db: db.pool, rootUrl: root.url, workspace: KEY, mayWrite: () => true,
      fenced: async (fn) => fn(db.pool),
    }
    return {
      repo, head, late, meta, deps,
      copy: (time: number, fields: Entity) => at(head, time, (objects) => { objects.x = { ...X, ...fields } }),
      user: (time: number, fields: Entity) => at(late, time, (objects) => { Object.assign(objects.x!, fields) }),
      ai: (time: number, fields: Entity) => at(head, time, (objects) => { Object.assign(objects.x!, fields) }),
      run: (over: Partial<RepairDeps> = {}) => repairDuplicateShardCopies({ ...deps, ...over }),
      shown: () => head.doc()!.objects.x!,
    }
  }
  const offered = async () => (await listDuplicateOverrides(db.pool, KEY)).map((row) => [row.path.join('.'), row.lateValue, row.currentValueAtForward]).sort()

  describe('the seven cases of the study', () => {
    it('a, d: only the write head changed it, an earlier edit of the user in its copy or not', async () => {
      const t = await world()
      t.user(500, { description: 'user before' })
      t.copy(1000, { name: 'AI', description: 'user before' })
      expect(await t.run()).toMatchObject({ merged: 0, offered: 0 })
      expect(t.shown()).toEqual({ ...X, name: 'AI', description: 'user before' })
      expect(await offered()).toEqual([])
    })
    it('b: the user changed another field after the copy: both are kept', async () => {
      const t = await world()
      t.copy(1000, { name: 'AI' })
      t.user(1500, { description: 'user after' })
      expect(await t.run()).toMatchObject({ merged: 1, offered: 0 })
      expect(t.shown()).toEqual({ ...X, name: 'AI', description: 'user after' })
      expect(await offered()).toEqual([])
    })
    it('c, g: the same field on both sides: the head stays, the other is offered', async () => {
      const t = await world()
      t.copy(1000, { name: 'AI' })
      t.user(1500 - DAY, { name: 'user after' })
      expect(await t.run()).toMatchObject({ merged: 0, offered: 1 })
      expect(t.shown().name).toBe('AI')
      expect(await offered()).toEqual([['objects.x.name', 'user after', 'AI']])
    })
    it('e: edits on both sides, one after the other', async () => {
      const t = await world()
      t.copy(1000, { name: 'AI' })
      t.user(1500, { description: 'user between' })
      t.ai(2000, { status: 'down' })
      await t.run()
      expect(t.shown()).toEqual({ ...X, name: 'AI', status: 'down', description: 'user between' })
      expect(await offered()).toEqual([])
    })
    it('f: the date of a late clock contradicts the history: offered, not joined', async () => {
      const t = await world()
      t.copy(1000, { name: 'AI' })
      t.user(1500 - DAY, { description: 'user after, clock late' })
      expect(await t.run()).toMatchObject({ merged: 0, offered: 1 })
      expect(t.shown().description).toBeUndefined()
      expect(await offered()).toEqual([['objects.x.description', 'user after, clock late', null]])
    })
  })

  it('an earlier value put back later by the AI stays, and nothing is offered', async () => {
    const t = await world()
    t.user(500, { name: 'user' })
    t.copy(1000, { name: 'Before' })
    await t.run()
    expect(t.shown().name).toBe('Before')
    expect(await offered()).toEqual([])
  })

  it('a same second proves nothing: offered', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1000, { description: 'user' })
    await t.run()
    expect(await offered()).toEqual([['objects.x.description', 'user', null]])
  })

  it('an old tab that writes in the older shard after the repair: seen by the next pass, its new value replaces the offer', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    await t.run()
    t.user(3000, { description: 'old tab', name: 'old tab 1' })
    await t.run()
    expect(t.shown()).toEqual({ ...X, name: 'AI', description: 'old tab' })
    expect(await offered()).toEqual([['objects.x.name', 'old tab 1', 'AI']])
    t.user(3500, { name: 'old tab 2' })
    await t.run()
    expect(await offered()).toEqual([['objects.x.name', 'old tab 2', 'AI']])
  })

  it('a value the head had and changed since does not come back', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1500, { description: 'user' })
    await t.run()
    t.ai(Math.floor(Date.now() / 1000) + 5, { description: 'newer' })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 0 })
    expect(t.shown().description).toBe('newer')
    expect(await offered()).toEqual([])
  })

  it('offers what differs when a copy of the version or an epoch lost the history', async () => {
    for (const whole of ['head', 'late', 'both']) {
      await db.pool.query('TRUNCATE read_model_model_epoch_overrides')
      const t = await world()
      const [h, l] = [{ x: { ...X, name: 'AI' } }, { x: { ...X, description: 'user' } }]
      // The head's copy is dated later, as if it had seen the other.
      const copied = (objects: Shard['objects'], time: number) => {
        const handle = t.repo.create<Shard>()
        handle.update(() => A.change(A.init<Shard>(), { time }, (d) => { d.objects = objects }))
        return handle
      }
      const head = whole === 'late' ? t.head : copied(h, 3000)
      const late = whole === 'head' ? t.late : copied(l, 2000)
      if (whole === 'late') t.copy(1000, { name: 'AI' })
      if (whole === 'head') t.user(1500, { description: 'user' })
      t.meta.change((d) => { d.objectShardUrls = [head.url, late.url]; d.editsObjectShardUrls = [head.url]; d.editsObjectShardUrl = head.url })
      // The other shard still says that its name is the one the element was created with.
      const name = whole === 'head' ? [] : [['objects.x.name', 'Before', 'AI']]
      expect(await t.run()).toMatchObject({ merged: 0, offered: 1 + name.length })
      expect(head.doc()!.objects.x).toEqual({ ...X, name: 'AI' })
      expect(await offered()).toEqual([['objects.x.description', 'user', null], ...name])
    }
  })

  it('a value that the AI or the Git sync replaced later is not offered, day after day', async () => {
    const t = await world()
    t.user(500, { name: 'user' })
    t.copy(1000, { name: 'AI' })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 0 })
    const next = empty(t.repo)
    at(next, 3000, (objects) => { objects.x = { ...X, name: 'AI 2' } })
    t.meta.change((d) => {
      ;(d.objectShardUrls as string[]).push(next.url)
      ;(d.editsObjectShardUrls as string[]).push(next.url)
      d.editsObjectShardUrl = next.url
    })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 0 })
  })

  for (const order of ['usual', 'late last']) {
    it(`nor is a value the server put back to an earlier one, but what was typed beside it is (${order})`, async () => {
      const t = await world({ order })
      const run = () => t.run({ everyBase: true })
      t.user(20, { status: 'live' })
      t.user(500, { status: 'down' })
      t.copy(1000, { status: 'live' })
      expect(await run()).toMatchObject({ merged: 0, offered: 0 })
      t.user(900, { description: 'offline' })
      expect(await run()).toMatchObject({ merged: 0, offered: 1 })
      expect(await offered()).toEqual([['objects.x.description', 'offline', null]])
    })
  }

  it('nor what a copy of the version wrote in both shards, at different seconds', async () => {
    const t = await world()
    const whole = (time: number) => {
      const handle = t.repo.create<Shard>()
      handle.update(() => A.change(A.init<Shard>(), { time }, (d) => { d.objects = { x: { ...X } } }))
      return handle
    }
    const [head, late] = [whole(1000), whole(1002)]
    at(head, 2000, (objects) => { objects.x!.name = 'AI' })
    t.meta.change((d) => { d.objectShardUrls = [head.url, late.url]; d.editsObjectShardUrls = [head.url]; d.editsObjectShardUrl = head.url })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 0 })
    // Typed there later, then replaced: the history is there.
    at(late, 2500, (objects) => { objects.x!.status = 'live' })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 1 })
  })

  it('nor written over a value the head has put back since', async () => {
    const t = await world()
    t.user(500, { name: 'user' })
    t.copy(1000, { name: 'Before' })
    t.ai(3000, { name: 'user' })
    t.user(2000, { name: 'offline' })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 1 })
    expect(t.shown().name).toBe('user')
  })

  it('unless both came in the same second', async () => {
    const t = await world()
    t.user(1000, { name: 'user' })
    t.copy(1000, { name: 'AI' })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 1 })
  })

  it('unless the clock that dated it is late: it wrote on top of a later change', async () => {
    const t = await world()
    t.user(5000, { status: 'live' })
    t.copy(5200, { status: 'live', name: 'AI' })
    t.user(4990, { name: 'a few seconds' })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 0 })
    t.user(4900, { name: 'late clock' })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 1 })
    expect(await offered()).toEqual([['objects.x.name', 'late clock', 'AI']])
    t.user(4905, { name: 'its next edit' })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 1 })
  })

  it('not when only another element was dated ahead', async () => {
    const t = await world()
    at(t.late, 90_000, (objects) => { objects.ahead = { id: 'ahead', name: 'fast clock' } })
    t.user(900, { name: 'user' })
    t.copy(1000, { name: 'AI' })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 0 })
  })

  it('nor for an offline change that did not see the later one of the same element', async () => {
    const t = await world()
    t.user(900, { name: 'user' })
    t.copy(1000, { name: 'AI' })
    const offline = A.change(A.clone(t.late.doc()!), { time: 910 }, (d) => { d.objects.x!.name = 'offline' })
    t.user(990, { status: 'live' })
    t.late.update((doc) => A.merge(doc, offline))
    await t.run()
    expect((await offered()).map(([field]) => field)).toEqual(['objects.x.status'])
  })

  it('a value typed again after another one waits again; not once it was declined', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    for (const [index, name] of ['one', 'two', 'one'].entries()) {
      t.user(1500 + index, { name })
      t.ai(1600 + index, { name: `AI ${index}` })
      expect(await t.run()).toMatchObject({ offered: 1 })
      expect(await offered()).toEqual([['objects.x.name', name, `AI ${index}`]])
    }
    const [row] = await listDuplicateOverrides(db.pool, KEY)
    await resolveOverrides(db.pool, KEY, { batchId: BATCH, reapplied: [], dismissed: [row!.id] }, null)
    t.user(1510, { name: 'three' })
    expect(await t.run()).toMatchObject({ offered: 1 })
    t.user(1511, { name: 'one' })
    expect(await t.run()).toMatchObject({ offered: 0 })
  })

  it('a newer value found in one shard leaves alone the one that waits from another', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1500, { name: 'user' })
    await t.run()
    const other = empty(t.repo)
    at(other, 10, (objects) => { objects.x = { ...X } })
    at(other, 1600, (objects) => { objects.x!.name = 'colleague' })
    t.meta.change((d) => { (d.objectShardUrls as string[]).push(other.url) })
    await t.run()
    expect((await offered()).map(([, value]) => value)).toEqual(['colleague', 'user'])
  })

  it('changes nothing when run again, a decision and a new head included', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1500, { name: 'user', description: 'user' })
    await t.run()
    const heads = [t.head, t.late, t.meta].map((handle) => A.getHeads(handle.doc() as never))
    expect(await t.run()).toMatchObject({ merged: 0, offered: 0 })
    expect([t.head, t.late, t.meta].map((handle) => A.getHeads(handle.doc() as never))).toEqual(heads)
    const [row] = await listDuplicateOverrides(db.pool, KEY)
    await resolveOverrides(db.pool, KEY, { batchId: BATCH, reapplied: [], dismissed: [row!.id] }, null)
    const next = empty(t.repo)
    t.meta.change((d) => {
      ;(d.objectShardUrls as string[]).splice(1, 0, next.url)
      ;(d.editsObjectShardUrls as string[]).push(next.url)
      d.editsObjectShardUrl = next.url
    })
    await t.run()
    expect(await offered()).toEqual([])
  })

  it('is finished by the next pass after a stop between the offers and the writes', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1500, { name: 'user', description: 'user' })
    let writable = true
    const fenced: RepairDeps['fenced'] = async (fn) => { const value = await fn(db.pool); writable = false; return value }
    await expect(t.run({ fenced, mayWrite: () => writable })).rejects.toThrow('no longer')
    expect(t.shown().description).toBeUndefined()
    expect(await offered()).toHaveLength(1)
    expect(await t.run()).toMatchObject({ merged: 1, offered: 0 })
    expect(t.shown()).toEqual({ ...X, name: 'AI', description: 'user' })
    expect(await offered()).toHaveLength(1)
  })

  it('writes nothing when the fence refuses, and offers once when two servers run it', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1500, { name: 'user', description: 'user' })
    await expect(t.run({ fenced: async () => { throw new Error('fence') } })).rejects.toThrow('fence')
    expect(t.shown().description).toBeUndefined()
    await t.repo.flush()
    const other = new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 0 })
    await Promise.all([t.run(), t.run({ repo: other })])
    expect(await offered()).toHaveLength(1)
    const stored = await other.find<Shard>(t.head.url)
    expect(A.merge(A.clone(stored.doc()!), t.head.doc()!).objects.x).toEqual({ ...X, name: 'AI', description: 'user' })
  })

  it('leaves for the next pass an element that moved during the analysis', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1500, { name: 'user', description: 'user' })
    const fenced: RepairDeps['fenced'] = async (fn) => { t.ai(1600, { description: 'colleague' }); return fn(db.pool) }
    expect(await t.run({ fenced })).toMatchObject({ merged: 0, moved: 1 })
    expect(t.shown().description).toBe('colleague')
    await t.run()
    expect(t.shown().description).toBe('colleague')
    expect(await offered()).toEqual([['objects.x.description', 'user', 'colleague'], ['objects.x.name', 'user', 'AI']])
  })

  it('looks at neither a deleted element nor a list in its usual order', async () => {
    const deleted = await world({ deleted: ['x'] })
    deleted.copy(1000, { name: 'AI' })
    deleted.user(1500, { name: 'user', description: 'user' })
    expect(await deleted.run()).toMatchObject({ merged: 0, offered: 0 })
    const usual = await world({ order: 'late first' })
    usual.copy(1000, { name: 'AI' })
    usual.user(1500, { name: 'user', description: 'user' })
    expect(await usual.run()).toMatchObject({ merged: 0, offered: 0 })
    expect(await offered()).toEqual([])
  })

  it('does the same for a connection, and in a summary workspace', async () => {
    const t = await world()
    const k = { id: 'k', fromId: 'x', toId: 'y', label: 'Before' }
    const shard = () => t.repo.create<{ connections: Record<string, Entity> }>({ connections: {} })
    const [head, late] = [shard(), shard()]
    const write = (handle: typeof head, time: number, change: (connections: Record<string, Entity>) => void) =>
      handle.update((doc) => A.change(doc, { time }, (d) => { change(d.connections) }))
    for (const handle of [head, late]) write(handle, 1, (c) => { c.other = { id: 'other' } })
    write(late, 10, (c) => { c.k = { ...k } })
    write(head, 1000, (c) => { c.k = { ...k, label: 'AI' } })
    write(late, 1500, (c) => { Object.assign(c.k!, { label: 'user', description: 'user' }) })
    const meta = t.repo.create<Record<string, unknown>>({
      objectShardUrls: [], connectionShardUrls: [head.url, late.url], editsConnectionShardUrls: [head.url], editsConnectionShardUrl: head.url,
    })
    const root = t.repo.create<Record<string, unknown>>({ modelMetaUrl: meta.url, registrySummaryOnly: true })
    expect(await t.run({ rootUrl: root.url })).toMatchObject({ merged: 1, offered: 1 })
    expect(head.doc()!.connections.k).toEqual({ ...k, label: 'AI', description: 'user' })
    expect(await offered()).toEqual([['connections.k.label', 'user', 'AI']])
    expect((await listDuplicateOverrides(db.pool, KEY))[0]!.entityKind).toBe('connection')
  })

  it('a waiting value outlives the retirement of its shard, and a decided one does not come back in the next epoch', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1500, { name: 'user' })
    await t.run()
    const retire = () => db.pool.query(
      `INSERT INTO read_model_model_epoch_docs (document_id, landscape_id, version_id, created_epoch, role, superseded_epoch, state)
       VALUES ($1, $2, $3, 0, 'base', 1, 'retired') ON CONFLICT DO NOTHING`, [t.late.documentId, KEY.landscapeId, KEY.versionId])
    await retire()
    expect(await pruneOverridesOfRetiredSources(db.pool, KEY)).toBe(0)
    expect(await offered()).toHaveLength(1)
    const [row] = await listDuplicateOverrides(db.pool, KEY)
    await resolveOverrides(db.pool, KEY, { batchId: BATCH, reapplied: [], dismissed: [row!.id] }, null)
    // An epoch that carries the base shards has a new ModelMeta.
    const meta = t.repo.create<Record<string, unknown>>(A.toJS(t.meta.doc()!) as Record<string, unknown>)
    const root = t.repo.create<Record<string, unknown>>({ modelMetaUrl: meta.url })
    expect(await t.run({ rootUrl: root.url })).toMatchObject({ offered: 0 })
    expect(await offered()).toEqual([])
    expect(await pruneOverridesOfRetiredSources(db.pool, KEY)).toBe(1)
  })

  it('finds the older copy once a newer segment, listed after it, has taken the element', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1500, { name: 'user' })
    const next = empty(t.repo)
    at(next, 1, (objects) => { objects.other = { id: 'other', name: 'Other' } })
    at(next, 2000, (objects) => { objects.x = { ...X, name: 'AI', status: 'down' } })
    t.meta.change((d) => {
      ;(d.objectShardUrls as string[]).push(next.url)
      ;(d.editsObjectShardUrls as string[]).push(next.url)
      d.editsObjectShardUrl = next.url
    })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 1 })
    expect(await offered()).toEqual([['objects.x.name', 'user', 'AI']])
  })

  it('offers what was typed between the first copy and the one of a newer segment', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI', description: 'same' })
    t.user(1500, { name: 'user' })
    t.user(1600, { description: 'same' })
    const next = empty(t.repo)
    at(next, 1, (objects) => { objects.other = { id: 'other', name: 'Other' } })
    at(next, 2000, (objects) => { objects.x = { ...t.shown() } })
    t.meta.change((d) => {
      ;(d.objectShardUrls as string[]).push(next.url)
      ;(d.editsObjectShardUrls as string[]).push(next.url)
      d.editsObjectShardUrl = next.url
    })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 1 })
    expect(await offered()).toEqual([['objects.x.name', 'user', 'AI']])
  })

  it('offers a value put back in the older copy after the head took it and changed it', async () => {
    const t = await world()
    t.copy(1000, {})
    t.ai(1200, { name: 'AI' })
    t.user(1400, { name: 'user' })
    t.user(1500, { name: X.name })
    expect(await t.run()).toMatchObject({ merged: 0, offered: 1 })
    expect(await offered()).toEqual([['objects.x.name', X.name, 'AI']])
  })

  it('finishes when a segment that the shard list lacks holds the element', async () => {
    const t = await world()
    t.user(1500, { name: 'user' })
    const segment = empty(t.repo)
    at(segment, 1, (objects) => { objects.other = { id: 'other', name: 'Other' } })
    at(segment, 1000, (objects) => { objects.x = { ...X, name: 'AI' } })
    t.user(1600, { description: 'user' })
    t.meta.change((d) => { (d.editsObjectShardUrls as string[]).unshift(segment.url) })
    expect(await t.run()).toMatchObject({ merged: 1, offered: 1, moved: 0 })
    expect(t.shown()).toEqual({ ...X, name: 'AI', description: 'user' })
  })

  it('neither holds back nor declines the edit of a cleared entry, which reads the same table', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1500, { name: 'user' })
    await t.run()
    expect((await declinedOverrideWrites(db.pool, KEY, 'object', ['x'])).size).toBe(0)
    const [row] = await listDuplicateOverrides(db.pool, KEY)
    await resolveOverrides(db.pool, KEY, { batchId: BATCH, reapplied: [], dismissed: [row!.id] }, null)
    expect((await declinedOverrideWrites(db.pool, KEY, 'object', ['x'])).size).toBe(0)
  })

  describe('before a nightly fold, the base shard in its usual place', () => {
    const run = (t: Awaited<ReturnType<typeof world>>) => t.run({ everyBase: true })

    it('joins or offers what a tab that was offline typed there after the head took its copy', async () => {
      const t = await world({ order: 'usual' })
      t.copy(1000, { name: 'AI' })
      t.user(1500, { name: 'user', description: 'user' })
      const opened = new Set<string>()
      expect(await t.run({ opened }), 'not looked at between two folds').toMatchObject({ merged: 0, offered: 0 })
      expect(opened).not.toContain(t.head.documentId)
      expect(await run(t)).toMatchObject({ merged: 1, offered: 1 })
      expect(t.shown()).toEqual({ ...X, name: 'AI', description: 'user' })
      expect(await offered()).toEqual([['objects.x.name', 'user', 'AI']])
      expect(await run(t)).toMatchObject({ merged: 0, offered: 0 })
    })

    it('offers what was typed before the head took its copy, and arrived after', async () => {
      const t = await world({ order: 'usual' })
      t.copy(1000, { name: 'AI' })
      t.user(900, { description: 'user' })
      expect(await run(t)).toMatchObject({ merged: 0, offered: 1 })
      expect(await offered()).toEqual([['objects.x.description', 'user', null]])
    })

    it('says nothing of the ordinary edits: the base copy is the one they started from', async () => {
      const t = await world({ order: 'usual' })
      t.user(20, { name: 'typed in the base', description: 'old' })
      t.copy(1000, { name: 'typed in the base', description: 'old', status: 'live' })
      t.ai(1100, { name: 'AI', description: 'new' })
      expect(await run(t)).toMatchObject({ merged: 0, offered: 0, moved: 0 })
    })

    it('nor of an import or a copy of a version, whose shards are written whole; but of what is typed there later', async () => {
      const t = await world({ order: 'usual' })
      // Written one second after the head's copy: it proves nothing.
      const whole = empty(t.repo)
      whole.update(() => A.change(A.init<Shard>(), { time: 1001 }, (d) => { d.objects = { x: { ...X, description: 'old' } } }))
      t.meta.change((d) => { d.objectShardUrls = [whole.url, t.head.url] })
      t.copy(1000, { name: 'AI', description: 'new' })
      expect(await run(t)).toMatchObject({ merged: 0, offered: 0 })
      // Typed offline before the head took its copy, arrived after.
      at(whole, 950, (objects) => { objects.x!.status = 'before' })
      expect(await run(t)).toMatchObject({ merged: 0, offered: 1 })
      at(whole, 1500, (objects) => { objects.x!.name = 'user' })
      at(whole, 1501, (objects) => { objects.x!.owner = 'user' })
      expect(await run(t)).toMatchObject({ merged: 1, offered: 1 })
      expect(t.shown().owner).toBe('user')
      expect(await offered()).toEqual([['objects.x.name', 'user', 'AI'], ['objects.x.status', 'before', null]])
    })

    it('nor of what a fold wrote there and could not clear from the head, edited since', async () => {
      const t = await world({ order: 'usual' })
      t.copy(1000, { name: 'one' })
      t.ai(1100, { name: 'two' })
      t.user(1200, { name: 'two' }) // The fold.
      t.ai(1300, { name: 'three' })
      expect(await run(t)).toMatchObject({ merged: 0, offered: 0 })
      // Edited in the next segment.
      const next = empty(t.repo)
      at(next, 1, (objects) => { objects.other = { id: 'other', name: 'Other' } })
      at(next, 1400, (objects) => { objects.x = { ...X, name: 'four' } })
      t.meta.change((d) => { (d.objectShardUrls as string[]).push(next.url); (d.editsObjectShardUrls as string[]).push(next.url); d.editsObjectShardUrl = next.url })
      expect(await run(t)).toMatchObject({ merged: 0, offered: 0 })
    })

    it('nor of a value put back to what it was before the last fold', async () => {
      const t = await world({ order: 'usual' })
      const fold = (time: number, status: string) => t.late.update((doc) =>
        A.change(doc, { time, message: OVERLAY_COMPACTION_FOLD_MESSAGE }, (d) => { d.objects.x!.status = status }))
      t.user(20, { status: 'live' })
      fold(500, 'down')
      t.copy(1000, { status: 'live' })
      expect(await run(t)).toMatchObject({ merged: 0, offered: 0 })
      // Typed there offline, before: the later one stays. After: offered.
      t.user(900, { status: 'planned' })
      expect(await run(t)).toMatchObject({ merged: 0, offered: 0 })
      t.user(1100, { status: 'retired' })
      expect(await run(t)).toMatchObject({ merged: 0, offered: 1 })
    })

    it('offers a field the head never wrote, typed offline with another that a colleague typed alike', async () => {
      const t = await world({ order: 'usual' })
      t.user(900, { name: 'same', description: 'user' })
      t.copy(1000, { name: 'same' })
      expect(await run(t)).toMatchObject({ merged: 0, offered: 1 })
      expect(await offered()).toEqual([['objects.x.description', 'user', null]])
    })

    it('of two writes of one field, neither known to have seen the other, the later one stays', async () => {
      const t = await world({ order: 'usual' })
      t.copy(1000, { name: 'later' })
      t.user(900, { name: 'earlier' })
      expect(await run(t)).toMatchObject({ merged: 0, offered: 0 })
    })

    it('opens no base shard when the segments hold nothing', async () => {
      const t = await world({ order: 'usual' })
      const opened = new Set<string>()
      t.head.change((d) => { d.objects = {} })
      await t.run({ everyBase: true, opened })
      expect(opened).toContain(t.head.documentId)
      expect(opened).not.toContain(t.late.documentId)
    })
  })

  it('an element deleted during the analysis is left for the next pass', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    const readAt = new Map<string, A.Heads>()
    readAt.set = (url) => {
      if (url === t.head.url) t.head.change((d) => { delete d.objects.x })
      return readAt
    }
    expect(await t.run({ readAt })).toMatchObject({ merged: 0, offered: 0, moved: 1 })
    expect(await t.run()).toMatchObject({ moved: 0 })
  })

  it('stores what it joined before it answers', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1500, { description: 'user' })
    await t.run()
    const { rows } = await db.pool.query<{ data: Buffer }>('SELECT data FROM automerge_storage WHERE key LIKE $1 ORDER BY key', [`${t.head.documentId}/%`])
    let doc = A.init<Shard>()
    for (const { data } of rows) doc = A.loadIncremental(doc, data)
    expect(doc.objects.x!.description).toBe('user')
  })

  it('an offer names the actors who typed the value, for the tabs that ask by actor', async () => {
    const t = await world()
    t.copy(1000, { name: 'AI' })
    t.user(1500, { name: 'user' })
    await t.run()
    expect(await listOverridesForActors(db.pool, KEY, [A.getActorId(t.late.doc()!)])).toHaveLength(1)
    expect(await listOverridesForActors(db.pool, KEY, ['ffff'])).toHaveLength(0)
  })
})
