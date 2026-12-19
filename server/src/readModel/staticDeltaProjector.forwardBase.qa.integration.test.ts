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
 * the retired-head merge-base fix, QA lens: orderings the author's battery did not drive. Each test
 * here was written against a mutant that survived
 * `staticDeltaProjector.forwardBase.integration.test.ts`.
 *
 * Real Automerge repo, the projector's own dispatch, real PostgreSQL;
 * skips without TEST_DATABASE_URL.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Repo, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { fencedForwardBatchId, forwardPassBatchId, StaticDeltaProjector } from './staticDeltaProjector.js'
import { roObject } from './queries.js'
import { upsertObjects } from './projector.js'
import { acknowledgeOverlayBatches, releaseSupersededLegacyBatches } from './overlayHistoryStore.js'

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
type Kind = 'object-overlay' | 'connection-overlay' | 'model-meta'

const OBJECT: Entity = { id: 'o1', name: 'Before', type: 'system', description: 'D0' }
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

describe('the retired-head merge-base fix QA: the minted batch ids', () => {
  it.each([
    ['fenced forward', fencedForwardBatchId, /^fenced-doc-r1-/],
    ['historical forward pass', forwardPassBatchId, /^forward-doc-r1-/],
  ] as const)('%s: never reused, even for the same document and revision', (_label, mint, shape) => {
    const one = mint('doc', 1)
    const two = mint('doc', 1)
    expect(one).toMatch(shape)
    expect(two).not.toBe(one)
  })
})

