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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Repo, type DocHandle } from '@automerge/automerge-repo'

import { PostgresStorageAdapter } from '../automergeStorage.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { roConnection, roObject } from './queries.js'
import { writeStaticBaselineEntities } from './staticBaselineStore.js'

/**
 * An entity deleted, then put back (undo), has its row again.
 *
 * The client writes the entity into the overlay head, then takes its id out of
 * ModelMeta's tombstones: two documents, two passes. When the head's pass ran
 * while the tombstone still stood, it skipped the entity; the ModelMeta pass
 * that lifted the tombstone wrote no row. Nothing owed anything any more, and
 * the entity was served to nobody, though both documents held it.
 *
 * The order is FORCED here (each pass awaited).
 */

const CONNECTION = process.env.TEST_DATABASE_URL

type Entity = Record<string, unknown> & { id: string }
type Head = {
  objects: Record<string, Entity>
  writeHeadVersion?: number
  writeBatchIds?: string[]
  forwardedBatchIds?: string[]
}
type Meta = Record<string, unknown> & { editsObjectShardUrls: string[]; editsObjectShardUrl: string; deletedObjectIds: string[] }
type Descriptor = Record<string, unknown>
type Internal = {
  descriptors: Map<string, Descriptor>
  trigger(descriptor: Descriptor, handle: DocHandle<unknown>, immediate?: boolean): Promise<void> | undefined
  resolveDocumentHandle(id: string): Promise<DocHandle<unknown>>
  transactionOnly(descriptor: Descriptor, action: (tx: unknown) => Promise<void>): Promise<boolean>
  reloadDescriptors(): Promise<void>
}

