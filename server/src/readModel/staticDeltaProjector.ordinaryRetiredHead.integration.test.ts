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
 * a late write into a head an ORDINARY rotation retired, reaching a
 * workspace that has since been PROMOTED to the static plane.
 *
 * The chain the promotion hands over: `h0` (retired by an ordinary rotation,
 * a `retired` row carrying H_r), `h1` (the ordinary head current at the
 * promotion, holding the WHOLE entity — the first write of an entity into a
 * fresh head is a whole-entity put, `ordinaryHeadRotator.ts` limit (a)), and
 * `s`, the static plane's current head. Paul was offline across the rotation:
 * his field edit lands in `h0` after the promotion.
 *
 * Before the rotated-workspace promotion the static plane knew nothing of the row: `h0` was a
 * historical segment like any other, forwarded from its PROJECTED SNAPSHOT
 * (`read_model_overlay_segments`). A workspace entering the plane has none
 * (the promotion writes none); the ModelMeta pass's bookkeeping row (`'{}'`)
 * stood in for it, so `o1` read as CREATED in `h0` and met `h1`'s whole
 * entity as a whole-entity conflict, which the current value wins: the late
 * field was dropped, `s` stayed empty and `h1` kept masking the field in every
 * reader (measured, the four red cases below on the code before the fix). Now
 * the plane reads the row and forwards from `forwarded_heads ?? H_r`
 * (`ordinaryHeadForwarding.ts`), leaf by leaf.
 *
 * Real Automerge repo, the real projector's dispatch, real PostgreSQL in an
 * isolated schema; skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as A from '@automerge/automerge'