describe.skipIf(!CONNECTION)('QA: retired static head merge base (Automerge -> Postgres)', () => {
  let database: IsolatedSchemaDb
  let repo: Repo
  let projector: StaticDeltaProjector
  let serial = 0
  let WS = { landscapeId: 'ls-fbqa-0', versionId: 'v1' }

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_forward_base_qa')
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
    WS = { landscapeId: `ls-fbqa-${serial}`, versionId: 'v1' }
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
  })
  afterEach(async () => { await projector.stop() })

  const descriptorOf = (handle: DocHandle<unknown>, kind: Kind) => (
    { ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null }
  )
  const register = async (handle: DocHandle<Head> | DocHandle<Meta>, kind: Kind) => {
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: handle.documentId, kind: kind as 'object-overlay' }])
    const internal = projector as unknown as { descriptors: Map<string, Record<string, unknown>> }
    internal.descriptors.set(handle.documentId, descriptorOf(handle as DocHandle<unknown>, kind))
  }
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
  const ackOf = async (batchId: string) => (await database.pool.query<{ status: string }>(
    `SELECT status FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2 AND batch_id = $3`,
    [WS.landscapeId, WS.versionId, batchId],
  )).rows[0]?.status
  const served = async (id: string) => await roObject(database.pool, WS, id) as Entity | undefined
  const objectsOf = (handle: DocHandle<Head>) => handle.doc()!.objects ?? {}

  async function rotated(entities: Record<string, Entity> = { o1: clone(OBJECT) }, firstBatchIds: string[] = ['b-first']) {
    const retired = repo.create<Head>({ objects: clone(entities), writeHeadVersion: 2, writeBatchIds: firstBatchIds })
    const current = repo.create<Head>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Meta>({
      groups: {}, editsObjectShardUrls: [retired.url], editsObjectShardUrl: retired.url, deletedObjectIds: [],
    })
    await register(meta, 'model-meta')
    await register(retired, 'object-overlay')
    await register(current, 'object-overlay')
    await dispatch(meta, 'model-meta')
    await dispatch(retired, 'object-overlay')
    expect((await served('o1'))?.id, 'control: the retired head was projected').toBe('o1')
    meta.change((doc) => {
      doc.editsObjectShardUrls.push(current.url)
      doc.editsObjectShardUrl = current.url
    })
    await dispatch(meta, 'model-meta')
    await dispatch(current, 'object-overlay')
    return { retired, current, meta }
  }
  const write = (handle: DocHandle<Head>, batchId: string | null, change: (entities: Record<string, Entity>) => void) => {
    handle.change((doc) => {
      if (!doc.objects) doc.objects = {}
      change(doc.objects)
      if (batchId) doc.writeBatchIds.push(batchId)
    })
  }

  it('exit (1) with NO pass of the current head in between: the acknowledged forward is the base of the next one at once', async () => {
    const { retired, current } = await rotated()
    write(retired, 'b-paul-1', (entities) => { entities.o1!.description = 'Paul' })
    await dispatch(retired, 'object-overlay')
    expect(objectsOf(current).o1?.description, 'control: forwarded').toBe('Paul')
    expect(await ackOf('b-paul-1'), 'control: the current head has not been passed').toBe('forwarding')
    // Marie resets the field in the live head; Paul's next late write lands
    // before the current head's pass settles b-paul-1.
    write(current, 'b-marie', (entities) => { entities.o1!.description = 'D0' })
    write(retired, 'b-paul-2', (entities) => { entities.o1!.name = 'Paul 2' })
    await dispatch(retired, 'object-overlay')
    expect(objectsOf(current).o1).toMatchObject({ description: 'D0', name: 'Paul 2' })
    await dispatch(current, 'object-overlay')
    expect(await served('o1')).toMatchObject({ description: 'D0', name: 'Paul 2' })
  })

  it('a candidate is promoted only when EVERY batch it covers is terminal: a pass that ledgered a new batch and died before writing it does not make that batch read as carried', async () => {
    const { retired, current } = await rotated()
    // Paul's first late write is forwarded, its acknowledgement lost.
    write(retired, 'b-paul-1', (entities) => { entities.o1!.description = 'Paul' })
    const internal = projector as unknown as {
      acknowledgeOnly(...args: unknown[]): Promise<void>
      transactionOnly(...args: unknown[]): Promise<boolean>
    }
    const realAck = internal.acknowledgeOnly
    let dropped = 0
    internal.acknowledgeOnly = async function (...args) {
      if (dropped) return realAck.apply(this, args)
      dropped += 1
    }
    await dispatch(retired, 'object-overlay')
    expect(dropped, 'anti-void: the acknowledgement was dropped').toBe(1)
    expect(objectsOf(current).o1?.description, 'control: b-paul-1 written into the head').toBe('Paul')
    // Paul's second late write: the pass ledgers [b-paul-1, b-paul-2] and its
    // candidate, then dies before writing the head.
    write(retired, 'b-paul-2', (entities) => { entities.o1!.name = 'Paul 2' })
    const realTx = internal.transactionOnly
    let crashed = 0
    internal.transactionOnly = async function (...args) {
      const committed = await realTx.apply(this, args)
      if (!crashed) {
        crashed += 1
        throw new Error('crash after the ledger commit')
      }
      return committed
    }
    await dispatch(retired, 'object-overlay').catch(() => undefined)
    internal.transactionOnly = realTx
    expect(crashed, 'anti-void: the pass died after its ledger').toBe(1)
    expect(objectsOf(current).o1?.name, 'control: b-paul-2 was not written').toBe('Before')
    const candidate = (await database.pool.query<{ ids: string[] }>(
      `SELECT forward_base_candidate_batch_ids AS ids FROM read_model_overlay_segments
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [WS.landscapeId, WS.versionId, retired.documentId],
    )).rows[0]
    expect(candidate?.ids, 'control: the candidate of the pass that died').toHaveLength(1)
    expect(await ackOf('b-paul-2'), 'control: b-paul-2 ledgered, never written').toBe('forwarding')
    // The current head's pass settles b-paul-1 only: b-paul-2 is not in it.
    await dispatch(current, 'object-overlay')
    expect(await ackOf('b-paul-1')).toBe('forwarded')
    expect(await ackOf('b-paul-2')).toBe('forwarding')
    // The retired head's rerun must still carry b-paul-2.
    await dispatch(retired, 'object-overlay')
    expect(objectsOf(current).o1?.name).toBe('Paul 2')
    await dispatch(current, 'object-overlay')
    expect(await served('o1')).toMatchObject({ name: 'Paul 2' })
    expect(await ackOf('b-paul-2')).toBe('forwarded')
  })

  const conflicts = async () => (await database.pool.query<{ entity_id: string; conflict_paths: string[] }>(
    `SELECT entity_id, conflict_paths FROM read_model_overlay_conflicts
      WHERE landscape_id = $1 AND version_id = $2 ORDER BY entity_id, created_at`,
    [WS.landscapeId, WS.versionId],
  )).rows
  type Hooks = {
    acknowledgeOnly(...args: unknown[]): Promise<void>
    transactionOnly(...args: unknown[]): Promise<boolean>
  }
  /** The next `acknowledgeOnly` is dropped (a crash after the flush). */
  const dropNextAck = () => {
    const internal = projector as unknown as Hooks
    const real = internal.acknowledgeOnly
    const state = { dropped: 0 }
    internal.acknowledgeOnly = async function (...args) {
      if (state.dropped) return real.apply(this, args)
      state.dropped += 1
    }
    return state
  }
  /** The next ledger transaction commits, then the pass dies. */
  const crashAfterNextLedger = () => {
    const internal = projector as unknown as Hooks
    const real = internal.transactionOnly
    const state = { crashed: 0, restore: () => { internal.transactionOnly = real } }
    internal.transactionOnly = async function (...args) {
      const committed = await real.apply(this, args)
      if (!state.crashed) {
        state.crashed += 1
        throw new Error('crash after the ledger commit')
      }
      return committed
    }
    return state
  }
  const o2: Entity = { ...clone(OBJECT), id: 'o2', name: 'Two' }

  it('a candidate whose forward never wrote the head is not promoted by the NEXT pass\'s ledger: a degenerate republish that lacks its entity does not make it read as carried', async () => {
    const { retired, current } = await rotated({ o1: clone(OBJECT), o2: clone(o2) })
    write(retired, 'b-paul-1', (entities) => { entities.o1!.description = 'Paul' })
    const crash = crashAfterNextLedger()
    await dispatch(retired, 'object-overlay').catch(() => undefined)
    crash.restore()
    expect(crash.crashed, 'anti-void: the pass died after its ledger').toBe(1)
    expect(objectsOf(current).o1, 'control: the head was not written').toBeUndefined()
    // A degenerate peer republishes the retired head WITHOUT o1, with an o2 edit.
    write(retired, 'b-paul-2', (entities) => {
      delete entities.o1
      entities.o2!.name = 'Two, Paul'
    })
    await dispatch(retired, 'object-overlay')
    await dispatch(current, 'object-overlay')
    expect(objectsOf(current).o2?.name, 'control: the o2 edit was forwarded').toBe('Two, Paul')
    expect(objectsOf(current).o1, 'control: o1 never reached the head').toBeUndefined()
    // A healthy peer writes o1 back as Paul had it, with one more field.
    write(retired, 'b-paul-3', (entities) => { entities.o1 = { ...clone(OBJECT), description: 'Paul', type: 'container' } })
    await dispatch(retired, 'object-overlay')
    expect(objectsOf(current).o1).toMatchObject({ description: 'Paul', type: 'container' })
    expect(await conflicts()).toEqual([])
  })

  it('a candidate recorded by a DEGENERATE pass (its acknowledgement lost) keeps the base of the entities that pass did not carry', async () => {
    const { retired, current } = await rotated({ o1: clone(OBJECT), o2: clone(o2) })
    write(retired, 'b-paul-1', (entities) => { entities.o1!.description = 'Paul' })
    await dispatch(retired, 'object-overlay')
    await dispatch(current, 'object-overlay')
    expect(objectsOf(current).o1?.description, 'control: forwarded').toBe('Paul')
    write(current, 'b-marie', (entities) => { entities.o1!.description = 'D0' })
    await dispatch(current, 'object-overlay')
    // Degenerate republish without o1, its acknowledgement lost.
    write(retired, 'b-paul-2', (entities) => {
      delete entities.o1
      entities.o2!.name = 'Two, Paul'
    })
    const drop = dropNextAck()
    await dispatch(retired, 'object-overlay')
    expect(drop.dropped, 'anti-void: the acknowledgement was dropped').toBe(1)
    await dispatch(current, 'object-overlay')
    expect(objectsOf(current).o2?.name, 'control: the o2 edit was forwarded').toBe('Two, Paul')
    // Healthy rewrite of o1, as Paul had it, plus a new field.
    write(retired, 'b-paul-3', (entities) => { entities.o1 = { ...clone(OBJECT), description: 'Paul', type: 'container' } })
    await dispatch(retired, 'object-overlay')
    await dispatch(current, 'object-overlay')
    expect(objectsOf(current).o1).toMatchObject({ description: 'D0', type: 'container' })
    expect(await conflicts()).toEqual([])
  })

  it.each([
    ['acknowledged', false],
    ['its acknowledgement lost', true],
  ] as const)('a conflict the current value won is carried into the base (forward %s): once the user resets that field, the next late write does not bring the loser back', async (_label, lose) => {
    const { retired, current } = await rotated()
    write(current, 'b-marie-1', (entities) => { entities.o1 = { ...clone(OBJECT), description: 'Marie' } })
    await dispatch(current, 'object-overlay')
    // Paul's stale edit of the same field: a conflict the current value wins.
    write(retired, 'b-paul-1', (entities) => { entities.o1!.description = 'Paul' })
    const drop = lose ? dropNextAck() : { dropped: 0 }
    await dispatch(retired, 'object-overlay')
    expect(drop.dropped, 'anti-void').toBe(lose ? 1 : 0)
    await dispatch(current, 'object-overlay')
    expect(await ackOf('b-paul-1'), 'control: settled as a conflict').toBe('conflict')
    expect((await conflicts()).map((row) => row.entity_id), 'control: one conflict').toEqual(['o1'])
    expect(objectsOf(current).o1?.description, 'control: the current value won').toBe('Marie')
    // Marie puts the field back to its base value; Paul edits another field.
    write(current, 'b-marie-2', (entities) => { entities.o1!.description = 'D0' })
    await dispatch(current, 'object-overlay')
    write(retired, 'b-paul-2', (entities) => { entities.o1!.type = 'container' })
    await dispatch(retired, 'object-overlay')
    await dispatch(current, 'object-overlay')
    expect(objectsOf(current).o1).toMatchObject({ description: 'D0', type: 'container' })
    expect(await served('o1')).toMatchObject({ description: 'D0', type: 'container' })
  })

  it('a candidate whose pass id was settled through a CHAINED rotation (the head it wrote retired before its own pass) is promoted', async () => {
    const { retired, current, meta } = await rotated()
    write(retired, 'b-paul-1', (entities) => { entities.o1!.description = 'Paul' })
    const drop = dropNextAck()
    await dispatch(retired, 'object-overlay')
    expect(drop.dropped, 'anti-void: the acknowledgement was dropped').toBe(1)
    const candidateIds = (await database.pool.query<{ ids: string[] }>(
      `SELECT forward_base_candidate_batch_ids AS ids FROM read_model_overlay_segments
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [WS.landscapeId, WS.versionId, retired.documentId],
    )).rows[0]!.ids
    expect(candidateIds, 'control: one candidate id').toHaveLength(1)
    // The head the forward wrote rotates out before its own pass.
    const next = repo.create<Head>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    await register(next, 'object-overlay')
    meta.change((doc) => {
      doc.editsObjectShardUrls.push(next.url)
      doc.editsObjectShardUrl = next.url
    })
    await dispatch(meta, 'model-meta')
    await dispatch(next, 'object-overlay')
    await dispatch(current, 'object-overlay')
    await dispatch(next, 'object-overlay')
    const settled = await ackOf(candidateIds[0]!)
    expect(['forwarded', 'conflict'], `control: settled through the chain (${settled})`).toContain(settled)
    // Marie puts the field back to its base value in the newest head.
    write(next, 'b-marie', (entities) => { entities.o1 = { ...clone(entities.o1 ?? OBJECT), description: 'D0' } })
    await dispatch(next, 'object-overlay')
    // Paul's next late write on the first head, another field.
    write(retired, 'b-paul-2', (entities) => { entities.o1!.name = 'Paul 2' })
    await dispatch(retired, 'object-overlay')
    await dispatch(next, 'object-overlay')
    expect(objectsOf(next).o1).toMatchObject({ description: 'D0', name: 'Paul 2' })
  })

  const inFlight = async () => (await database.pool.query<{ batch_id: string }>(
    `SELECT batch_id FROM read_model_overlay_batch_acks
      WHERE landscape_id = $1 AND version_id = $2 AND status IN ('forwarding', 'forwarding_conflict')
      ORDER BY batch_id`,
    [WS.landscapeId, WS.versionId],
  )).rows.map((row) => row.batch_id)
  const legacyRows = async (documentId: string) => (await database.pool.query<{ batch_id: string; status: string }>(
    `SELECT batch_id, status FROM read_model_overlay_batch_acks
      WHERE landscape_id = $1 AND version_id = $2 AND batch_id LIKE $3 ORDER BY batch_id`,
    [WS.landscapeId, WS.versionId, `legacy-%-${documentId}-%`],
  )).rows

  it('B1, CONNECTIONS: a protocol-v1 connection head whose pass died after its ledger leaves nothing in flight once a later pass forwards', async () => {
    await upsertObjects(database.pool, WS, null, [
      { id: 'a', name: 'A', type: 'system' }, { id: 'b', name: 'B', type: 'system' },
    ] as never)
    const LINK: Entity = { id: 'k1', fromId: 'a', toId: 'b', label: 'Before', technology: 'T0' }
    const retired = repo.create<Head>({ connections: { k1: clone(LINK) }, writeHeadVersion: 2, writeBatchIds: [] })
    const current = repo.create<Head>({ connections: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Meta>({
      groups: {}, editsObjectShardUrls: [], editsObjectShardUrl: '', deletedObjectIds: [],
      editsConnectionShardUrls: [retired.url], editsConnectionShardUrl: retired.url, deletedConnectionIds: [],
    })
    await register(meta, 'model-meta')
    await register(retired, 'connection-overlay')
    await register(current, 'connection-overlay')
    await dispatch(meta, 'model-meta')
    await dispatch(retired, 'connection-overlay')
    meta.change((doc) => {
      (doc.editsConnectionShardUrls as string[]).push(current.url)
      doc.editsConnectionShardUrl = current.url
    })
    await dispatch(meta, 'model-meta')
    await dispatch(current, 'connection-overlay')
    // A v1 client's late write; its pass dies after the ledger.
    retired.change((doc) => { doc.connections!.k1!.technology = 'Paul' })
    const crash = crashAfterNextLedger()
    await dispatch(retired, 'connection-overlay').catch(() => undefined)
    crash.restore()
    expect(crash.crashed, 'anti-void: the pass died after its ledger').toBe(1)
    expect(await inFlight(), 'control: the dead pass left its legacy id in flight').toEqual([
      expect.stringMatching(new RegExp(`^legacy-connection-${retired.documentId}-`)),
    ])
    // The next v1 write, at a later revision, under another legacy id.
    retired.change((doc) => { doc.connections!.k1!.label = 'Paul 2' })
    await dispatch(retired, 'connection-overlay')
    await dispatch(current, 'connection-overlay')
    expect(current.doc()!.connections?.k1).toMatchObject({ technology: 'Paul', label: 'Paul 2' })
    expect(await inFlight(), 'every batch settled').toEqual([])
  })

  it('B1: a protocol-v1 pass that records a CONFLICT keeps its own legacy id ledgered — it settles as `conflict`, not as a fresh `projected` row', async () => {
    const { retired, current } = await rotated(undefined, [])
    write(current, 'b-marie-1', (entities) => { entities.o1 = { ...clone(OBJECT), description: 'Marie' } })
    await dispatch(current, 'object-overlay')
    write(retired, null, (entities) => { entities.o1!.description = 'Paul' })
    await dispatch(retired, 'object-overlay')
    expect(await legacyRows(retired.documentId), 'control: ledgered as a conflict in flight').toEqual([
      expect.objectContaining({ status: 'forwarding_conflict' }),
    ])
    await dispatch(current, 'object-overlay')
    expect((await legacyRows(retired.documentId)).map((row) => row.status)).toEqual(['conflict'])
    expect(await inFlight()).toEqual([])
  })

  /** A pass of `handle` at the revision it is ALREADY owed (a rerun). */
  async function rerun(handle: DocHandle<Head>, kind: Kind): Promise<void> {
    const internal = projector as unknown as {
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }
    await internal.project(descriptorOf(handle as DocHandle<unknown>, kind), handle as DocHandle<unknown>)
  }

  it('protocol v1, a lost acknowledgement, then a DEGENERATE republish: the landed candidate (its legacy id `forwarded`) is still the base the next forward keeps', async () => {
    const { retired, current } = await rotated({ o1: clone(OBJECT), o2: clone(o2) }, [])
    write(retired, null, (entities) => { entities.o1!.description = 'Paul' })
    const drop = dropNextAck()
    await dispatch(retired, 'object-overlay')
    expect(drop.dropped, 'anti-void: the acknowledgement was dropped').toBe(1)
    await dispatch(current, 'object-overlay')
    expect((await legacyRows(retired.documentId)).map((row) => row.status), 'control: the legacy id landed').toEqual(['forwarded'])
    write(current, 'b-marie', (entities) => { entities.o1!.description = 'D0' })
    await dispatch(current, 'object-overlay')
    // A degenerate v1 peer republishes without o1, with an o2 edit.
    write(retired, null, (entities) => {
      delete entities.o1
      entities.o2!.name = 'Two, Paul'
    })
    await dispatch(retired, 'object-overlay')
    await dispatch(current, 'object-overlay')
    expect(objectsOf(current).o2?.name, 'control: forwarded').toBe('Two, Paul')
    // A healthy v1 peer writes o1 back as Paul had it, plus one field.
    write(retired, null, (entities) => { entities.o1 = { ...clone(OBJECT), description: 'Paul', type: 'container' } })
    await dispatch(retired, 'object-overlay')
    expect(objectsOf(current).o1).toMatchObject({ description: 'D0', type: 'container' })
    expect(await conflicts()).toEqual([])
  })

  it('protocol v1, a pass that died after its ledger RERUN at the same revision: its own legacy id is not released, and settles as the conflict it recorded', async () => {
    const { retired, current } = await rotated(undefined, [])
    write(current, 'b-marie-1', (entities) => { entities.o1 = { ...clone(OBJECT), description: 'Marie' } })
    await dispatch(current, 'object-overlay')
    write(retired, null, (entities) => { entities.o1!.description = 'Paul' })
    const crash = crashAfterNextLedger()
    await dispatch(retired, 'object-overlay').catch(() => undefined)
    crash.restore()
    expect(crash.crashed, 'anti-void: the pass died after its ledger').toBe(1)
    const before = await legacyRows(retired.documentId)
    expect(before.map((row) => row.status), 'control: in flight, a conflict').toEqual(['forwarding_conflict'])
    await rerun(retired, 'object-overlay')
    expect(await legacyRows(retired.documentId), 'the same legacy id, still ledgered').toEqual(before)
    await dispatch(current, 'object-overlay')
    expect((await legacyRows(retired.documentId)).map((row) => row.status)).toEqual(['conflict'])
    expect(await inFlight()).toEqual([])
  })

  it('B1 release, a dead protocol-v1 pass whose ledger recorded a CONFLICT: its `forwarding_conflict` row is released by the next pass too', async () => {
    const { retired, current } = await rotated(undefined, [])
    write(current, 'b-marie-1', (entities) => { entities.o1 = { ...clone(OBJECT), description: 'Marie' } })
    await dispatch(current, 'object-overlay')
    write(retired, null, (entities) => { entities.o1!.description = 'Paul' })
    const crash = crashAfterNextLedger()
    await dispatch(retired, 'object-overlay').catch(() => undefined)
    crash.restore()
    expect(crash.crashed, 'anti-void: the pass died after its ledger').toBe(1)
    expect((await legacyRows(retired.documentId)).map((row) => row.status), 'control: a conflict in flight').toEqual(['forwarding_conflict'])
    write(retired, null, (entities) => { entities.o1!.name = 'Paul 2' })
    await dispatch(retired, 'object-overlay')
    await dispatch(current, 'object-overlay')
    expect(objectsOf(current).o1?.name, 'control: the next write was forwarded').toBe('Paul 2')
    expect(await inFlight(), 'every batch settled').toEqual([])
  })

  it('B1 release, negative witness: another VERSION of the same landscape keeps its in-flight legacy row', async () => {
    const sibling = { landscapeId: WS.landscapeId, versionId: 'v2' }
    for (const key of [WS, sibling]) {
      await database.pool.query(
        `INSERT INTO read_model_overlay_segments (landscape_id, version_id, collection, document_id, segment_url,
           forward_base_candidate_revision, forward_base_candidate_batch_ids)
         VALUES ($1, $2, 'object', 'docA', 'automerge:docA', 1, ARRAY['legacy-object-docA-1'])`,
        [key.landscapeId, key.versionId],
      )
      await acknowledgeOverlayBatches(database.pool, key, 'object', 'doc-current', ['legacy-object-docA-1'], 'forwarding', 1, 0)
    }
    await releaseSupersededLegacyBatches(database.pool, WS, 'object', 'docA', 2, 'legacy-object-docA-2')
    const rows = (await database.pool.query<{ version_id: string; batch_id: string }>(
      `SELECT version_id, batch_id FROM read_model_overlay_batch_acks WHERE landscape_id = $1 ORDER BY version_id`,
      [WS.landscapeId],
    )).rows.map((row) => `${row.version_id}:${row.batch_id}`)
    expect(rows).toEqual(['v2:legacy-object-docA-1'])
  })

  it('an entity skipped as tombstoned is not carried: once its deletion is undone, the next late write still carries the edit made while it was deleted', async () => {
    const { retired, current, meta } = await rotated()
    meta.change((doc) => { doc.deletedObjectIds.push('o1') })
    await dispatch(meta, 'model-meta')
    // Paul edits o1 while it is deleted: skipped, not forwarded.
    write(retired, 'b-paul-1', (entities) => { entities.o1!.description = 'Paul' })
    await dispatch(retired, 'object-overlay')
    await dispatch(current, 'object-overlay')
    expect(await ackOf('b-paul-1'), 'control: the pass went through the forward').toBe('forwarded')
    expect(objectsOf(current).o1, 'control: nothing tombstoned was written').toBeUndefined()
    // The deletion is undone.
    meta.change((doc) => { doc.deletedObjectIds.splice(doc.deletedObjectIds.indexOf('o1'), 1) })
    await dispatch(meta, 'model-meta')
    // Paul's next late write, on another field of the same entity.
    write(retired, 'b-paul-2', (entities) => { entities.o1!.name = 'Paul 2' })
    await dispatch(retired, 'object-overlay')
    expect(objectsOf(current).o1).toMatchObject({ description: 'Paul', name: 'Paul 2' })
  })
})
