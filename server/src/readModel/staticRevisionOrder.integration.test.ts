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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Repo, type DocHandle } from '@automerge/automerge-repo'

import { PostgresStorageAdapter } from '../automergeStorage.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { roConnection, roObject } from './queries.js'

/**
 * A static pass publishes one content under one queue revision. The
 * content holds every save the revision counts, and is itself saved before it
 * is published. A change is forced in at each await between the two reads.
 */

const CONNECTION = process.env.TEST_DATABASE_URL

type Entity = Record<string, unknown> & { id: string }
type Doc = Record<string, unknown>
type Meta = Doc & {
  deletedObjectIds: string[]; deletedConnectionIds: string[]
  editsObjectShardUrls: string[]; editsObjectShardUrl: string
  editsConnectionShardUrls: string[]; editsConnectionShardUrl: string
}
type Descriptor = { documentId: string; kind: string }
type Row = { revision: number; projected: number } | null
type Internal = {
  descriptors: Map<string, Descriptor>
  trigger(descriptor: Descriptor, handle: DocHandle<unknown>, immediate?: boolean): Promise<void> | undefined
  sourceRevision(descriptor: Descriptor): Promise<Row | number>
  dispatchProjection(descriptor: Descriptor, handle: DocHandle<unknown>, live: Doc, snapshot: Doc, revision: number, ...rest: unknown[]): Promise<void>
  reloadDescriptors(): Promise<void>
}
const KINDS = ['model-meta', 'object-overlay', 'connection-overlay', 'diagram', 'registry-shard', 'registry-inbox', 'root'] as const
/** Where the change lands in the pass. */
const MOMENTS = ['before the flush', 'after the flush', 'after the revision'] as const
type Moment = typeof MOMENTS[number]

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!CONNECTION)('a static pass: one content under one revision', () => {
  let db: IsolatedSchemaDb
  let serial = 0
  let WS = { landscapeId: 'ls-revision-order-0', versionId: 'v1' }
  let lives: StaticDeltaProjector[] = []

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'static_revision_order')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query(`CREATE TABLE scopes (kind TEXT, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    await db.pool.query(`CREATE TABLE versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version',
      status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB, PRIMARY KEY (landscape_id, id))`)
  })
  afterAll(async () => { await pause(200); await db?.teardown() })
  beforeEach(async () => {
    serial += 1
    lives = []
    WS = { landscapeId: `ls-revision-order-${serial}`, versionId: 'v1' }
    await db.pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root')`, key())
    await db.pool.query(`INSERT INTO read_model_projection_state (landscape_id, version_id, write_fence)
      VALUES ($1, $2, 'lifecycle:promote:under-test')`, key())
    await markStaticReadModelWorkspace(db.pool, WS, 'test')
  })
  afterEach(async () => { for (const life of lives) await life.stop() })

  const key = () => [WS.landscapeId, WS.versionId]
  const storage = () => new PostgresStorageAdapter({ db: db.pool, trackStaticReadModel: true })
  const newRepo = (saveDebounceRate = 20) => new Repo({ storage: storage(), network: [], saveDebounceRate })
  const queue = async (documentId?: string) => (await db.pool.query<{ id: string; revision: number; projected: number }>(
    `SELECT document_id AS id, revision::int AS revision, projected_revision::int AS projected
       FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND ($3::text IS NULL OR document_id = $3) ORDER BY 1`,
    [...key(), documentId ?? null])).rows
  const register = (documents: { documentId: string; kind: string; entityId?: string }[]) => (
    registerStaticReadModelDocuments(db.pool, WS, documents as never))

  async function until(what: string, ok: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!(await ok())) {
      if (Date.now() > deadline) throw new Error(`not reached: ${what}`)
      await pause(20)
    }
  }
  /** Nothing owed and no queue row moving, for `ms`. */
  async function still(ms = 700): Promise<void> {
    let last = ''
    let since = Date.now()
    await until('the static queue is caught up and still', async () => {
      const rows = await queue()
      const now = JSON.stringify(rows)
      if (now !== last || rows.some((row) => row.revision > row.projected)) { last = now; since = Date.now() }
      return Date.now() - since >= ms
    }, 15_000)
  }
  async function boot(repo: Repo): Promise<{ projector: StaticDeltaProjector; internal: Internal }> {
    const own = WS.landscapeId
    const projector = new StaticDeltaProjector(repo, db.pool, 50, 100, (workspace) => workspace.landscapeId === own)
    lives.push(projector)
    await projector.start()
    return { projector, internal: projector as unknown as Internal }
  }
  /** `change` runs once, at `moment` of the next pass of the document. */
  function inject(repo: Repo, internal: Internal, documentId: string, moment: Moment, change: () => Promise<void> | void) {
    let armed = true
    const fire = async (at: Moment) => {
      if (!armed || at !== moment) return
      armed = false
      await change()
    }
    const flush = repo.flush.bind(repo)
    repo.flush = async (ids) => {
      const own = ids?.length === 1 && String(ids[0]) === documentId
      if (own) await fire('before the flush')
      await flush(ids)
      if (own) await fire('after the flush')
    }
    const read = internal.sourceRevision.bind(internal)
    internal.sourceRevision = async (descriptor) => {
      const row = await read(descriptor)
      if (descriptor.documentId === documentId) await fire('after the revision')
      return row
    }
    return () => !armed
  }

  describe('every document kind', () => {
    /** The document as its stored chunks say it. */
    async function durable(documentId: string): Promise<number> {
      let doc = A.init<{ mark?: number }>()
      for (const chunk of await storage().loadRange([documentId])) if (chunk.data) doc = A.loadIncremental(doc, chunk.data)
      return doc.mark ?? 0
    }

    for (const kind of KINDS) for (const settled of [false, true]) for (const moment of MOMENTS) for (const saved of [false, true]) {
      it(`${kind}, revision ${settled ? 'already projected' : 'owed'}, a change ${moment}, ${saved ? 'saved at once' : 'not saved yet'}`, async () => {
        // Slow enough that nothing but a flush saves the change.
        const repo = newRepo(60_000)
        const handle = repo.create<{ mark: number }>({ mark: 0 })
        const id = String(handle.documentId)
        await register([{ documentId: id, kind, ...(kind === 'diagram' ? { entityId: 'd1' } : {}) }])
        handle.change((doc) => { doc.mark = 1 })
        await repo.flush([handle.documentId])
        const { internal } = await boot(repo)
        await until('the document is known', async () => { await internal.reloadDescriptors(); return internal.descriptors.has(id) })
        await pause(300)
        if (settled) await db.pool.query(
          `UPDATE read_model_static_document_queue SET projected_revision = revision WHERE document_id = $1`, [id])
        const projected = (await queue(id))[0]?.projected ?? null

        const counted = new Map<number, number>()
        const passes: { mark: number; revision: number; durable: number }[] = []
        const plainFlush = repo.flush.bind(repo)
        const fired = inject(repo, internal, id, moment, async () => {
          handle.change((doc) => { doc.mark = 2 })
          if (saved) await plainFlush([handle.documentId])
        })
        // Outermost: what the store holds when the revision is read.
        const read = internal.sourceRevision.bind(internal)
        internal.sourceRevision = async (descriptor) => {
          const own = descriptor.documentId === id
          const before = own ? await durable(id) : 0
          const row = await read(descriptor)
          if (own) {
            const revision = typeof row === 'number' ? row : row?.revision ?? 0
            counted.set(revision, Math.max(before, counted.get(revision) ?? 0))
          }
          return row
        }
        internal.dispatchProjection = async (descriptor, _handle, _live, snapshot, revision) => {
          // Not the pass of the start, still in flight: its revision was read unseen.
          if (descriptor.documentId === id && counted.has(revision)) passes.push({ mark: snapshot.mark as number, revision, durable: await durable(id) })
        }
        await internal.trigger(internal.descriptors.get(id)!, handle, true)
        await until('a pass read the change', () => passes.some((pass) => pass.mark === 2))
        expect(fired()).toBe(true)
        for (const pass of passes) {
          expect(pass.durable, 'saved before it is published').toBeGreaterThanOrEqual(pass.mark)
          if (kind === 'root') continue
          expect(pass.mark, 'never older than its revision').toBeGreaterThanOrEqual(counted.get(pass.revision)!)
          if (settled && pass.mark === 2) {
            expect(pass.revision, 'a change is never read under a revision already projected').toBeGreaterThan(projected!)
          }
        }
      }, 30_000)
    }
  })

  describe('what the rows say', () => {
    const served = async (what: 'object' | 'connection') => Boolean(what === 'object'
      ? await roObject(db.pool, WS, 'o1') : await roConnection(db.pool, WS, 'c1'))
    const named = async () => (await roObject(db.pool, WS, 'o1') as Entity | undefined)?.name

    async function workspace() {
      const repo = newRepo()
      const retired = repo.create<Doc & { objects: Record<string, Entity> }>({
        objects: { o1: { id: 'o1', name: 'Before', type: 'system' }, o2: { id: 'o2', name: 'Other', type: 'system' } },
        writeHeadVersion: 2, writeBatchIds: ['b-first'],
      })
      const current = repo.create<Doc>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
      const retiredLinks = repo.create<Doc>({
        connections: { c1: { id: 'c1', label: 'Before', fromId: 'o1', toId: 'o2' } }, writeHeadVersion: 2, writeBatchIds: ['b-c'],
      })
      const currentLinks = repo.create<Doc>({ connections: {}, writeHeadVersion: 2, writeBatchIds: [] })
      const meta = repo.create<Meta>({
        groups: {}, deletedObjectIds: [], deletedConnectionIds: [],
        editsObjectShardUrls: [retired.url, current.url], editsObjectShardUrl: current.url,
        editsConnectionShardUrls: [retiredLinks.url, currentLinks.url], editsConnectionShardUrl: currentLinks.url,
      })
      await register([
        ...[retired, current].map((head) => ({ documentId: String(head.documentId), kind: 'object-overlay' })),
        ...[retiredLinks, currentLinks].map((head) => ({ documentId: String(head.documentId), kind: 'connection-overlay' })),
        { documentId: String(meta.documentId), kind: 'model-meta' },
      ])
      for (const handle of [retired, current, retiredLinks, currentLinks, meta]) handle.change((doc: Doc) => { doc.touched = true })
      await repo.flush()
      const life = await boot(repo)
      await until('control: both are served', async () => await served('object') && await served('connection'))
      await still()
      return {
        repo, life, retired, retiredLinks, meta, metaId: String(meta.documentId), retiredId: String(retired.documentId),
        heads: { object: current, connection: currentLinks },
      }
    }
    type World = Awaited<ReturnType<typeof workspace>>
    const mark = (w: World, what: 'object' | 'connection', dead: boolean) => w.meta.change((doc) => {
      const list = what === 'object' ? doc.deletedObjectIds : doc.deletedConnectionIds
      list.splice(0)
      if (dead) list.push(what === 'object' ? 'o1' : 'c1')
    })
    async function restart(w: World) {
      await w.life.projector.stop()
      w.life = await boot(newRepo())
      await still(1000)
    }

    for (const what of ['object', 'connection'] as const) for (const dead of [true, false]) for (const moment of MOMENTS) for (const first of ['owed', 'already projected'] as const) {
      it(`${what} ${dead ? 'deleted' : 'put back'} ${moment} of a ModelMeta pass whose revision is ${first}`, async () => {
        const w = await workspace()
        if (!dead) {
          mark(w, what, true)
          await w.repo.flush([w.meta.documentId])
          await until('control: gone', async () => !(await served(what)))
          await still()
        }
        const fired = inject(w.repo, w.life.internal, w.metaId, moment, () => mark(w, what, dead))
        if (first === 'owed') w.meta.change((doc) => { doc.groups = { g: { id: 'g', name: 'G', objectIds: [] } } })
        else await w.life.internal.trigger(w.life.internal.descriptors.get(w.metaId)!, w.meta as never, true)
        await until('the change was injected', fired)
        await still()
        const now = await served(what)
        await restart(w)
        expect([now, await served(what)]).toEqual([!dead, !dead])
      }, 60_000)
    }

    for (const moment of MOMENTS) for (const first of ['owed', 'already projected'] as const) {
      it(`an edit of a retired head ${moment} of its pass whose revision is ${first}`, async () => {
        const w = await workspace()
        const fired = inject(w.repo, w.life.internal, w.retiredId, moment, () => w.retired.change((doc) => {
          doc.objects.o1!.name = 'After'
          ;(doc.writeBatchIds as string[]).push('b-late')
        }))
        if (first === 'owed') w.retired.change((doc) => { doc.touchedAgain = true })
        else await w.life.internal.trigger(w.life.internal.descriptors.get(w.retiredId)!, w.retired as never, true)
        await until('the change was injected', fired)
        await still()
        const now = await named()
        await restart(w)
        expect([now, await named()]).toEqual(['After', 'After'])
      }, 60_000)
    }

    it('a lost deletion whose repair could not publish is applied by a later tick', async () => {
      const w = await workspace()
      mark(w, 'object', true)
      await w.repo.flush([w.meta.documentId])
      await until('control: gone', async () => !(await served('object')))
      await still()
      await w.life.projector.stop()
      await db.pool.query(`INSERT INTO ro_objects (landscape_id, version_id, id, name, type, data)
        VALUES ($1, $2, 'o1', 'Before', 'system', '{"id":"o1","name":"Before","type":"system"}')`, key())
      const own = WS.landscapeId
      const projector = new StaticDeltaProjector(newRepo(), db.pool, 50, 100, (workspace) => workspace.landscapeId === own)
      lives.push(projector)
      const internal = projector as unknown as {
        publish(descriptor: Descriptor, kind: string, ...rest: unknown[]): Promise<boolean>; missingRowsCheckedAt: Map<string, number>
      }
      const publish = internal.publish.bind(internal)
      let refused = 0
      internal.publish = async (descriptor, kind, ...rest) => {
        if (kind === 'metadata' && !refused) { refused += 1; return false }
        return publish(descriptor, kind, ...rest)
      }
      await projector.start()
      await until('the publish was refused', () => refused === 1)
      await pause(1_000)
      internal.missingRowsCheckedAt.clear()
      await until('the deletion is applied', async () => !(await served('object')))
    }, 60_000)

    // The very order that lost it: sampled first, the revision read after.
    it.each(['object', 'connection'] as const)('%s: a deletion saved after the flush and before the revision is read is applied', async (what) => {
      const w = await workspace()
      const read = w.life.internal.sourceRevision.bind(w.life.internal)
      let fired = false
      w.life.internal.sourceRevision = async (descriptor) => {
        if (descriptor.documentId === w.metaId && !fired) {
          fired = true
          mark(w, what, true)
          await w.repo.flush([w.meta.documentId])
        }
        return read(descriptor)
      }
      w.meta.change((doc) => { doc.groups = { g: { id: 'g', name: 'G', objectIds: [] } } })
      await until('the deletion is saved', () => fired)
      await still()
      const now = await served(what)
      await restart(w)
      expect([now, await served(what)]).toEqual([false, false])
    }, 60_000)

    // Nothing reads the document again: the queue says it is up to date.
    it('a value saved in a retired head before the revision is read is served, though the server stops after that pass', async () => {
      const w = await workspace()
      const { internal } = w.life
      const read = internal.sourceRevision.bind(internal)
      let fired = false
      internal.sourceRevision = async (descriptor) => {
        if (descriptor.documentId === w.retiredId && !fired) {
          fired = true
          Object.assign(internal, { trigger: () => undefined })
          w.retired.change((doc) => { doc.objects.o1!.name = 'After'; (doc.writeBatchIds as string[]).push('b-after') })
          await w.repo.flush([w.retired.documentId])
        }
        return read(descriptor)
      }
      w.retired.change((doc) => { (doc.writeBatchIds as string[]).push('b-any') })
      await until('the value is saved', () => fired)
      await until('control: the queue says settled', async () => (await queue(w.retiredId)).every((row) => row.revision <= row.projected))
      await restart(w)
      expect((await roObject(db.pool, WS, 'o1') as Entity | undefined)?.name).toBe('After')
    }, 60_000)

    // Its snapshot would be recorded under the revision of the change it lacks.
    it.each(['object', 'connection'] as const)('%s: a segment that moves while a head reads it to complete its chain is not taken', async (what) => {
      const w = await workspace()
      const segment = (what === 'object' ? w.retired : w.retiredLinks) as unknown as DocHandle<Doc>
      const internal = w.life.internal as unknown as {
        materialiseOverlaySegments(descriptor: Descriptor, kind: string, ids: string[]): Promise<{ documentId: string }[]>
      }
      const id = String(segment.documentId)
      const read = async () => (await internal.materialiseOverlaySegments(w.life.internal.descriptors.get(id)!, what, [id])).map(({ documentId }) => documentId)
      expect(await read(), 'control: a settled one is').toEqual([id])
      const flush = w.repo.flush.bind(w.repo)
      let armed = true
      w.repo.flush = async (ids) => {
        if (armed && ids?.length === 1 && String(ids[0]) === id) {
          armed = false
          segment.change((doc) => { (doc.writeBatchIds as string[]).push('b-moved') })
          await flush(ids)
          await db.pool.query('UPDATE read_model_static_document_queue SET projected_revision = revision WHERE document_id = $1', [id])
        }
        await flush(ids)
      }
      expect(await read()).toEqual([])
      expect(armed, 'control: it moved').toBe(false)
      await still()
    }, 60_000)

    // The heads of a dead handle stop moving: they vouch for nothing.
    it.each(['object', 'connection'] as const)('%s: a segment evicted while a head reads it to complete its chain is not taken', async (what) => {
      const w = await workspace()
      const segment = (what === 'object' ? w.retired : w.retiredLinks) as unknown as DocHandle<Doc>
      const internal = w.life.internal as unknown as {
        materialiseOverlaySegments(descriptor: Descriptor, kind: string, ids: string[]): Promise<{ documentId: string }[]>
      }
      const id = String(segment.documentId)
      const read = async () => (await internal.materialiseOverlaySegments(w.life.internal.descriptors.get(id)!, what, [id])).map(({ documentId }) => documentId)
      expect(await read(), 'control: a settled one is').toEqual([id])
      const flush = w.repo.flush.bind(w.repo)
      let armed = true
      w.repo.flush = async (ids) => {
        await flush(ids)
        if (armed && ids?.length === 1 && String(ids[0]) === id) {
          armed = false
          await w.repo.removeFromCache(segment.documentId)
        }
      }
      expect(await read()).toEqual([])
      expect(armed, 'control: it was evicted').toBe(false)
      expect(await read(), 'its live copy is').toEqual([id])
      await still()
    }, 60_000)

    /** The state an earlier build left: the deletion counted by a revision
     * acknowledged by a pass that had not read it, the row still served. */
    for (const what of ['object', 'connection'] as const) {
      it(`${what}: a deletion lost by an earlier build is applied at the next start`, async () => {
        const w = await workspace()
        const table = what === 'object' ? 'ro_objects' : 'ro_connections'
        const id = what === 'object' ? 'o1' : 'c1'
        const { rows } = await db.pool.query(`SELECT * FROM ${table} WHERE landscape_id = $1 AND version_id = $2 AND id = $3`, [...key(), id])
        mark(w, what, true)
        await w.repo.flush([w.meta.documentId])
        await until('control: gone', async () => !(await served(what)))
        await still()
        await w.life.projector.stop()
        const row = rows[0]!
        const plainColumns = what === 'object' ? ['name', 'type'] : ['label', 'from_id', 'to_id']
        await db.pool.query(
          `INSERT INTO ${table} (landscape_id, version_id, id, data, ${plainColumns.join(', ')})
           VALUES ($1, $2, $3, $4, ${plainColumns.map((_, index) => `$${index + 5}`).join(', ')})`,
          [...key(), id, JSON.stringify(row.data), ...plainColumns.map((column) => row[column])],
        )
        expect(await served(what), 'control: the false row is back').toBe(true)
        w.life = await boot(newRepo())
        await still(1000)
        expect(await served(what)).toBe(false)
      }, 60_000)
    }
  })
})
