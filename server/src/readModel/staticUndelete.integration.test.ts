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
import { roObject } from './queries.js'

/**
 * An entity deleted, then put back (undo), is served again. Six of these nine
 * cases failed before the repair; they are kept as the proof that the server half
 * is fixed.
 *
 * The client writes the entity into the overlay head, then takes its id out of
 * ModelMeta's tombstones: two documents, two passes. When the head's pass ran
 * while the tombstone still stood, it skipped the entity, and the ModelMeta
 * pass that lifted the tombstone wrote no row: the entity was served to nobody,
 * though both documents held it.
 *
 * No stop, no late write. The order is FORCED here (each pass awaited); it was
 * also seen unforced with two real browsers.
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
  let WS = { landscapeId: 'ls-undelete-0', versionId: 'v1' }
  let lives: Life[] = []

  interface Life { repo: Repo; projector: StaticDeltaProjector; internal: Internal }

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'static_undelete')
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
    WS = { landscapeId: `ls-undelete-${serial}`, versionId: 'v1' }
    await db.pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root')`, key())
    await db.pool.query(`INSERT INTO read_model_projection_state (landscape_id, version_id, write_fence)
      VALUES ($1, $2, 'lifecycle:promote:under-test')`, key())
    await markStaticReadModelWorkspace(db.pool, WS, 'test')
  })
  afterEach(async () => { for (const life of lives) await life.projector.stop() })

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

  it('RED: the entity written first, then the tombstone lifted', async () => {
    const w = await deleted()
    await writeBack(w)
    expect(await served(), 'control: still tombstoned').toBeUndefined()
    await lift(w)
    expect(await owed(), 'nothing is owed').toEqual([])
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('RED, about 2 runs out of 3: the same, after a restart (the head\'s pass and ModelMeta\'s race at the boot)', async () => {
    const w = await deleted()
    await writeBack(w)
    await lift(w)
    await w.life.projector.stop()
    await boot()
    await still()
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('what repairs it today, while its head is current: an edit of another object of that head', async () => {
    const w = await deleted()
    await writeBack(w)
    await lift(w)
    w.current.change((doc) => { doc.objects.o2 = { ...O1, id: 'o2', name: 'Other' }; doc.writeBatchIds!.push('b-other') })
    await w.life.repo.flush([w.current.documentId])
    await still()
    expect((await served('o2'))?.name, 'control: the head still projects').toBe('Other')
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('what repairs it today: an edit of that very entity', async () => {
    const w = await deleted()
    await writeBack(w)
    await lift(w)
    w.current.change((doc) => { doc.objects.o1!.description = 'edited'; doc.writeBatchIds!.push('b-edit') })
    await w.life.repo.flush([w.current.documentId])
    await still()
    expect(await served()).toMatchObject({ name: 'Before', description: 'edited' })
  }, 60_000)

  it('RED: the tombstone lifted alone, the entity still in its head', async () => {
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

  it('RED: written into a head already retired, then the tombstone lifted', async () => {
    await writtenIntoRetired()
    expect(await served()).toMatchObject({ name: 'Before' })
  }, 60_000)

  it('RED: the same, after another object of the current head is edited, and a restart', async () => {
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

  it('RED: put back in the current head, then that head retired: an edit of another object no longer repairs it', async () => {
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
})
