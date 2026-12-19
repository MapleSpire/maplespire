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
 * the MERGE BASE of a retired static overlay head advances once a
 * late write on it has been forwarded, in the transaction that acknowledges
 * the pass.
 *
 * Before: the base was the head's last PROJECTED snapshot, frozen at its
 * retirement, so a SECOND late write on the same head merged its whole delta
 * — the first write's fields included — against that old base. A field the
 * user had put back to its base value in the current head meanwhile was
 * brought back to the forwarded value, with no conflict. The ordinary plane advances its forwarding
 * point (`forwarded_heads`) the same way.
 *
 * And the fenced forward (`forwardFencedDocumentNow`) writes the head WITH a
 * batch id now (draft review B2): without one, a head retired before its own
 * pass projected the fenced edit found nothing pending and acknowledged it,
 * and the edit never reached the current head.
 *
 * Real Automerge repo, the projector's own dispatch, real PostgreSQL;
 * skips without TEST_DATABASE_URL.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Repo, type DocHandle } from '@automerge/automerge-repo'
import { getChanges, getHeads } from '@automerge/automerge'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { writeStaticBaselineEntities } from './staticBaselineStore.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { decodeFencedChanges, recordFencedChanges } from './fencedForward.js'
import { upsertObjects } from './projector.js'
// A namespace, not named imports: run against the pre-fix code (the red
// proof), a missing export fails the one test that calls it, not the file.
import * as overlayHistory from './overlayHistoryStore.js'
import { roConnection, roObject } from './queries.js'

const CONNECTION = process.env.TEST_DATABASE_URL

type Entity = Record<string, unknown> & { id: string }
type Head = {
  objects?: Record<string, Entity>
  connections?: Record<string, Entity>
  writeHeadVersion: number
  writeBatchIds: string[]
  forwardedBatchIds?: string[]
}
type Meta = Record<string, unknown> & {
  editsObjectShardUrls: string[]
  editsObjectShardUrl: string
  deletedObjectIds: string[]
}
type Kind = 'object-overlay' | 'connection-overlay' | 'model-meta' | 'object-base'
type Collection = 'object' | 'connection'

const OBJECT: Entity = {
  id: 'o1', name: 'Before', type: 'system', description: 'D0',
  tags: [{ value: 'Tag', color: '#111', groupId: 'g' }],
}
const LINK: Entity = { id: 'k1', fromId: 'a', toId: 'b', label: 'Before', technology: 'T0' }
/** Per collection: its entity, the field the FIRST late write edits (and the
 * user then puts back), and the field the SECOND one edits. */
const CASES = {
  object: { entity: OBJECT, first: 'description', second: 'name' },
  connection: { entity: LINK, first: 'technology', second: 'label' },
} as const
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