import { getHeads } from '@automerge/automerge'
import { Repo, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { protocolFixtureDb } from '../testing/protocolFixture.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { captureOverlayEntityBases, overlayBatchStatuses, recordOverlaySegmentProjection } from './overlayHistoryStore.js'
import { readOrdinaryHeadRetirement, recordOrdinaryHeadRetirement } from './ordinaryHeadForwarding.js'
import { upsertObjects } from './projector.js'
import { writeStaticBaselineEntities } from './staticBaselineStore.js'
import { roObject } from './queries.js'

const CONNECTION = process.env.TEST_DATABASE_URL

type Entity = { id: string; name: string; description?: string; technology?: string }
type ObjectHead = {
  objects: Record<string, Entity>
  writeHeadVersion: number
  writeBatchIds: string[]
  forwardedBatchIds?: string[]
}

describe.skipIf(!CONNECTION)('a late write into an ordinary-retired head on the static plane (Automerge → Postgres)', () => {
  let database: IsolatedSchemaDb
  let repo: Repo
  let projector: StaticDeltaProjector
  let serial = 0
  let WS = { landscapeId: 'ls-retired-head-0', versionId: 'v1' }

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_ordinary_retired_head')
    await ensureReadModelSchema(database.pool)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version',
      status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB,
      PRIMARY KEY (landscape_id, id))`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT)`)
  })
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    // A workspace of its own per test: nothing to clean, nothing shared.
    serial += 1
    WS = { landscapeId: `ls-retired-head-${serial}`, versionId: 'v1' }
    repo = new Repo({ network: [] })
    projector = new StaticDeltaProjector(repo, database.pool)
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root')`,
      [WS.landscapeId, WS.versionId],
    )
    // What the promotion leaves: the state row, its fence held by the
    // lifecycle transition, and the static row.
    await database.pool.query(
      `INSERT INTO read_model_projection_state (landscape_id, version_id, write_fence)
       VALUES ($1, $2, 'lifecycle:promote:under-test')`,
      [WS.landscapeId, WS.versionId],
    )
    await markStaticReadModelWorkspace(database.pool, WS, 'test')
  })

  /** Allow-listed, and known to the projector as its descriptor reload would
   * make it (the forward looks the workspace's ModelMeta up there). */
  const register = async (handle: DocHandle<unknown>, kind: string) => {
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: handle.documentId, kind: kind as 'object-overlay' }])
    const internal = projector as unknown as { descriptors: Map<string, Record<string, unknown>> }
    internal.descriptors.set(handle.documentId, { ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null })
  }

  async function dispatch(handle: DocHandle<unknown>, kind: string): Promise<void> {
    const internal = projector as unknown as {
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }
    await internal.project({ ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null }, handle)
  }

  async function enqueue(handle: DocHandle<unknown>, revision: number): Promise<void> {
    await database.pool.query(
      `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE SET revision = EXCLUDED.revision`,
      [WS.landscapeId, WS.versionId, handle.documentId, revision],
    )
  }

  const projectedRevision = async (handle: DocHandle<unknown>) => Number((await database.pool.query<{ projected_revision: string }>(
    `SELECT projected_revision FROM read_model_static_document_queue
     WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
    [WS.landscapeId, WS.versionId, handle.documentId],
  )).rows[0]?.projected_revision ?? -1)

  const served = async (id: string) => await roObject(database.pool, WS, id) as Entity | undefined
  const sorted = (heads: readonly string[]) => [...heads].sort()

  /**
   * The promoted chain `[h0, h1, s]`, ModelMeta projected, `ro_objects`
   * serving `h1`'s value (the promotion's cold build). `h0` carries its
   * `retired` row with H_r = its heads now. `s` holds `current` when given
   * (an edit made on the static plane after the promotion).
   */
  async function promotedChain(options: { current?: Entity } = {}) {
    const base: Entity = { id: 'o1', name: 'Before', description: 'D0' }
    const h0 = repo.create<ObjectHead>({ objects: { o1: { ...base } }, writeHeadVersion: 2, writeBatchIds: ['b0'] })
    const retirementHeads = getHeads(h0.doc()!)
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: h0.documentId, retirementHeads, status: 'retired',
    })
    // Marie, online after the rotation, set another field: the whole entity
    // went into the then-current head.
    const h1 = repo.create<ObjectHead>({
      objects: { o1: { ...base, technology: 'Marie' } }, writeHeadVersion: 2, writeBatchIds: ['b1'],
    })
    const s = repo.create<ObjectHead>({
      objects: options.current ? { o1: { ...options.current } } : {}, writeHeadVersion: 2, writeBatchIds: [],
    })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [h0.url, h1.url, s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [h0, 'object-overlay'], [h1, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    await upsertObjects(database.pool, WS, null, [options.current ?? { ...base, technology: 'Marie' }] as never)
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')
    return { h0, h1, s, meta, retirementHeads }
  }

  /** Paul, back online: his offline edit of `o1` arrives in `h0`. */
  function paulEdits(h0: DocHandle<ObjectHead>, fields: Partial<Entity>, batchId = 'b-paul') {
    h0.change((doc) => {
      Object.assign(doc.objects.o1, fields)
      doc.writeBatchIds.push(batchId)
    })
  }

  /** The current head's pass, as its change listener would run it. */
  async function projectCurrent(s: DocHandle<ObjectHead>, revision: number) {
    await enqueue(s as DocHandle<unknown>, revision)
    await dispatch(s as DocHandle<unknown>, 'object-overlay')
  }

  // THE MUTANT this file exists to kill: the static plane ignoring the row
  // (`h0` forwarded from a projected snapshot it does not have). On it `s`
  // stays empty and `ro_objects` keeps `Before`.
  it('Paul\'s late field edit in an ordinary-retired head reaches the static current head and ro_objects', async () => {
    const { h0, s } = await promotedChain()
    paulEdits(h0, { name: 'Paul offline' })
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')

    expect(s.doc()!.objects.o1, 'forwarded whole into the static head (absent there): the late field over the served value')
      .toEqual({ id: 'o1', name: 'Paul offline', description: 'D0', technology: 'Marie' })
    expect(s.doc()!.forwardedBatchIds, 'the batch follows the edit').toEqual(['b-paul'])
    expect(await projectedRevision(h0 as DocHandle<unknown>), 'the retired head\'s pass is acknowledged').toBe(5)
    const row = await readOrdinaryHeadRetirement(database.pool, WS, 'object', h0.documentId)
    expect(row?.forwardedHeads, 'forwarded_heads advanced to what was carried').toEqual(sorted(getHeads(h0.doc()!)))

    await projectCurrent(s, 1)
    expect(await served('o1'), 'ro_objects: the late field, and the field Marie set in h1').toMatchObject({
      name: 'Paul offline', description: 'D0', technology: 'Marie',
    })
    expect((await overlayBatchStatuses(database.pool, WS, ['b-paul'])).map((row) => [row.status, row.documentId]),
      'Paul\'s batch is acknowledged by the head that carries it').toEqual([['projected', s.documentId]])
  }, 30_000)

  // THE RULE: the current head's WHOLE entity does not mask a late field.
  // Marie edited `o1` on the static plane after the promotion, so `s` holds
  // all of it; only Paul's leaf is written, hers stays.
  it('the static head\'s whole entity does not mask the late field: only that leaf is written', async () => {
    const { h0, s } = await promotedChain({
      current: { id: 'o1', name: 'Before', description: 'Marie after the promotion', technology: 'Marie' },
    })
    paulEdits(h0, { name: 'Paul offline' })
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')

    expect(s.doc()!.objects.o1).toEqual({
      id: 'o1', name: 'Paul offline', description: 'Marie after the promotion', technology: 'Marie',
    })
    await projectCurrent(s, 1)
    expect(await served('o1')).toMatchObject({
      name: 'Paul offline', description: 'Marie after the promotion', technology: 'Marie',
    })
  }, 30_000)

  // A same-field divergence: the current head wins, as on the ordinary plane;
  // the row still advances, so the edit is not re-read for ever.
  it('a same-field conflict keeps the current head\'s value and still settles the row', async () => {
    const { h0, s } = await promotedChain({
      current: { id: 'o1', name: 'Marie renamed', description: 'D0', technology: 'Marie' },
    })
    paulEdits(h0, { name: 'Paul offline' })
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')

    expect(s.doc()!.objects.o1.name).toBe('Marie renamed')
    expect((await readOrdinaryHeadRetirement(database.pool, WS, 'object', h0.documentId))?.forwardedHeads)
      .toEqual(sorted(getHeads(h0.doc()!)))
    expect(await projectedRevision(h0 as DocHandle<unknown>)).toBe(5)
  }, 30_000)

  // A projected snapshot of `h0` taken AFTER the late write arrived (the
  // the summary-workspace boot work materialisation reads a settled segment's document) is no base
  // for a forward: the snapshot path finds nothing changed and drops it. The
  // row's heads are the base, whatever the snapshot says.
  it('the base is the row\'s heads, not a projected snapshot that already holds the late write', async () => {
    const { h0, s } = await promotedChain()
    paulEdits(h0, { name: 'Paul offline' }, 'b-paul-1')
    await recordOverlaySegmentProjection(database.pool, WS, 'object', h0.documentId, 4, h0.doc()!.objects)
    paulEdits(h0, { description: 'Paul again' }, 'b-paul-2')
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')

    expect(s.doc()!.objects.o1).toEqual({ id: 'o1', name: 'Paul offline', description: 'Paul again', technology: 'Marie' })
  }, 30_000)

  // Replayed (a second pass with nothing new): nothing written, the row
  // stays, the pass is acknowledged.
  it('a second pass with nothing new writes nothing and acknowledges', async () => {
    const { h0, s } = await promotedChain()
    paulEdits(h0, { name: 'Paul offline' })
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    const headsAfterFirst = getHeads(s.doc()!)
    const rowAfterFirst = await readOrdinaryHeadRetirement(database.pool, WS, 'object', h0.documentId)

    await enqueue(h0 as DocHandle<unknown>, 6)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(getHeads(s.doc()!), 'no change to the static head').toEqual(headsAfterFirst)
    expect(await readOrdinaryHeadRetirement(database.pool, WS, 'object', h0.documentId)).toEqual(rowAfterFirst)
    expect(await projectedRevision(h0 as DocHandle<unknown>)).toBe(6)
  }, 30_000)

  /**
   * e2e run 2: Paul's first write of `o1` into the
   * fresh head was a WHOLE-entity put, concurrent with Marie's put of the
   * same key made while he was away — a `$` conflict whose JSON winner is
   * decided by actor order. Here Paul's branch LOSES. Returns the chain and
   * Pierre's fork (offline, holding `h0` with Marie's put only).
   */
  async function losingBranchChain() {
    const actor = (digit: string) => digit.repeat(32)
    const base = A.change(A.init<ObjectHead>({ actor: actor('1') }), (doc) => {
      doc.objects = {}
      doc.writeHeadVersion = 2
      doc.writeBatchIds = []
    })
    const marie = A.change(A.clone(base, { actor: actor('f') }), (doc) => {
      doc.objects.o1 = { id: 'o1', name: 'Before', description: 'D-marie' }
      doc.writeBatchIds.push('b-marie')
    })
    const paul = A.change(A.clone(base, { actor: actor('0') }), (doc) => {
      doc.objects.o1 = { id: 'o1', name: 'Paul offline', description: 'D0' }
      doc.writeBatchIds.push('b-paul')
    })
    const h0 = repo.create<ObjectHead>()
    h0.update((doc) => A.merge(A.merge(doc, base), marie))
    const pierre = A.clone(h0.doc()!, { actor: actor('7') })
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: h0.documentId, retirementHeads: A.getHeads(h0.doc()!), status: 'retired',
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [h0.url, s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [h0, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    // What the ordinary projector did when Marie's put was published from
    // h0 while it was current: the base captured from the row it replaced,
    // then her value served.
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Before', description: 'D0' }] as never)
    await captureOverlayEntityBases(database.pool, WS, 'object', h0.documentId, ['o1'])
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Before', description: 'D-marie' }] as never)
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')
    h0.update((doc) => A.merge(doc, paul))
    expect(h0.doc()!.objects.o1.name, 'anti-void: Paul\'s branch LOSES the `$` conflict').toBe('Before')
    return { h0, s, pierre }
  }

  // The forward carries the UNION of the branches, computed in memory: the
  // retired head itself is never written (offline clients still hold it).
  it('a late whole-entity put that LOSES a `$` conflict in the retired head is forwarded as the union, the retired head untouched', async () => {
    const { h0, s } = await losingBranchChain()
    const headsBefore = A.getHeads(h0.doc()!)
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(A.getHeads(h0.doc()!), 'the server never writes into the retired head').toEqual(headsBefore)
    expect(s.doc()!.objects.o1).toEqual({ id: 'o1', name: 'Paul offline', description: 'D-marie' })
    expect(await projectedRevision(h0 as DocHandle<unknown>)).toBe(5)
    await projectCurrent(s, 1)
    expect(await served('o1')).toMatchObject({ name: 'Paul offline', description: 'D-marie' })
  }, 30_000)

  // Correctness lens, round 2 (W): a heal written INTO the retired head
  // replaced the map at `o1`, and Pierre — offline holding Marie's map — then
  // wrote a field into the orphaned one: lost with no trace. Not writing into
  // the retired head keeps his later field write forwardable.
  it('a later offline FIELD write into the retired head\'s map is still forwarded after the union was', async () => {
    const { h0, s, pierre } = await losingBranchChain()
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    const late = A.change(pierre, (doc) => {
      doc.objects.o1.technology = 'Pierre'
      doc.writeBatchIds.push('b-pierre')
    })
    h0.update((doc) => A.merge(doc, late))
    await enqueue(h0 as DocHandle<unknown>, 6)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(s.doc()!.objects.o1).toEqual({ id: 'o1', name: 'Paul offline', description: 'D-marie', technology: 'Pierre' })
  }, 30_000)

  // Correctness lens, round 3 (RES): the `$` stays in the retired head for
  // ever (nothing writes there), so the forward's BASE must be the union at
  // its `from` too. With the winner as base, a later touch of the entity
  // re-applied the losing branch's fields over an undo made in the current
  // head since.
  it('an undo in the current head survives a later touch of the `$` entity in the retired head', async () => {
    const { h0, s, pierre } = await losingBranchChain()
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(s.doc()!.objects.o1.name, 'control: the union was forwarded').toBe('Paul offline')
    s.change((doc) => { doc.objects.o1.name = 'Before' })
    const late = A.change(pierre, (doc) => {
      doc.objects.o1.technology = 'Pierre'
      doc.writeBatchIds.push('b-pierre')
    })
    h0.update((doc) => A.merge(doc, late))
    await enqueue(h0 as DocHandle<unknown>, 6)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(s.doc()!.objects.o1).toEqual({ id: 'o1', name: 'Before', description: 'D-marie', technology: 'Pierre' })
  }, 30_000)

  // the large-workspace read-model work correctness lens, round 2 (S1, executed): the MIRROR — the late put
  // WINS the `$`. The retired head contributed its LIVE value (the late put
  // itself) as the forward's `current`, and Marie's description was undone.
  // It now contributes its value at the forwarding point.
  it('a late whole-entity put that WINS a `$` conflict keeps the earlier published branch\'s fields', async () => {
    const actor = (digit: string) => digit.repeat(32)
    const base = A.change(A.init<ObjectHead>({ actor: actor('1') }), (doc) => {
      doc.objects = {}
      doc.writeHeadVersion = 2
      doc.writeBatchIds = []
    })
    const marie = A.change(A.clone(base, { actor: actor('0') }), (doc) => {
      doc.objects.o1 = { id: 'o1', name: 'Before', description: 'D-marie' }
      doc.writeBatchIds.push('b-marie')
    })
    const paul = A.change(A.clone(base, { actor: actor('f') }), (doc) => {
      doc.objects.o1 = { id: 'o1', name: 'Paul offline', description: 'D0' }
      doc.writeBatchIds.push('b-paul')
    })
    const h0 = repo.create<ObjectHead>()
    h0.update((doc) => A.merge(A.merge(doc, base), marie))
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: h0.documentId, retirementHeads: A.getHeads(h0.doc()!), status: 'retired',
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [h0.url, s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [h0, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Before', description: 'D0' }] as never)
    await captureOverlayEntityBases(database.pool, WS, 'object', h0.documentId, ['o1'])
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Before', description: 'D-marie' }] as never)
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')
    h0.update((doc) => A.merge(doc, paul))
    expect(h0.doc()!.objects.o1.name, 'anti-void: Paul\'s late branch WINS the `$`').toBe('Paul offline')
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(s.doc()!.objects.o1).toEqual({ id: 'o1', name: 'Paul offline', description: 'D-marie' })
  }, 30_000)

  // an entity the retired head published
  // (base captured), whose key was removed from it before the forwarding
  // point (a delete), re-put late by an offline undo (tombstone lifted). The
  // static base is not a listed segment, so nothing serves it: a creation.
  it('a late re-put of an entity absent at `from` with a captured base reaches the current head', async () => {
    const h0 = repo.create<ObjectHead>({
      objects: { o1: { id: 'o1', name: 'Edited', description: 'D0' } }, writeHeadVersion: 2, writeBatchIds: ['b0'],
    })
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Before', description: 'D0' }] as never)
    await captureOverlayEntityBases(database.pool, WS, 'object', h0.documentId, ['o1'])
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Edited', description: 'D0' }] as never)
    h0.change((doc) => { delete doc.objects.o1 })
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: h0.documentId, retirementHeads: getHeads(h0.doc()!), status: 'retired',
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [h0.url, s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [h0, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')
    h0.change((doc) => {
      doc.objects.o1 = { id: 'o1', name: 'Restored', description: 'D0' }
      doc.writeBatchIds.push('b-undo')
    })
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(await projectedRevision(h0 as DocHandle<unknown>), 'acknowledged').toBe(5)
    expect(s.doc()!.objects.o1).toEqual({ id: 'o1', name: 'Restored', description: 'D0' })
  }, 30_000)

  // Same, the entity created in an OLDER retired head hC (its value at H_r)
  // and deleted since: the chain base is hC at H_r, which nothing serves any
  // more — identical to the re-create, it used to be dropped as "back to the
  // chain's value".
  for (const [label, restored] of [
    ['identical to the older head at H_r', { id: 'o1', name: 'C-edit', description: 'D0' }],
    ['restored then renamed', { id: 'o1', name: 'Restored', description: 'D0' }],
  ] as const) {
    it(`a late re-create of a deleted entity (${label}) reaches the current head`, async () => {
      const hC = repo.create<ObjectHead>({
        objects: { o1: { id: 'o1', name: 'C-edit', description: 'D0' } }, writeHeadVersion: 2, writeBatchIds: ['bc'],
      })
      await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
        collection: 'object', documentId: hC.documentId, retirementHeads: getHeads(hC.doc()!), status: 'retired',
      })
      const h0 = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: ['b0'] })
      hC.change((doc) => { delete doc.objects.o1 })
      await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
        collection: 'object', documentId: h0.documentId, retirementHeads: getHeads(h0.doc()!), status: 'retired',
      })
      const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
      const meta = repo.create<Record<string, unknown>>({
        groups: {}, editsObjectShardUrls: [hC.url, h0.url, s.url], editsObjectShardUrl: s.url,
      })
      for (const [handle, kind] of [[meta, 'model-meta'], [hC, 'object-overlay'], [h0, 'object-overlay'], [s, 'object-overlay']] as const) {
        await register(handle as DocHandle<unknown>, kind)
      }
      await enqueue(meta as DocHandle<unknown>, 1)
      await dispatch(meta as DocHandle<unknown>, 'model-meta')
      h0.change((doc) => {
        doc.objects.o1 = { ...restored }
        doc.writeBatchIds.push('b-undo')
      })
      await enqueue(h0 as DocHandle<unknown>, 5)
      await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
      expect(await projectedRevision(h0 as DocHandle<unknown>), 'acknowledged').toBe(5)
      expect(s.doc()!.objects.o1).toEqual(restored)
    }, 30_000)
  }

  // Correctness lens, round 3 (TIE): both branches changed the SAME field; the
  // union keeps Automerge's winner there, never the alphabetical first.
  it('a same-field tie inside the union keeps Automerge\'s winner', async () => {
    const actor = (digit: string) => digit.repeat(32)
    const base = A.change(A.init<ObjectHead>({ actor: actor('1') }), (doc) => {
      doc.objects = {}
      doc.writeHeadVersion = 2
      doc.writeBatchIds = []
    })
    const marie = A.change(A.clone(base, { actor: actor('f') }), (doc) => {
      doc.objects.o1 = { id: 'o1', name: 'Before', description: 'D-marie' }
    })
    const paul = A.change(A.clone(base, { actor: actor('0') }), (doc) => {
      doc.objects.o1 = { id: 'o1', name: 'Aaron', description: 'D-a-paul' }
      doc.writeBatchIds.push('b-paul')
    })
    const h0 = repo.create<ObjectHead>()
    h0.update((doc) => A.merge(A.merge(doc, base), marie))
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: h0.documentId, retirementHeads: A.getHeads(h0.doc()!), status: 'retired',
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [h0.url, s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [h0, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Before', description: 'D0' }] as never)
    await captureOverlayEntityBases(database.pool, WS, 'object', h0.documentId, ['o1'])
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')
    h0.update((doc) => A.merge(doc, paul))
    expect(h0.doc()!.objects.o1.description, 'anti-void: Marie wins the `$`').toBe('D-marie')
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(s.doc()!.objects.o1).toEqual({ id: 'o1', name: 'Aaron', description: 'D-marie' })
  }, 30_000)

  // Correctness lens, round 3 (QMOVE): the base from an OLDER retired head is
  // its value at ITS H_r, not what another late writer's edit has made of it.
  it('an older retired head lends its value at its own H_r, not a later writer\'s edit forwarded since', async () => {
    const hA = repo.create<ObjectHead>({
      objects: { o1: { id: 'o1', name: 'Before', technology: 'T0' } }, writeHeadVersion: 2, writeBatchIds: [],
    })
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: hA.documentId, retirementHeads: getHeads(hA.doc()!), status: 'retired',
    })
    const h0 = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: h0.documentId, retirementHeads: getHeads(h0.doc()!), status: 'retired',
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [hA.url, h0.url, s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [hA, 'object-overlay'], [h0, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Before', technology: 'T0' }] as never)
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')
    // Q, offline in hA, sets technology: forwarded first.
    hA.change((doc) => { doc.objects.o1.technology = 'Q'; doc.writeBatchIds.push('b-q') })
    await enqueue(hA as DocHandle<unknown>, 3)
    await dispatch(hA as DocHandle<unknown>, 'object-overlay')
    expect(s.doc()!.objects.o1?.technology, 'control: Q\'s edit forwarded').toBe('Q')
    // Paul, offline in h0 with the view before Q, first-puts his rename.
    h0.change((doc) => {
      doc.objects.o1 = { id: 'o1', name: 'Paul', technology: 'T0' }
      doc.writeBatchIds.push('b-paul')
    })
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(s.doc()!.objects.o1).toEqual({ id: 'o1', name: 'Paul', technology: 'Q' })
  }, 30_000)

  // Correctness lens, round 2 (X): an entity ABSENT from the retired head at
  // the forwarding point, first-put whole by the late writer, while a LATER
  // head holds the whole entity. Merged against `{}`, every field of the put
  // that differs from the later head's read as a conflict the current value
  // won — the late rename masked. Its base is now what was served before the
  // later head first wrote it: the base captured for that head.
  it('a late FIRST put of an entity absent at the forwarding point merges against what the chain served, not `{}`', async () => {
    const h0 = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: h0.documentId, retirementHeads: getHeads(h0.doc()!), status: 'retired',
    })
    const h1 = repo.create<ObjectHead>({
      objects: { o1: { id: 'o1', name: 'Before', description: 'D0', technology: 'Marie' } }, writeHeadVersion: 2, writeBatchIds: [],
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [h0.url, h1.url, s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [h0, 'object-overlay'], [h1, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    // The base shard's value served, captured as h1's base when h1 was
    // current and first published `o1`; then h1's value served.
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Before', description: 'D0' }] as never)
    await captureOverlayEntityBases(database.pool, WS, 'object', h1.documentId, ['o1'])
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Before', description: 'D0', technology: 'Marie' }] as never)
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')

    h0.change((doc) => {
      doc.objects.o1 = { id: 'o1', name: 'Paul offline', description: 'D0' }
      doc.writeBatchIds.push('b-paul')
    })
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(s.doc()!.objects.o1).toEqual({ id: 'o1', name: 'Paul offline', description: 'D0', technology: 'Marie' })
  }, 30_000)

  // QA lens (L4, L8, L9): the commit of `forwarded_heads` refused quietly
  // (`transactionOnly` false: a mutex yield, a lost owner). The CRDT write is
  // durable; the pass must stay OWED — the queue row not acknowledged, the row
  // not moved — and the replay settles both without writing again.
  it('a forward whose commit is refused quietly stays owed, and its replay settles it', async () => {
    const { h0, s } = await promotedChain()
    paulEdits(h0, { name: 'Paul offline' })
    const internal = projector as unknown as {
      transactionOnly: (...args: unknown[]) => Promise<boolean>
      repo: { flush: (ids: string[]) => Promise<unknown> }
    }
    const transactionOnly = internal.transactionOnly.bind(projector)
    const flush = internal.repo.flush.bind(internal.repo)
    let refuseNext = false
    let refused = 0
    // The forward flushes the current head and the retired one together, then
    // commits: the transaction right after that flush is the commit.
    internal.repo.flush = async (ids: string[]) => {
      const result = await flush(ids)
      if (ids.includes(s.documentId) && ids.includes(h0.documentId)) refuseNext = true
      return result
    }
    internal.transactionOnly = (...args: unknown[]) => {
      if (refuseNext) { refuseNext = false; refused += 1; return Promise.resolve(false) }
      return transactionOnly(...args)
    }
    try {
      await enqueue(h0 as DocHandle<unknown>, 5)
      await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    } finally {
      internal.transactionOnly = transactionOnly
      internal.repo.flush = flush
    }
    expect(refused, 'anti-void: the commit was refused').toBe(1)
    expect(s.doc()!.objects.o1?.name, 'the CRDT write itself happened').toBe('Paul offline')
    expect((await readOrdinaryHeadRetirement(database.pool, WS, 'object', h0.documentId))?.forwardedHeads, 'row not moved').toBeNull()
    expect(await projectedRevision(h0 as DocHandle<unknown>), 'the pass is still owed').toBe(0)

    const headsAfterFirst = getHeads(s.doc()!)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(await projectedRevision(h0 as DocHandle<unknown>)).toBe(5)
    expect((await readOrdinaryHeadRetirement(database.pool, WS, 'object', h0.documentId))?.forwardedHeads)
      .toEqual(sorted(getHeads(h0.doc()!)))
    expect(getHeads(s.doc()!), 'the replay wrote nothing new').toEqual(headsAfterFirst)
  }, 30_000)

  // QA lens (L14): ModelMeta's tombstones are the deletion channel. A late
  // edit of an entity deleted since is not forwarded — never a resurrection.
  it('a late edit of a tombstoned entity is not forwarded', async () => {
    const { h0, s, meta } = await promotedChain()
    meta.change((doc) => { doc.deletedObjectIds = ['o1'] })
    await enqueue(meta as DocHandle<unknown>, 2)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')
    paulEdits(h0, { name: 'Paul offline' })
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(s.doc()!.objects.o1, 'nothing resurrected in the static head').toBeUndefined()
    expect(await projectedRevision(h0 as DocHandle<unknown>), 'settled all the same').toBe(5)
  }, 30_000)

  // QA lens (L10): a row naming heads the document lacks (`unknown-heads`) is
  // refused loudly and left OWED — never handed to the snapshot path, whose
  // whole-entity merge is the defect this file pins.
  it('a row naming unknown heads is refused, stays owed and does not fall back to the snapshot path', async () => {
    const h0 = repo.create<ObjectHead>({ objects: { o1: { id: 'o1', name: 'Before' } }, writeHeadVersion: 2, writeBatchIds: [] })
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: h0.documentId, retirementHeads: ['a'.repeat(64)], status: 'retired',
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [h0.url, s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [h0, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')
    paulEdits(h0, { name: 'Paul offline' })
    await enqueue(h0 as DocHandle<unknown>, 5)
    const errors: string[] = []
    const error = console.error
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')) }
    try {
      await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    } finally {
      console.error = error
    }
    expect(errors.some((line) => line.includes('read_model.ordinary_head_forward_refused')), 'refused loudly').toBe(true)
    expect(s.doc()!.objects, 'nothing written').toEqual({})
    expect(await projectedRevision(h0 as DocHandle<unknown>), 'still owed').toBe(0)
    expect(await overlayBatchStatuses(database.pool, WS, ['b-paul']), 'the snapshot path never ran').toEqual([])
  }, 30_000)

  // QA lens (L5): the static plane rotates its head while the forward waits
  // on what the other segments serve. The forward must not write into the
  // head that just stopped being current; it runs again against the new one.
  it('a static rotation between the plan and the write: nothing lands in the old head, the rerun carries it into the new one', async () => {
    const { h0, s } = await promotedChain()
    const s2 = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    await register(s2 as DocHandle<unknown>, 'object-overlay')
    const internal = projector as unknown as {
      servedOutsideStaticCurrentHead: (...args: unknown[]) => Promise<unknown>
      currentOverlayDocumentIds: Map<string, { object?: string; connection?: string }>
    }
    const served = internal.servedOutsideStaticCurrentHead.bind(projector)
    let rotated = 0
    internal.servedOutsideStaticCurrentHead = async (...args: unknown[]) => {
      const result = await served(...args)
      if (!rotated) {
        rotated += 1
        const current = internal.currentOverlayDocumentIds.get(`${WS.landscapeId}\u0000${WS.versionId}`)!
        current.object = s2.documentId
      }
      return result
    }
    // The rerun the pass asks for is recorded here and run by hand below (a
    // dispatched pass has no `docRuns` slot to rerun in).
    const triggers: string[] = []
    const scheduler = projector as unknown as { trigger: (descriptor: { documentId: string }) => unknown }
    const trigger = scheduler.trigger
    scheduler.trigger = (descriptor) => { triggers.push(descriptor.documentId); return undefined }
    paulEdits(h0, { name: 'Paul offline' })
    await enqueue(h0 as DocHandle<unknown>, 5)
    try {
      await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    } finally {
      scheduler.trigger = trigger
    }
    expect(rotated, 'anti-void: the head moved under the plan').toBe(1)
    expect(s.doc()!.objects.o1, 'nothing written into the head that stopped being current').toBeUndefined()
    expect(await projectedRevision(h0 as DocHandle<unknown>), 'still owed').toBe(0)
    expect(triggers, 'the pass asked to run again').toEqual([h0.documentId])
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    expect(s2.doc()!.objects.o1?.name).toBe('Paul offline')
    expect(s.doc()!.objects.o1).toBeUndefined()
  }, 30_000)

  // CONTROL: a historical head WITHOUT a row (a workspace never rotated, or a
  // head the static plane retired itself) keeps the snapshot path, exactly as
  // before the rotated-workspace promotion — the row, not the head's position, chooses the path. Its
  // mark: the batch acknowledged `forwarding` against the current head, which
  // the row path never writes (the current head's own pass acknowledges it).
  it('control: a historical head without a row keeps the snapshot path', async () => {
    const plain = repo.create<ObjectHead>({ objects: { o1: { id: 'o1', name: 'Before' } }, writeHeadVersion: 2, writeBatchIds: [] })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [plain.url, s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [plain, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')
    plain.change((doc) => { doc.objects.o1.name = 'late'; doc.writeBatchIds.push('b-plain') })
    await enqueue(plain as DocHandle<unknown>, 3)
    await dispatch(plain as DocHandle<unknown>, 'object-overlay')
    // The ModelMeta pass's bookkeeping row (`'{}'`) is that path's base, so
    // the entity is a creation there and goes whole.
    expect(s.doc()!.objects.o1).toEqual({ id: 'o1', name: 'late' })
    expect((await overlayBatchStatuses(database.pool, WS, ['b-plain'])).map((row) => [row.status, row.documentId]))
      .toEqual([['forwarding', s.documentId]])
    expect(await readOrdinaryHeadRetirement(database.pool, WS, 'object', plain.documentId)).toBeUndefined()
  }, 30_000)

  // `h0` and `h1` folded into the STATIC
  // BASELINE by a compaction — no longer listed, their newest value (Marie's
  // later description) only in `read_model_static_baseline_entities`. Built
  // by hand: the compaction is a later step. Before the fix the forward's
  // `current` fell through to h0's OWN value at the forwarding point and
  // wrote o1 whole over the folded description.
  // the static-plane ageing work step 2, architect lens B1. SEEDED, the table holds every
  // frozen base entity, so the forward's `current` for a base entity no
  // listed segment holds is its base value. A stale client's FIRST edit of
  // that entity into the retired head (absent there at the forwarding point)
  // merged against `{}`: every field it changed conflicted, the current value
  // won, and the edit vanished. The baseline is the chain's oldest layer, so
  // it LENDS the merge base when no listed segment does.
  it('seeded: a stale FIRST edit of a base entity no segment holds is forwarded, merged over the baseline, no conflict', async () => {
    const h0 = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: h0.documentId, retirementHeads: getHeads(h0.doc()!), status: 'retired',
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [h0, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    const frozen: Entity = { id: 'o1', name: 'Before', description: 'D0' }
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'seed:test', [{ entityId: 'o1', data: frozen }])
    await upsertObjects(database.pool, WS, null, [frozen] as never)
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')

    // Paul's summary client writes the whole entity it holds (the frozen
    // value) with his rename into the head he still thinks is current.
    h0.change((doc) => {
      doc.objects.o1 = { ...frozen, name: 'Paul offline' }
      doc.writeBatchIds.push('b-paul')
    })
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')

    expect(s.doc()!.objects.o1, 'the rename forwarded over the frozen base value')
      .toEqual({ id: 'o1', name: 'Paul offline', description: 'D0' })
    await projectCurrent(s, 1)
    expect(await served('o1')).toMatchObject({ name: 'Paul offline', description: 'D0' })
  }, 30_000)

  it('QA7-R2 after a compaction moved the served value, a stale FIRST edit merges over the SEED value (seed_data), not the folded one', async () => {
    const h0 = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: h0.documentId, retirementHeads: getHeads(h0.doc()!), status: 'retired',
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [h0, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    const frozen: Entity = { id: 'o1', name: 'Before', description: 'D0' }
    const folded: Entity = { ...frozen, description: 'Folded D1' }
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'seed:test', [{ entityId: 'o1', data: frozen }])
    // What a fold leaves (staticBaselineCompactionApply step 6): the served
    // value moved, the seed value kept as the merge base.
    await database.pool.query(
      `UPDATE read_model_static_baseline_entities SET seed_data = data, data = $4::jsonb
        WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND entity_id = $3`,
      [WS.landscapeId, WS.versionId, 'o1', JSON.stringify(folded)])
    await upsertObjects(database.pool, WS, null, [folded] as never)
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')

    // Paul's client still holds the SEED value, and renames.
    h0.change((doc) => {
      doc.objects.o1 = { ...frozen, name: 'Paul offline' }
      doc.writeBatchIds.push('b-paul')
    })
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')
    await projectCurrent(s, 1)
    expect(await served('o1'), 'the rename forwarded; the folded description is not undone by the stale copy')
      .toMatchObject({ name: 'Paul offline', description: 'Folded D1' })
  }, 30_000)

  it('an ordinary-retired head folded into the static baseline: the late field merges over the BASELINE value', async () => {
    const base: Entity = { id: 'o1', name: 'Before', description: 'D0' }
    const h0 = repo.create<ObjectHead>({ objects: { o1: { ...base } }, writeHeadVersion: 2, writeBatchIds: ['b0'] })
    await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), WS, {
      collection: 'object', documentId: h0.documentId, retirementHeads: getHeads(h0.doc()!), status: 'retired',
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [s.url], editsObjectShardUrl: s.url,
    })
    for (const [handle, kind] of [[meta, 'model-meta'], [h0, 'object-overlay'], [s, 'object-overlay']] as const) {
      await register(handle as DocHandle<unknown>, kind)
    }
    const folded: Entity = { ...base, description: 'Marie, folded', technology: 'Marie' }
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'c-test', [{ entityId: 'o1', data: folded }])
    await upsertObjects(database.pool, WS, null, [folded] as never)
    await enqueue(meta as DocHandle<unknown>, 1)
    await dispatch(meta as DocHandle<unknown>, 'model-meta')

    paulEdits(h0, { name: 'Paul offline' })
    await enqueue(h0 as DocHandle<unknown>, 5)
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay')

    expect(s.doc()!.objects.o1, 'the late field over the baseline value, the folded fields kept')
      .toEqual({ id: 'o1', name: 'Paul offline', description: 'Marie, folded', technology: 'Marie' })
    await projectCurrent(s, 1)
    expect(await served('o1')).toMatchObject({ name: 'Paul offline', description: 'Marie, folded', technology: 'Marie' })
  }, 30_000)
})