const O1: Entity = { id: 'o1', name: 'Before', type: 'system', description: 'D0' }
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!CONNECTION)('an entity put back after its deletion is served again', () => {
  let db: IsolatedSchemaDb
  let serial = 0
  let WS = { landscapeId: 'ls-restored-row-0', versionId: 'v1' }
  let lives: Life[] = []

  interface Life { repo: Repo; projector: StaticDeltaProjector; internal: Internal }

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'static_restored_row')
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
    WS = { landscapeId: `ls-restored-row-${serial}`, versionId: 'v1' }
    await db.pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root')`, key())
    await db.pool.query(`INSERT INTO read_model_projection_state (landscape_id, version_id, write_fence)
      VALUES ($1, $2, 'lifecycle:promote:under-test')`, key())
    await markStaticReadModelWorkspace(db.pool, WS, 'test')
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const life of lives) await life.projector.stop()
  })

  const key = () => [WS.landscapeId, WS.versionId]
  const rowsOf = async <R extends Record<string, unknown>>(sql: string, more: unknown[] = []) => (
    await db.pool.query<R>(sql, [...key(), ...more])).rows
  const storageRepo = () => new Repo({
    storage: new PostgresStorageAdapter({ db: db.pool, trackStaticReadModel: true }), network: [], saveDebounceRate: 20,
  })
  const owed = async () => (await rowsOf<{ document_id: string }>(
    `SELECT document_id FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND revision > projected_revision`)).map((row) => row.document_id)
  const open = async () => rowsOf<{ batch_id: string; document_id: string; status: string }>(
    `SELECT batch_id, document_id, status FROM read_model_overlay_batch_acks
      WHERE landscape_id = $1 AND version_id = $2 AND status IN ('forwarding', 'forwarding_conflict')`)
  const served = async (id = 'o1') => await roObject(db.pool, WS, id) as Entity | undefined

  async function until(what: string, ok: () => Promise<boolean>, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms
    while (!(await ok())) {
      if (Date.now() > deadline) throw new Error(`not reached: ${what}`)
      await pause(20)
    }
  }
  /** Nothing owed and no queue row moving, for `ms`: several reload ticks. */
  async function still(ms = 700): Promise<void> {
    let last = ''
    let since = Date.now()
    await until('the static queue is caught up and still', async () => {
      const now = JSON.stringify(await rowsOf(`SELECT document_id, revision::text, projected_revision::text
        FROM read_model_static_document_queue WHERE landscape_id = $1 AND version_id = $2 ORDER BY 1`))
      if (now !== last || (await owed()).length) { last = now; since = Date.now() }
      return Date.now() - since >= ms
    }, 15_000)
  }

  function newLife(repo = storageRepo()): Life {
    const own = WS.landscapeId
    const projector = new StaticDeltaProjector(repo, db.pool, 50, 100, (workspace) => workspace.landscapeId === own)
    const life: Life = { repo, projector, internal: projector as unknown as Internal }
    lives.push(life)
    return life
  }
  async function boot(repo?: Repo): Promise<Life> {
    const life = newLife(repo)
    await life.projector.start()
    return life
  }

  const register = (ids: string[], kind: 'object-overlay' | 'model-meta') => registerStaticReadModelDocuments(
    db.pool, WS, ids.map((documentId) => ({ documentId, kind })))

  /** `retired` was the head, projected; `current` is; both rows settled.
   * `declares`: the writer of `retired` names its batches (protocol v2);
   * `conflicted`: two people wrote o1's description at once. */
  async function rotated(declares: boolean, conflicted = false) {
    const repo = storageRepo()
    const batches = (ids: string[]) => (declares ? { writeHeadVersion: 2, writeBatchIds: ids } : {})
    const retired = repo.create<Head>({ objects: { o1: { ...O1 } }, ...batches(['b-first']) })
    const current = repo.create<Head>({ objects: {}, ...batches([]) })
    const next = repo.create<Head>({ objects: {}, ...batches([]) })
    const meta = repo.create<Meta>({
      groups: {}, editsObjectShardUrls: [retired.url], editsObjectShardUrl: retired.url, deletedObjectIds: [],
    })
    if (conflicted) {
      const other = A.change(A.clone(retired.doc() as A.Doc<Head>), (doc) => { doc.objects.o1!.description = 'D-other' })
      retired.change((doc) => { doc.objects.o1!.description = 'D-mine' })
      retired.update((doc) => A.merge(doc, other))
      expect(Object.keys(A.getConflicts(retired.doc()!.objects.o1!, 'description') ?? {}), 'control: a nested conflict').toHaveLength(2)
    }
    await register([retired.documentId], 'object-overlay')
    await register([meta.documentId], 'model-meta')
    // Saved again now that they are allow-listed: that save is what enqueues.
    retired.change((doc) => { (doc as Record<string, unknown>).touched = true })
    meta.change((doc) => { doc.touched = true })
    await repo.flush()
    const life = await boot(repo)
    await until('control: the first head is served', async () => (await served())?.name === 'Before')
    await rotateTo(meta, current)
    await repo.flush([meta.documentId])
    await still()
    expect(await open(), 'control: nothing in flight').toEqual([])
    return { life, meta, retired, current, next, ids: {
      retired: String(retired.documentId), current: String(current.documentId),
      next: String(next.documentId), meta: String(meta.documentId),
    } }
  }
  /** Allow-listed and listed together: a head projected while no ModelMeta
   * lists it reads as a segment with no merge base. */
  const rotateTo = async (meta: DocHandle<Meta>, head: DocHandle<Head>) => {
    await register([head.documentId], 'object-overlay')
    meta.change((doc) => {
      doc.editsObjectShardUrls.push(head.url)
      doc.editsObjectShardUrl = head.url
    })
  }

  /** o1 deleted, its row gone; `kept`: where the last write of o1 sits. */
  async function deleted() {
    const w = await rotated(true)
    w.meta.change((doc) => { doc.deletedObjectIds.push('o1') })
    await w.life.repo.flush([w.meta.documentId])
    await until('control: o1 is gone', async () => !(await served()))
    await still()
    return w
  }
  const writeBack = async (w: Awaited<ReturnType<typeof rotated>>) => {
    w.current.change((doc) => { doc.objects.o1 = { ...O1 }; doc.writeBatchIds!.push('b-undo') })
    await w.life.repo.flush([w.current.documentId])
    await still()
  }
  const lift = async (w: Awaited<ReturnType<typeof rotated>>) => {
    w.meta.change((doc) => { doc.deletedObjectIds.splice(doc.deletedObjectIds.indexOf('o1'), 1) })
    await w.life.repo.flush([w.meta.documentId])
    await still()
  }

  it('control: the tombstone lifted first, then the entity written', async () => {
    const w = await deleted()
    await lift(w)
    await writeBack(w)
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('the entity written first, then the tombstone lifted', async () => {
    const w = await deleted()
    await writeBack(w)
    expect(await served(), 'control: still tombstoned').toBeUndefined()
    await lift(w)
    expect(await owed(), 'nothing is owed').toEqual([])
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('the same, after a restart', async () => {
    const w = await deleted()
    await writeBack(w)
    await lift(w)
    await w.life.projector.stop()
    await boot()
    await still()
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('an edit of another object of that head keeps it', async () => {
    const w = await deleted()
    await writeBack(w)
    await lift(w)
    w.current.change((doc) => { doc.objects.o2 = { ...O1, id: 'o2', name: 'Other' }; doc.writeBatchIds!.push('b-other') })
    await w.life.repo.flush([w.current.documentId])
    await still()
    expect((await served('o2'))?.name, 'control: the head still projects').toBe('Other')
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('an edit of that very entity is served', async () => {
    const w = await deleted()
    await writeBack(w)
    await lift(w)
    w.current.change((doc) => { doc.objects.o1!.description = 'edited'; doc.writeBatchIds!.push('b-edit') })
    await w.life.repo.flush([w.current.documentId])
    await still()
    expect(await served()).toMatchObject({ name: 'Before', description: 'edited' })
  }, 60_000)

  it('the tombstone lifted alone, the entity still in its head', async () => {
    const w = await deleted()
    await lift(w)
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  /** The undo's entity lands in a head already retired (the head moved between
   * the client's two writes). `then`: what follows the lift. */
  async function writtenIntoRetired() {
    const w = await deleted()
    w.retired.change((doc) => { doc.objects.o1 = { ...O1 }; doc.writeBatchIds!.push('b-undo') })
    await w.life.repo.flush([w.retired.documentId])
    await still()
    await lift(w)
    return w
  }

  it('written into a head already retired, then the tombstone lifted', async () => {
    await writtenIntoRetired()
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('the same, after another object of the current head is edited, and a restart', async () => {
    const w = await writtenIntoRetired()
    w.current.change((doc) => { doc.objects.o2 = { ...O1, id: 'o2', name: 'Other' }; doc.writeBatchIds!.push('b-other') })
    await w.life.repo.flush([w.current.documentId])
    await still()
    expect((await served('o2'))?.name, 'control: the head still projects').toBe('Other')
    await w.life.projector.stop()
    await boot()
    await still()
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('put back in the current head, then that head retired', async () => {
    const w = await deleted()
    await writeBack(w)
    await lift(w)
    await rotateTo(w.meta, w.next)
    await w.life.repo.flush([w.meta.documentId])
    await still()
    w.next.change((doc) => { doc.objects.o2 = { ...O1, id: 'o2', name: 'Other' }; doc.writeBatchIds!.push('b-other') })
    await w.life.repo.flush([w.next.documentId])
    await still()
    expect((await served('o2'))?.name, 'control: the head still projects').toBe('Other')
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  // ---- what the repair must do besides, and must not do ----

  type Repairs = {
    restoreMissingRowsOnTick(attached: unknown): Promise<void>
    restoreOwedLifts(attached: unknown): Promise<void>
    repairRetiredDiagramRows(): Promise<void>
    missingRowsCheckedAt: Map<string, number>
    liftsRetryAt: Map<string, number>
    contentLoaded(handle: unknown): boolean
    overlayState: Map<string, { deletedObjectIds: Set<string> }>
    detach(documentId: string): void
    publish(...args: unknown[]): Promise<boolean>
  }
  const repairs = (life: Life) => life.projector as unknown as Repairs
  /** Leaves the ModelMeta pass alone at work. */
  const noTick = (life: Life) => { repairs(life).restoreMissingRowsOnTick = async () => {} }
  /** The repair, now, whatever the last one's date. */
  const repairNow = async (life: Life) => {
    repairs(life).missingRowsCheckedAt.clear()
    repairs(life).liftsRetryAt.clear()
    await repairs(life).repairRetiredDiagramRows()
  }

  const count = async () => (await rowsOf<{ n: string }>(
    `SELECT object_count::text AS n FROM ro_workspace_stats WHERE landscape_id = $1 AND version_id = $2`))[0]?.n
  const changesSince = async (generation: string) => (await rowsOf<{ change: unknown }>(
    `SELECT to_jsonb(entry) AS change FROM read_model_change_events entry
      WHERE landscape_id = $1 AND version_id = $2 AND generation > $3::bigint`, [generation])).map((row) => JSON.stringify(row.change))
  const generation = async () => (await rowsOf<{ g: string }>(
    `SELECT projected_generation::text AS g FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2`))[0]!.g

  it('only the entity put back returns: another deleted one stays deleted, the count and the change feed follow', async () => {
    const w = await rotated(true)
    w.current.change((doc) => { doc.objects.o2 = { ...O1, id: 'o2', name: 'Gone' }; doc.writeBatchIds!.push('b-o2') })
    await w.life.repo.flush([w.current.documentId])
    await until('control: o2 is served', async () => Boolean(await served('o2')))
    expect(await count(), 'control: two objects').toBe('2')
    w.meta.change((doc) => { doc.deletedObjectIds.push('o1', 'o2') })
    await w.life.repo.flush([w.meta.documentId])
    await still()
    expect([await served(), await served('o2'), await count()], 'control: both gone').toEqual([undefined, undefined, '0'])
    const before = await generation()
    await lift(w)
    expect(await served()).toMatchObject({ name: 'Before' })
    expect(await served('o2')).toBeUndefined()
    expect(await count()).toBe('1')
    expect((await changesSince(before)).some((change) => change.includes('"o1"') || change.includes('"reset"')), 'a client is told').toBe(true)
  }, 60_000)

  it('deleted again after it was put back: it stays deleted, across a restart too', async () => {
    const w = await deleted()
    await lift(w)
    expect(await served(), 'control: back').toMatchObject({ name: 'Before' })
    w.meta.change((doc) => { doc.deletedObjectIds.push('o1') })
    await w.life.repo.flush([w.meta.documentId])
    await still()
    expect(await served()).toBeUndefined()
    await w.life.projector.stop()
    await boot()
    await still()
    expect(await served()).toBeUndefined()
    expect(await count()).toBe('0')
  }, 60_000)

  it('the last value typed while it was deleted is the one served', async () => {
    const w = await deleted()
    w.current.change((doc) => { doc.objects.o1 = { ...O1, name: 'Typed while deleted' }; doc.writeBatchIds!.push('b-undo') })
    await w.life.repo.flush([w.current.documentId])
    await still()
    await lift(w)
    expect(await served()).toMatchObject({ name: 'Typed while deleted' })
  }, 60_000)

  it('put back while no server runs', async () => {
    const w = await deleted()
    await writeBack(w)
    await w.life.projector.stop()
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) })
    await w.life.repo.flush([w.meta.documentId])
    await boot()
    await still()
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('a row lost by an earlier version comes back at the next start; a deleted one does not', async () => {
    const w = await rotated(true)
    w.current.change((doc) => { doc.objects.o2 = { ...O1, id: 'o2', name: 'Gone' }; doc.writeBatchIds!.push('b-o2') })
    await w.life.repo.flush([w.current.documentId])
    await still()
    w.meta.change((doc) => { doc.deletedObjectIds.push('o2') })
    await w.life.repo.flush([w.meta.documentId])
    await still()
    await w.life.projector.stop()
    await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'o1'`, key())
    expect(await served(), 'control: the row is lost').toBeUndefined()
    await boot()
    await until('o1 is served again', async () => Boolean(await served()))
    await still()
    expect(await served()).toMatchObject({ name: 'Before' })
    expect(await served('o2')).toBeUndefined()
  }, 60_000)

  it('a ModelMeta publish refused once does not lose the lift', async () => {
    const w = await deleted()
    const internal = w.life.projector as unknown as { publish: (...args: unknown[]) => Promise<boolean> }
    const publish = internal.publish.bind(w.life.projector)
    let refused = 0
    internal.publish = async (...args) => {
      if (args[1] === 'metadata' && !refused) { refused += 1; return false }
      return publish(...args)
    }
    // The tick's own repair is kept out: this is the pass's retry alone.
    noTick(w.life)
    await lift(w)
    expect(refused, 'control: refused once').toBe(1)
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('an entity only the baseline holds', async () => {
    const w = await rotated(true)
    await writeStaticBaselineEntities(db.pool, WS, 'object', 'test', [{ entityId: 'b1', data: { ...O1, id: 'b1', name: 'Base' } }])
    await w.life.projector.stop()
    const life = await boot(w.life.repo)
    await until('control: its row is written at the start', async () => Boolean(await served('b1')))
    w.meta.change((doc) => { doc.deletedObjectIds.push('b1') })
    await life.repo.flush([w.meta.documentId])
    await still()
    expect(await served('b1'), 'control: deleted').toBeUndefined()
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) })
    await life.repo.flush([w.meta.documentId])
    await still()
    expect(await served('b1')).toMatchObject({ name: 'Base' })
  }, 60_000)

  it('a connection', async () => {
    const w = await rotated(true)
    const head = w.life.repo.create<{ connections: Record<string, Entity>; writeHeadVersion: number; writeBatchIds: string[] }>({
      connections: { c1: { id: 'c1', label: 'calls', fromId: 'o1', toId: 'o1' } }, writeHeadVersion: 2, writeBatchIds: ['b-c1'],
    })
    await registerStaticReadModelDocuments(db.pool, WS, [{ documentId: head.documentId, kind: 'connection-overlay' }])
    head.change((doc) => { (doc as Record<string, unknown>).touched = true })
    w.meta.change((doc) => {
      doc.editsConnectionShardUrls = [head.url]
      doc.editsConnectionShardUrl = head.url
      doc.deletedConnectionIds = []
    })
    await w.life.repo.flush()
    await until('control: c1 is served', async () => Boolean(await roConnection(db.pool, WS, 'c1')))
    w.meta.change((doc) => { (doc.deletedConnectionIds as string[]).push('c1') })
    await w.life.repo.flush([w.meta.documentId])
    await still()
    expect(await roConnection(db.pool, WS, 'c1'), 'control: gone').toBeUndefined()
    w.meta.change((doc) => { (doc.deletedConnectionIds as string[]).splice(0) })
    await w.life.repo.flush([w.meta.documentId])
    await still()
    expect(await roConnection(db.pool, WS, 'c1')).toMatchObject({ label: 'calls' })
  }, 60_000)

  it('the ModelMeta pass alone writes the row back', async () => {
    const w = await deleted()
    noTick(w.life)
    await writeBack(w)
    await lift(w)
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('deleted then put back, everything counted and derived from it is as before', async () => {
    const w = await rotated(true)
    noTick(w.life)
    w.current.change((doc) => {
      doc.objects.child = { ...O1, id: 'child', name: 'Child', parentId: 'o1' }
      doc.writeBatchIds!.push('b-child')
    })
    w.meta.change((doc) => { doc.groups = { g1: { id: 'g1', name: 'G', objectIds: ['o1'] } } })
    await w.life.repo.flush()
    await still()
    const all = async () => ({
      rows: await rowsOf(`SELECT to_jsonb(o) - 'updated_at' - 'projected_at' AS row FROM ro_objects o
        WHERE landscape_id = $1 AND version_id = $2 ORDER BY id`),
      members: await rowsOf(`SELECT group_id, object_id FROM ro_group_objects WHERE landscape_id = $1 AND version_id = $2`),
      stats: await rowsOf(`SELECT to_jsonb(w) - 'updated_at' AS row FROM ro_workspace_stats w WHERE landscape_id = $1 AND version_id = $2`),
    })
    const before = await all()
    expect([before.rows.length, before.members.length], 'control: two objects, one member').toEqual([2, 1])
    w.meta.change((doc) => { doc.deletedObjectIds.push('o1') })
    await w.life.repo.flush([w.meta.documentId])
    await still()
    expect((await all()).members, 'control: gone from the group').toEqual([])
    await lift(w)
    expect(await all()).toEqual(before)
  }, 60_000)

  it('deleted while the repair waits for its turn: it stays deleted', async () => {
    const w = await rotated(true)
    await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'o1'`, key())
    const internal = w.life.internal as unknown as { transactionOnly(d: Descriptor, action: (tx: unknown) => Promise<void>): Promise<boolean> }
    const transactionOnly = internal.transactionOnly.bind(w.life.projector)
    let held = 0
    internal.transactionOnly = async (descriptor, action) => {
      if (!held && String(action).includes('unmoved')) {
        held += 1
        w.meta.change((doc) => { doc.deletedObjectIds.push('o1') })
        await w.life.repo.flush([w.meta.documentId])
      }
      return transactionOnly(descriptor, action)
    }
    await repairNow(w.life)
    expect(held, 'control: the deletion came in between').toBe(1)
    await still()
    expect(await served()).toBeUndefined()
  }, 60_000)

  it('two servers: one that has not received the deletion does not bring the object back', async () => {
    const w = await rotated(true)
    const second = await boot()
    await still()
    expect(repairs(second).overlayState.size, 'control: the second one read ModelMeta').toBe(1)
    w.meta.change((doc) => { doc.deletedObjectIds.push('o1') })
    await w.life.repo.flush([w.meta.documentId])
    await until('control: o1 is gone', async () => !(await served()))
    // The second one's memory, as if the deletion had not reached it.
    for (const state of repairs(second).overlayState.values()) state.deletedObjectIds = new Set()
    await repairNow(second)
    expect(await served()).toBeUndefined()
    await repairNow(w.life)
    expect(await served()).toBeUndefined()
  }, 60_000)

  it('a pass of ModelMeta that ended up stale does not install its old deletions', async () => {
    const w = await rotated(true)
    noTick(w.life)
    const query = db.pool.query.bind(db.pool)
    let release = () => {}
    const parked = new Promise<void>((resolve) => { release = resolve })
    let waiting = 0
    vi.spyOn(db.pool, 'query').mockImplementation((async (...args: unknown[]) => {
      const text = String(args[0])
      const result = await (query as (...all: unknown[]) => Promise<unknown>)(...args)
      if (!waiting && text.includes('SELECT document_id, last_projected_snapshot')) { waiting += 1; await parked }
      return result
    }) as never)
    w.meta.change((doc) => { doc.deletedObjectIds.push('other') })
    await w.life.repo.flush([w.meta.documentId])
    await until('control: the pass is parked', async () => waiting === 1)
    repairs(w.life).detach(w.ids.meta)
    w.meta.change((doc) => { doc.deletedObjectIds.push('o1') })
    await w.life.repo.flush([w.meta.documentId])
    await until('control: a newer pass deleted o1', async () => !(await served()))
    release()
    await still()
    expect([...repairs(w.life).overlayState.values()].map((state) => state.deletedObjectIds.has('o1'))).toEqual([true])
  }, 60_000)

  it('stopped in the middle of the pass that lifts it: back after the restart', async () => {
    const w = await deleted()
    noTick(w.life)
    // Dead: nor does its tick give the lift back, which the pass owes before it publishes.
    repairs(w.life).restoreOwedLifts = async () => {}
    const publish = repairs(w.life).publish.bind(w.life.projector)
    let failed = 0
    repairs(w.life).publish = async (...args) => {
      if (args[1] !== 'metadata') return publish(...args)
      failed += 1
      throw new Error('under test: the server dies here')
    }
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) })
    await w.life.repo.flush([w.meta.documentId])
    await until('control: the pass failed', async () => failed > 0)
    await w.life.projector.stop()
    expect(await served(), 'control: not back yet').toBeUndefined()
    await boot()
    await still()
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('an old client writes a deleted object, unsigned, in both heads: it stays deleted, across a restart too', async () => {
    const w = await deleted()
    for (const head of [w.retired, w.current]) head.change((doc) => { doc.objects.o1 = { ...O1, name: 'Old tab' } })
    await w.life.repo.flush()
    await still()
    await repairNow(w.life)
    expect(await served()).toBeUndefined()
    await w.life.projector.stop()
    const life = await boot()
    await still()
    await repairNow(life)
    expect(await served()).toBeUndefined()
  }, 60_000)

  it('an entry that is no object does not stop the repair of the others, nor is it served', async () => {
    const w = await rotated(true)
    w.current.change((doc) => { doc.objects.o2 = { ...O1, id: 'o2', name: 'Second' }; doc.writeBatchIds!.push('b-o2') })
    await w.life.repo.flush([w.current.documentId])
    await still()
    await w.life.projector.stop()
    await db.pool.query(`UPDATE read_model_overlay_segments
        SET last_projected_snapshot = last_projected_snapshot || '{"empty": null}'::jsonb
      WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND document_id = $3`, [...key(), w.ids.retired])
    await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2`, key())
    const life = await boot()
    await until('the objects are back', async () => Boolean(await served('o2')) && Boolean(await served()))
    await repairNow(life)
    expect(await served('empty')).toBeUndefined()
  }, 60_000)

  it('a sparse draft is given no row for what only its base holds', async () => {
    const w = await rotated(true)
    await writeStaticBaselineEntities(db.pool, WS, 'object', 'test', [{ entityId: 'b1', data: { ...O1, id: 'b1', name: 'Base' } }])
    await db.pool.query(`UPDATE read_model_static_workspaces SET base_version_id = 'v0' WHERE landscape_id = $1 AND version_id = $2`, key())
    await repairNow(w.life)
    expect(await served('b1')).toBeUndefined()
  }, 60_000)

  it('deleted and compacted away while the workspace was ordinary: an old snapshot does not bring it back', async () => {
    const w = await rotated(true)
    // What a demotion, a deletion, a compaction and a new promotion leave: the
    // entity in no document, no tombstone, no row, and the recorded snapshot.
    await w.life.projector.stop()
    w.retired.change((doc) => { delete doc.objects.o1 })
    await w.life.repo.flush([w.retired.documentId])
    await db.pool.query(`UPDATE read_model_static_document_queue SET projected_revision = revision
      WHERE landscape_id = $1 AND version_id = $2`, key())
    await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'o1'`, key())
    const { rows: [recorded] } = await db.pool.query(`SELECT last_projected_snapshot ? 'o1' AS held FROM read_model_overlay_segments
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [...key(), w.ids.retired])
    expect(recorded.held, 'control: the snapshot still names it').toBe(true)
    const life = await boot()
    await still()
    await repairNow(life)
    await repairNow(life)
    expect(await served()).toBeUndefined()
  }, 60_000)

  it('a listed segment nobody projected holds a newer value: the older one is not served in its place', async () => {
    const w = await rotated(true)
    w.current.change((doc) => { doc.objects.o1 = { ...O1, name: 'Newer' }; doc.writeBatchIds!.push('b-newer') })
    await w.life.repo.flush([w.current.documentId])
    await until('control: the newer value is served', async () => (await served())?.name === 'Newer')
    w.meta.change((doc) => { doc.deletedObjectIds.push('o1') })
    await w.life.repo.flush([w.meta.documentId])
    await still()
    // As after a promotion: the head's segment has no recorded projection, and
    // the baseline holds the older value.
    await db.pool.query(`UPDATE read_model_overlay_segments SET last_projected_snapshot = '{}'::jsonb,
        last_projected_revision = CASE WHEN document_id = $3 THEN 0 ELSE last_projected_revision END
      WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object'`, [...key(), w.ids.current])
    await writeStaticBaselineEntities(db.pool, WS, 'object', 'test', [{ entityId: 'o1', data: { ...O1, name: 'Older' } }])
    await lift(w)
    await repairNow(w.life)
    expect(await served()).toBeUndefined()
  }, 60_000)

  it('an entry without an id does not stop the others, lifted or found by the repair', async () => {
    const w = await deleted()
    await db.pool.query(`UPDATE read_model_overlay_segments
        SET last_projected_snapshot = last_projected_snapshot || '{"noid": {"name": "No id"}}'::jsonb
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [...key(), w.ids.retired])
    w.meta.change((doc) => { doc.deletedObjectIds.push('noid') })
    await w.life.repo.flush([w.meta.documentId])
    await still()
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) })
    await w.life.repo.flush([w.meta.documentId])
    await until('the object is back', async () => Boolean(await served()))
    await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2`, key())
    await repairNow(w.life)
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('a document not fully loaded proves nothing: judged again once it is', async () => {
    const w = await deleted()
    const loaded = repairs(w.life).contentLoaded.bind(w.life.projector)
    let asked = 0
    repairs(w.life).contentLoaded = (handle) => {
      if ((handle as { documentId: string }).documentId !== w.ids.retired) return loaded(handle)
      asked += 1
      return false
    }
    await lift(w)
    await repairNow(w.life)
    expect(asked, 'control: the segment was asked for').toBeGreaterThan(0)
    expect(await served()).toBeUndefined()
    repairs(w.life).contentLoaded = loaded
    await repairNow(w.life)
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('nothing is restored while a replaced ModelMeta epoch is kept', async () => {
    const w = await deleted()
    await db.pool.query(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind)
      VALUES ($1, $2, 'replacedmeta', 'model-epoch-source')`, key())
    await lift(w)
    await repairNow(w.life)
    expect(await served()).toBeUndefined()
    await db.pool.query(`DELETE FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND document_id = 'replacedmeta'`, key())
    await repairNow(w.life)
    expect(await served(), 'control: only the epoch held it back').toMatchObject({ name: 'Before' })
  }, 60_000)

  it('more rows missing than one search takes, the first ones held by no document: all the others come back', async () => {
    const w = await rotated(true)
    await w.life.projector.stop()
    await db.pool.query(`UPDATE read_model_overlay_segments SET last_projected_snapshot = last_projected_snapshot
        || (SELECT jsonb_object_agg('a' || i, jsonb_build_object('id', 'a' || i, 'name', 'Gone')) FROM generate_series(1, 250) i)
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [...key(), w.ids.retired])
    await writeStaticBaselineEntities(db.pool, WS, 'object', 'test',
      Array.from({ length: 250 }, (_, i) => ({ entityId: `b${i}`, data: { ...O1, id: `b${i}`, name: 'Base' } })))
    const life = await boot()
    await still()
    for (let i = 0; i < 5; i += 1) await repairs(life).repairRetiredDiagramRows()
    const [{ gone, back }] = await rowsOf(`SELECT count(*) FILTER (WHERE id LIKE 'a%')::int AS gone, count(*) FILTER (WHERE id LIKE 'b%')::int AS back
      FROM ro_objects WHERE landscape_id = $1 AND version_id = $2`)
    expect({ gone, back }).toEqual({ gone: 0, back: 250 })
  }, 60_000)
})