describe.skipIf(!CONNECTION)('a retired static head\'s merge base advances with its forward (Automerge → Postgres)', () => {
  let database: IsolatedSchemaDb
  let repo: Repo
  let projector: StaticDeltaProjector
  let serial = 0
  let WS = { landscapeId: 'ls-fbase-0', versionId: 'v1' }

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_forward_base')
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
    serial += 1
    WS = { landscapeId: `ls-fbase-${serial}`, versionId: 'v1' }
    repo = new Repo({ network: [] })
    projector = new StaticDeltaProjector(repo, database.pool)
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root')`,
      [WS.landscapeId, WS.versionId],
    )
    await database.pool.query(
      `INSERT INTO read_model_projection_state (landscape_id, version_id, write_fence)
       VALUES ($1, $2, 'lifecycle:promote:under-test')`,
      [WS.landscapeId, WS.versionId],
    )
    await markStaticReadModelWorkspace(database.pool, WS, 'test')
    // Connection rows need their endpoints.
    await upsertObjects(database.pool, WS, null, [
      { id: 'a', name: 'A', type: 'system' }, { id: 'b', name: 'B', type: 'system' },
    ] as never)
  })
  afterEach(async () => { await projector.stop() })

  const descriptorOf = (handle: DocHandle<unknown>, kind: Kind) => (
    { ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null }
  )
  const register = async (handle: DocHandle<never> | DocHandle<Head> | DocHandle<Meta>, kind: Kind) => {
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: handle.documentId, kind: kind as 'object-overlay' }])
    const internal = projector as unknown as { descriptors: Map<string, Record<string, unknown>> }
    internal.descriptors.set(handle.documentId, descriptorOf(handle as DocHandle<unknown>, kind))
  }
  /** One pass of `handle`, its save having bumped the queue. */
  async function dispatch(handle: DocHandle<Head> | DocHandle<Meta>, kind: Kind): Promise<void> {
    await database.pool.query(
      `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE
         SET revision = read_model_static_document_queue.revision + 1`,
      [WS.landscapeId, WS.versionId, handle.documentId],
    )
    const internal = projector as unknown as {
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }
    await internal.project(descriptorOf(handle as DocHandle<unknown>, kind), handle as DocHandle<unknown>)
  }
  const isOwed = async (handle: DocHandle<Head>) => (await database.pool.query<{ owed: boolean }>(
    `SELECT revision > projected_revision AS owed FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
    [WS.landscapeId, WS.versionId, handle.documentId],
  )).rows[0]!.owed
  const conflicts = async () => (await database.pool.query<{ entity_id: string; conflict_paths: string[] }>(
    `SELECT entity_id, conflict_paths FROM read_model_overlay_conflicts
      WHERE landscape_id = $1 AND version_id = $2 ORDER BY entity_id, created_at`,
    [WS.landscapeId, WS.versionId],
  )).rows
  const ackOf = async (batchId: string) => (await database.pool.query<{ status: string }>(
    `SELECT status FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2 AND batch_id = $3`,
    [WS.landscapeId, WS.versionId, batchId],
  )).rows[0]?.status
  const inFlight = async () => (await database.pool.query<{ batch_id: string; document_id: string }>(
    `SELECT batch_id, document_id FROM read_model_overlay_batch_acks
      WHERE landscape_id = $1 AND version_id = $2 AND status IN ('forwarding', 'forwarding_conflict')
      ORDER BY batch_id`,
    [WS.landscapeId, WS.versionId],
  )).rows
  const served = async (collection: Collection, id: string) => (collection === 'object'
    ? await roObject(database.pool, WS, id)
    : await roConnection(database.pool, WS, id)) as Entity | undefined
  const entitiesOf = (handle: DocHandle<Head>, collection: Collection) => (
    collection === 'object' ? handle.doc()!.objects : handle.doc()!.connections
  ) ?? {}

  /**
   * The state a rotation leaves: `retired` was the head, its entity written
   * there and PROJECTED by its own pass, then `current` became the head and
   * was projected empty.
   */
  async function rotated(collection: Collection, entities?: Record<string, Entity>, firstBatchIds: string[] = ['b-first']) {
    const field = collection === 'object' ? 'objects' : 'connections'
    const held = entities ?? { [CASES[collection].entity.id]: CASES[collection].entity }
    const retired = repo.create<Head>({ [field]: clone(held), writeHeadVersion: 2, writeBatchIds: firstBatchIds })
    const current = repo.create<Head>({ [field]: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Meta>({
      groups: {}, editsObjectShardUrls: [], editsObjectShardUrl: '', deletedObjectIds: [],
      editsConnectionShardUrls: [], editsConnectionShardUrl: '', deletedConnectionIds: [],
      ...(collection === 'object'
        ? { editsObjectShardUrls: [retired.url], editsObjectShardUrl: retired.url }
        : { editsConnectionShardUrls: [retired.url], editsConnectionShardUrl: retired.url }),
    })
    const kind: Kind = `${collection}-overlay`
    await register(meta, 'model-meta')
    await register(retired, kind)
    await register(current, kind)
    await dispatch(meta, 'model-meta')
    await dispatch(retired, kind)
    const first = Object.values(held)[0]!
    expect((await served(collection, first.id))?.id, 'control: the retired head was projected').toBe(first.id)
    meta.change((doc) => {
      if (collection === 'object') {
        doc.editsObjectShardUrls.push(current.url)
        doc.editsObjectShardUrl = current.url
      } else {
        (doc.editsConnectionShardUrls as string[]).push(current.url)
        doc.editsConnectionShardUrl = current.url
      }
    })
    await dispatch(meta, 'model-meta')
    await dispatch(current, kind)
    return { retired, current, meta, kind }
  }
  const write = (handle: DocHandle<Head>, collection: Collection, batchId: string | null, change: (entities: Record<string, Entity>) => void) => {
    handle.change((doc) => {
      if (collection === 'object' && !doc.objects) doc.objects = {}
      if (collection === 'connection' && !doc.connections) doc.connections = {}
      change((collection === 'object' ? doc.objects : doc.connections)!)
      if (batchId) doc.writeBatchIds.push(batchId)
    })
  }

  it('the migration is idempotent: a second schema pass keeps the columns and a recorded base', async () => {
    const { retired, kind } = await rotated('object')
    write(retired, 'object', 'b-paul-1', (entities) => { entities.o1!.description = 'Paul' })
    await dispatch(retired, kind)
    const read = async () => (await database.pool.query<{ base: Record<string, Entity> | null; revision: string; candidate: unknown; candidateRevision: string }>(
      `SELECT forward_base_snapshot AS base, forward_base_revision::text AS revision,
              forward_base_candidate AS candidate, forward_base_candidate_revision::text AS "candidateRevision"
         FROM read_model_overlay_segments
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [WS.landscapeId, WS.versionId, retired.documentId],
    )).rows[0]
    const before = await read()
    expect(before?.base?.o1, 'control: the forward recorded its base').toMatchObject({ description: 'Paul' })
    expect(before?.candidate, 'control: the acknowledgement consumed the candidate').toBeNull()
    expect(Number(before?.candidateRevision), 'control: a candidate was recorded').toBeGreaterThan(0)
    await ensureReadModelSchema(database.pool)
    expect(await read()).toEqual(before)
  })

  it.each(['object', 'connection'] as const)('exit (1) %s: a value the user put back is not brought back by a SECOND late write of another field', async (collection) => {
    const { entity, first, second } = CASES[collection]
    const { retired, current, kind } = await rotated(collection)
    // Paul, offline across the rotation, edits one field in the retired head.
    write(retired, collection, 'b-paul-1', (entities) => { entities[entity.id]![first] = 'Paul' })
    await dispatch(retired, kind)
    await dispatch(current, kind)
    expect((await served(collection, entity.id))?.[first], 'control: the first late write was forwarded').toBe('Paul')
    expect(await ackOf('b-paul-1')).toBe('forwarded')
    // Marie puts that field back to its value at the forwarding point.
    write(current, collection, 'b-marie', (entities) => { entities[entity.id]![first] = entity[first] })
    await dispatch(current, kind)
    expect((await served(collection, entity.id))?.[first], 'control: Marie\'s reset is served').toBe(entity[first])
    // Paul, still on the retired head, edits ANOTHER field.
    write(retired, collection, 'b-paul-2', (entities) => { entities[entity.id]![second] = 'Paul 2' })
    await dispatch(retired, kind)
    await dispatch(current, kind)
    expect(entitiesOf(current, collection)[entity.id]).toMatchObject({ [first]: entity[first], [second]: 'Paul 2' })
    expect(await served(collection, entity.id)).toMatchObject({ [first]: entity[first], [second]: 'Paul 2' })
    expect(await conflicts()).toEqual([])
    expect(await ackOf('b-paul-2')).toBe('forwarded')
  })

  it('the base advances AT the acknowledgement: a reset made before the current head\'s pass projected the forward is not brought back by a second late write (fresh lenses, 3b)', async () => {
    const { entity, first, second } = CASES.object
    const { retired, current, kind } = await rotated('object')
    write(retired, 'object', 'b-paul-1', (entities) => { entities[entity.id]![first] = 'Paul' })
    await dispatch(retired, kind)
    expect(entitiesOf(current, 'object')[entity.id], 'control: forwarded').toMatchObject({ [first]: 'Paul' })
    // The current head's pass has NOT run: the forward's pass id has no
    // terminal row, so only the acknowledgement itself can have advanced it.
    expect(await isOwed(retired), 'control: acknowledged').toBe(false)
    // Marie resets the field in the current head, still before its pass.
    write(current, 'object', 'b-marie', (entities) => { entities[entity.id]![first] = entity[first] })
    write(retired, 'object', 'b-paul-2', (entities) => { entities[entity.id]![second] = 'Paul 2' })
    await dispatch(retired, kind)
    expect(entitiesOf(current, 'object')[entity.id]).toMatchObject({ [first]: entity[first], [second]: 'Paul 2' })
    await dispatch(current, kind)
    expect(await served('object', entity.id)).toMatchObject({ [first]: entity[first], [second]: 'Paul 2' })
    expect(await conflicts()).toEqual([])
    expect(await inFlight()).toEqual([])
  })

  it('the base advances with the acknowledgement even when the pass that forwarded was never acknowledged (crash between the flush and the ack)', async () => {
    const { entity, first, second } = CASES.object
    const { retired, current, kind } = await rotated('object')
    write(retired, 'object', 'b-paul-1', (entities) => { entities[entity.id]![first] = 'Paul' })
    // The forward writes and flushes the current head, then its last
    // transaction never commits (a crash, a quiet refusal): the pass stays owed.
    const internal = projector as unknown as { acknowledgeOnly(...args: unknown[]): Promise<void> }
    const real = internal.acknowledgeOnly
    let dropped = 0
    internal.acknowledgeOnly = async function (...args) {
      if (dropped) return real.apply(this, args)
      dropped += 1
    }
    await dispatch(retired, kind)
    expect(dropped, 'anti-void: the acknowledgement was dropped').toBe(1)
    expect(await isOwed(retired), 'control: the pass is owed').toBe(true)
    // The current head's own pass acknowledges the batch: on the rerun,
    // nothing of the retired head is pending any more.
    await dispatch(current, kind)
    expect(await ackOf('b-paul-1')).toBe('forwarded')
    await dispatch(retired, kind)
    expect(await isOwed(retired)).toBe(false)
    write(current, 'object', 'b-marie', (entities) => { entities[entity.id]![first] = entity[first] })
    await dispatch(current, kind)
    write(retired, 'object', 'b-paul-2', (entities) => { entities[entity.id]![second] = 'Paul 2' })
    await dispatch(retired, kind)
    await dispatch(current, kind)
    expect(await served('object', entity.id)).toMatchObject({ [first]: entity[first], [second]: 'Paul 2' })
    expect(await conflicts()).toEqual([])
  })

  it('a lost acknowledgement, then a NEW late write before any rerun: the new pass merges against the forward\'s recorded base, not the old one (correctness lens)', async () => {
    const { entity, first, second } = CASES.object
    const { retired, current, kind } = await rotated('object')
    write(retired, 'object', 'b-paul-1', (entities) => { entities[entity.id]![first] = 'Paul' })
    const internal = projector as unknown as { acknowledgeOnly(...args: unknown[]): Promise<void> }
    const real = internal.acknowledgeOnly
    let dropped = 0
    internal.acknowledgeOnly = async function (...args) {
      if (dropped) return real.apply(this, args)
      dropped += 1
    }
    await dispatch(retired, kind)
    expect(dropped, 'anti-void: the acknowledgement was dropped').toBe(1)
    await dispatch(current, kind)
    expect(await ackOf('b-paul-1')).toBe('forwarded')
    write(current, 'object', 'b-marie', (entities) => { entities[entity.id]![first] = entity[first] })
    await dispatch(current, kind)
    // Paul's next late write lands BEFORE the retired head is passed again:
    // that pass has `b-paul-2` pending, so it is a merge, not the settled path.
    write(retired, 'object', 'b-paul-2', (entities) => { entities[entity.id]![second] = 'Paul 2' })
    await dispatch(retired, kind)
    await dispatch(current, kind)
    expect(entitiesOf(current, 'object')[entity.id]).toMatchObject({ [first]: entity[first], [second]: 'Paul 2' })
    expect(await served('object', entity.id)).toMatchObject({ [first]: entity[first], [second]: 'Paul 2' })
    expect(await conflicts()).toEqual([])
  })

  it('the promoted candidate is the base PERSISTED by the next forward too: an entity that pass does not carry keeps the candidate\'s value (degenerate republish, then a healthy one)', async () => {
    const { entity, first } = CASES.object
    const o2: Entity = { ...clone(OBJECT), id: 'o2', name: 'Two' }
    const { retired, current, kind } = await rotated('object', { o1: clone(OBJECT), o2 })
    write(retired, 'object', 'b-paul-1', (entities) => { entities.o1![first] = 'Paul' })
    const internal = projector as unknown as { acknowledgeOnly(...args: unknown[]): Promise<void> }
    const real = internal.acknowledgeOnly
    let dropped = 0
    internal.acknowledgeOnly = async function (...args) {
      if (dropped) return real.apply(this, args)
      dropped += 1
    }
    await dispatch(retired, kind)
    expect(dropped, 'anti-void: the acknowledgement was dropped').toBe(1)
    await dispatch(current, kind)
    expect(await ackOf('b-paul-1')).toBe('forwarded')
    write(current, 'object', 'b-marie', (entities) => { entities.o1![first] = entity[first] })
    await dispatch(current, kind)
    // A degenerate peer republishes the retired head WITHOUT o1 (ignored: not
    // a deletion), with an edit of o2: a forward that does not carry o1.
    write(retired, 'object', 'b-paul-2', (entities) => {
      delete entities.o1
      entities.o2!.name = 'Two, Paul'
    })
    await dispatch(retired, kind)
    await dispatch(current, kind)
    expect(entitiesOf(current, 'object').o2?.name, 'control: the o2 edit was forwarded').toBe('Two, Paul')
    expect(entitiesOf(current, 'object').o1?.[first], 'control: o1 untouched').toBe(entity[first])
    // A healthy peer writes o1 back as Paul had it, with a new field.
    write(retired, 'object', 'b-paul-3', (entities) => { entities.o1 = { ...clone(OBJECT), [first]: 'Paul', type: 'container' } })
    await dispatch(retired, kind)
    await dispatch(current, kind)
    expect(entitiesOf(current, 'object').o1).toMatchObject({ [first]: entity[first], type: 'container' })
    expect(await conflicts()).toEqual([])
  })

  it('a candidate is promoted on the proof of ITS OWN write: batches made terminal by an EARLIER forward\'s write do not promote a later pass\'s candidate that never wrote (architect lens, delta review)', async () => {
    const { entity, first } = CASES.object
    const { retired, current, kind } = await rotated('object')
    // F1 forwards b-paul-1 and is acknowledged; the current head has not
    // projected it yet, so b-paul-1 is still `forwarding`.
    write(retired, 'object', 'b-paul-1', (entities) => { entities[entity.id]![first] = 'Paul' })
    await dispatch(retired, kind)
    expect(await ackOf('b-paul-1'), 'control: in flight').toBe('forwarding')
    // A server writer with no batch id writes into the retired head.
    write(retired, 'object', null, (entities) => { entities[entity.id]!.name = 'Epoch' })
    // The next pass of the retired head (b-paul-1 pending: a merge) ledgers,
    // records its candidate — holding Epoch — and dies before writing.
    const internal = projector as unknown as { transactionOnly(...args: unknown[]): Promise<boolean> }
    const real = internal.transactionOnly
    let crashed = 0
    internal.transactionOnly = async function (...args) {
      const committed = await real.apply(this, args)
      if (!crashed) {
        crashed += 1
        throw new Error('crash after the ledger commit')
      }
      return committed
    }
    await dispatch(retired, kind).catch(() => undefined)
    internal.transactionOnly = real
    expect(crashed, 'anti-void: the pass died after its ledger').toBe(1)
    // F1's write is projected: b-paul-1 terminal.
    await dispatch(current, kind)
    expect(await ackOf('b-paul-1')).toBe('forwarded')
    expect(entitiesOf(current, 'object')[entity.id]?.name, 'control: Epoch never carried').toBe(entity.name)
    // The rerun finds nothing pending (the nothing-pending path), then a late write.
    await dispatch(retired, kind)
    write(retired, 'object', 'b-paul-2', (entities) => { entities[entity.id]!.type = 'container' })
    await dispatch(retired, kind)
    await dispatch(current, kind)
    // Epoch is carried by that forward: the dead pass's candidate was not the base.
    expect(entitiesOf(current, 'object')[entity.id]).toMatchObject({ [first]: 'Paul', name: 'Epoch', type: 'container' })
    // And the dead pass left nothing in flight: a `forwarding` row would
    // keep the head it names out of the baseline compaction and the reaper
    // for good (`staticBaselineCompaction.ts`, blocker 'forwarding').
    expect(await inFlight(), 'every batch settled').toEqual([])
  })

  it.each([
    ['the next write is v1 too: another per-revision id', null],
    ['the next write declares a batch id (mixed writers, architect lens B1b)', 'b-paul-2'],
  ] as const)('a protocol-v1 head (no batch ids): a candidate whose forward never wrote the head is NOT promoted, and the dead pass\'s legacy id is released — %s', async (_label, secondBatchId) => {
    const { entity, first, second } = CASES.object
    const { retired, current, kind } = await rotated('object', undefined, [])
    // A v1 client: no batch id, so the pass takes `legacy-…-<revision>`.
    write(retired, 'object', null, (entities) => { entities[entity.id]![first] = 'Paul' })
    // The pass ledgers its batch and records its candidate, then dies
    // before writing the head (a crash between the ledger and the change).
    const internal = projector as unknown as { transactionOnly(...args: unknown[]): Promise<boolean> }
    const real = internal.transactionOnly
    let crashed = 0
    internal.transactionOnly = async function (...args) {
      const committed = await real.apply(this, args)
      if (!crashed) {
        crashed += 1
        throw new Error('crash after the ledger commit')
      }
      return committed
    }
    await dispatch(retired, kind).catch(() => undefined)
    internal.transactionOnly = real
    expect(crashed, 'anti-void: the pass died after its ledger').toBe(1)
    expect(entitiesOf(current, 'object')[entity.id], 'control: the head was not written').toBeUndefined()
    const candidate = (await database.pool.query<{ ids: string[] }>(
      `SELECT forward_base_candidate_batch_ids AS ids FROM read_model_overlay_segments
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [WS.landscapeId, WS.versionId, retired.documentId],
    )).rows[0]
    expect(candidate?.ids, 'control: the candidate was recorded with its pass id and its legacy id').toEqual([
      expect.stringMatching(new RegExp(`^forward-${retired.documentId}-r`)),
      expect.stringMatching(new RegExp(`^legacy-object-${retired.documentId}-\\d+$`)),
    ])
    expect(await ackOf(candidate!.ids[1]!), 'control: the legacy id was ledgered in flight').toBe('forwarding')
    expect(await ackOf(candidate!.ids[0]!), 'control: never written, so no row at all').toBeUndefined()
    // Paul writes another field; the next pass takes ANOTHER legacy id.
    write(retired, 'object', secondBatchId, (entities) => { entities[entity.id]![second] = 'Paul 2' })
    await dispatch(retired, kind)
    await dispatch(current, kind)
    // Both fields carried: the unlanded candidate was not taken as the base.
    expect(entitiesOf(current, 'object')[entity.id]).toMatchObject({ [first]: 'Paul', [second]: 'Paul 2' })
    expect(await served('object', entity.id)).toMatchObject({ [first]: 'Paul', [second]: 'Paul 2' })
    // The dead pass's per-revision legacy id left nothing in flight either.
    expect(await inFlight(), 'every batch settled').toEqual([])
  })

  it.each([
    ['its acknowledgement lost', true],
    ['acknowledged', false],
  ] as const)('negative witness: a value written into the retired head with NO batch id (the model-epoch forwarder) is not folded into the base by a pass that found nothing pending — forward %s', async (_label, dropAck) => {
    const { entity, first } = CASES.object
    const { retired, current, kind } = await rotated('object')
    write(retired, 'object', 'b-paul-1', (entities) => { entities[entity.id]![first] = 'Paul' })
    const internal = projector as unknown as { acknowledgeOnly(...args: unknown[]): Promise<void> }
    const real = internal.acknowledgeOnly
    let dropped = 0
    if (dropAck) {
      internal.acknowledgeOnly = async function (...args) {
        if (dropped) return real.apply(this, args)
        dropped += 1
      }
    }
    await dispatch(retired, kind)
    expect(dropped, 'anti-void: the acknowledgement was dropped, or not').toBe(dropAck ? 1 : 0)
    await dispatch(current, kind)
    expect(await ackOf('b-paul-1')).toBe('forwarded')
    // A server writer that declares no batch: nothing is pending for it.
    write(retired, 'object', null, (entities) => { entities[entity.id]!.name = 'Epoch' })
    await dispatch(retired, kind)
    expect(await isOwed(retired), 'control: the pass found nothing pending and was acknowledged').toBe(false)
    // A CONTROL of this test's premise, not the contract: an id-less value in
    // a retired static head is carried only by a later write with an id —
    // possibly lost otherwise.
    expect(entitiesOf(current, 'object')[entity.id]?.name, 'control: the id-less value was not carried by it').toBe(entity.name)
    // Marie resets Paul's field; Paul's next late write edits a third one.
    write(current, 'object', 'b-marie', (entities) => { entities[entity.id]![first] = entity[first] })
    await dispatch(current, kind)
    write(retired, 'object', 'b-paul-2', (entities) => { entities[entity.id]!.type = 'container' })
    await dispatch(retired, kind)
    await dispatch(current, kind)
    // The id-less value is carried by the next forward — and the reset kept.
    expect(entitiesOf(current, 'object')[entity.id]).toMatchObject({ [first]: entity[first], name: 'Epoch', type: 'container' })
    expect(await served('object', entity.id)).toMatchObject({ [first]: entity[first], name: 'Epoch', type: 'container' })
    expect(await conflicts()).toEqual([])
  })

  it('the B1 release deletes exactly the in-flight legacy ids the REPLACED candidate names: never one it does not name, a terminal row, its pass id, the pass\'s own, another document\'s, collection\'s or workspace\'s, nor under a newer candidate (negative witness)', async () => {
    const other = { landscapeId: `${WS.landscapeId}-other`, versionId: WS.versionId }
    const seed = async (key: typeof WS, collection: 'object' | 'connection', batchId: string, status: string) => {
      await overlayHistory.acknowledgeOverlayBatches(database.pool, key, collection, 'doc-current', [batchId], status as 'forwarding', 1, 0)
    }
    const segment = async (key: typeof WS, collection: 'object' | 'connection', documentId: string, revision: number, ids: string[]) => {
      await database.pool.query(
        `INSERT INTO read_model_overlay_segments (landscape_id, version_id, collection, document_id, segment_url,
           forward_base_candidate_revision, forward_base_candidate_batch_ids)
         VALUES ($1, $2, $3, $4, 'automerge:' || $4, $5, $6::text[])`,
        [key.landscapeId, key.versionId, collection, documentId, revision, ids],
      )
    }
    const named = [
      'forward-docA-r2-pass', 'legacy-object-docA-1', 'legacy-object-docA-0', 'legacy-object-docA-3',
      'legacy-object-docA2-1', 'b-declared', 'legacy-object-docA-9',
    ]
    await segment(WS, 'object', 'docA', 2, named)
    await segment(WS, 'connection', 'docA', 2, ['legacy-connection-docA-1'])
    await segment(other, 'object', 'docA', 2, ['legacy-object-docA-1'])
    await seed(WS, 'object', 'forward-docA-r2-pass', 'forwarding')
    await seed(WS, 'object', 'legacy-object-docA-1', 'forwarding')
    await seed(WS, 'object', 'legacy-object-docA-2', 'forwarding_conflict')
    await seed(WS, 'object', 'legacy-object-docA-3', 'forwarding')
    await seed(WS, 'object', 'legacy-object-docA-0', 'projected')
    await seed(WS, 'object', 'legacy-object-docA-9', 'conflict')
    await seed(WS, 'object', 'legacy-object-docA2-1', 'forwarding')
    await seed(WS, 'connection', 'legacy-connection-docA-1', 'forwarding')
    await seed(WS, 'object', 'b-declared', 'forwarding')
    await seed(other, 'object', 'legacy-object-docA-1', 'forwarding')
    const rows = async () => (await database.pool.query<{ landscape_id: string; batch_id: string; status: string }>(
      `SELECT landscape_id, batch_id, status FROM read_model_overlay_batch_acks
        WHERE landscape_id = ANY($1::text[]) ORDER BY landscape_id, batch_id`,
      [[WS.landscapeId, other.landscapeId]],
    )).rows.map((row) => `${row.landscape_id === WS.landscapeId ? 'ws' : 'other'}:${row.batch_id}:${row.status}`)
    const all = await rows()
    // A pass OLDER than the candidate (a stale pass) releases nothing.
    await overlayHistory.releaseSupersededLegacyBatches(database.pool, WS, 'object', 'docA', 1, 'legacy-object-docA-3')
    expect(await rows(), 'control: under a newer candidate, nothing goes').toEqual(all)
    await overlayHistory.releaseSupersededLegacyBatches(database.pool, WS, 'object', 'docA', 3, 'legacy-object-docA-3')
    expect(await rows()).toEqual(all.filter((row) => row !== 'ws:legacy-object-docA-1:forwarding'))
    expect(all, 'anti-void: the released row was there').toContain('ws:legacy-object-docA-1:forwarding')
  })

  it('a conflict the current value won stays won: the retired head SERVES its projected snapshot, not the advanced base (the field-merge rule)', async () => {
    const { retired, current, kind } = await rotated('object')
    // o2 is in no listed segment: the static baseline serves it, newer than
    // the seed Paul's stale copy started from.
    const seed = { ...clone(OBJECT), id: 'o2', name: 'Seed' }
    const folded = { ...clone(OBJECT), id: 'o2', name: 'Folded later' }
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'c-test', [{ entityId: 'o2', data: folded }])
    await database.pool.query(
      `UPDATE read_model_static_baseline_entities SET seed_data = $4::jsonb
        WHERE landscape_id = $1 AND version_id = $2 AND collection = $3 AND entity_id = 'o2'`,
      [WS.landscapeId, WS.versionId, 'object', JSON.stringify(seed)],
    )
    // Paul renames his stale copy: a same-field conflict the folded value wins.
    write(retired, 'object', 'b-paul-1', (entities) => { entities.o2 = { ...clone(seed), name: 'Paul' } })
    await dispatch(retired, kind)
    expect(await conflicts(), 'control: the rename lost to the folded value').toEqual([
      expect.objectContaining({ entity_id: 'o2', conflict_paths: ['name'] }),
    ])
    expect(entitiesOf(current, 'object').o2, 'control: nothing was written').toBeUndefined()
    // Then edits another field of it.
    write(retired, 'object', 'b-paul-2', (entities) => { entities.o2!.description = 'Paul 2' })
    await dispatch(retired, kind)
    expect(entitiesOf(current, 'object').o2).toEqual({ ...folded, description: 'Paul 2' })
    await dispatch(current, kind)
    expect(await served('object', 'o2')).toMatchObject({ name: 'Folded later', description: 'Paul 2' })
  })

  it('exit (3), B2: a fenced edit the head received before it was retired, not projected there, reaches the next head', async () => {
    // The head, its first projection, and a frozen base document holding o1.
    // A client wrote the head before (`b-first`, projected): with no batch id
    // at all, the head's pass would take a per-revision `legacy-` id, always
    // pending, and forward anyway — not the production shape.
    const head = repo.create<Head>({ objects: { o9: { ...clone(OBJECT), id: 'o9' } }, writeHeadVersion: 2, writeBatchIds: ['b-first'] })
    const base = repo.create<Head>({ objects: { o1: clone(OBJECT) }, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Meta>({
      groups: {}, editsObjectShardUrls: [head.url], editsObjectShardUrl: head.url, deletedObjectIds: [],
    })
    await register(meta, 'model-meta')
    await register(head, 'object-overlay')
    await register(base, 'object-base')
    await dispatch(meta, 'model-meta')
    await dispatch(head, 'object-overlay')
    expect(await ackOf('b-first'), 'control: every batch the head declares is acknowledged').toBe('projected')
    // Paul's classic tab writes the frozen base; the fence records it.
    const paul = repo.clone(base)
    paul.change((doc) => { doc.objects!.o1!.description = 'Paul' })
    const recorded = await recordFencedChanges(database.pool, base.documentId, decodeFencedChanges(getChanges(base.doc()!, paul.doc()!)))
    expect(recorded.status, 'control: recorded').toBe('recorded')
    const plane = projector as unknown as { forwardFencedDocumentNow(key: unknown, id: string): Promise<boolean> }
    expect(await plane.forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    expect(head.doc()!.objects!.o1, 'control: forwarded into the head').toMatchObject({ description: 'Paul' })
    // The head rotates before its own pass projected the fenced edit.
    const next = repo.create<Head>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    await register(next, 'object-overlay')
    meta.change((doc) => {
      doc.editsObjectShardUrls.push(next.url)
      doc.editsObjectShardUrl = next.url
    })
    await dispatch(meta, 'model-meta')
    await dispatch(next, 'object-overlay')
    // Now the retired head's pass.
    await dispatch(head, 'object-overlay')
    expect(await isOwed(head)).toBe(false)
    expect(next.doc()!.objects?.o1).toMatchObject({ description: 'Paul' })
    await dispatch(next, 'object-overlay')
    expect(await served('object', 'o1')).toMatchObject({ description: 'Paul' })
  })

  it('B2, the head NOT rotated: the fenced batch id is acknowledged by the head\'s own pass', async () => {
    const head = repo.create<Head>({ objects: {}, writeHeadVersion: 2, writeBatchIds: ['b-first'] })
    const base = repo.create<Head>({ objects: { o1: clone(OBJECT) }, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Meta>({
      groups: {}, editsObjectShardUrls: [head.url], editsObjectShardUrl: head.url, deletedObjectIds: [],
    })
    await register(meta, 'model-meta')
    await register(head, 'object-overlay')
    await register(base, 'object-base')
    await dispatch(meta, 'model-meta')
    await dispatch(head, 'object-overlay')
    const paul = repo.clone(base)
    paul.change((doc) => { doc.objects!.o1!.description = 'Paul' })
    await recordFencedChanges(database.pool, base.documentId, decodeFencedChanges(getChanges(base.doc()!, paul.doc()!)))
    const plane = projector as unknown as { forwardFencedDocumentNow(key: unknown, id: string): Promise<boolean> }
    expect(await plane.forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    const batchIds = head.doc()!.forwardedBatchIds ?? []
    expect(batchIds).toHaveLength(1)
    // Never counted as a client write (that would rotate the head).
    expect(head.doc()!.writeBatchIds).toEqual(['b-first'])
    expect(batchIds[0]).toMatch(new RegExp(`^fenced-${base.documentId}-r1-`))
    await dispatch(head, 'object-overlay')
    expect(await served('object', 'o1')).toMatchObject({ description: 'Paul' })
    expect(await ackOf(batchIds[0]!)).toBe('projected')
    // Replayed (the recovery re-runs a forward whose mark was lost): its
    // values are already there, so it changes nothing, no id included.
    await database.pool.query(
      `UPDATE read_model_fenced_documents SET forwarded_revision = 0 WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [WS.landscapeId, WS.versionId, base.documentId],
    )
    const headsBefore = getHeads(head.doc()!)
    expect(await plane.forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    expect(getHeads(head.doc()!)).toEqual(headsBefore)
  })
})
