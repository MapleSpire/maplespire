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
 * The executing QA lens on `forwardHistoricalOverlay`: edits, deletions and
 * rotations landing at each of its awaits, and the tests that kill the mutants
 * `staticDeltaProjector.forwardLiveHead.integration.test.ts` let through.
 *
 * Real Automerge repo, the projector's own dispatch, real PostgreSQL (so the
 * merge base makes its jsonb round trip); skips without TEST_DATABASE_URL.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Repo, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { writeStaticBaselineEntities } from './staticBaselineStore.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { upsertObjects } from './projector.js'
import { roObject } from './queries.js'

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

/** Keys whose jsonb order (by length, then bytes) is not their Automerge
 * order, in the entity and inside an array of records. */
const ENTITY: Entity = {
  id: 'o1', name: 'Before', type: 'system', description: 'D0',
  tags: [{ value: 'Tag', color: '#111', groupId: 'g' }],
}
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

describe.skipIf(!CONNECTION)('QA lens: a historical forward merges against the LIVE current head (Automerge → Postgres)', () => {
  let database: IsolatedSchemaDb
  let repo: Repo
  let projector: StaticDeltaProjector
  let serial = 0
  let WS = { landscapeId: 'ls-qaf-0', versionId: 'v1' }
  /** Runs once, right AFTER the first statement matching `at` succeeded. */
  let hook: { at: RegExp; run: () => void | Promise<void>; fired: number } | undefined

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_forward_qa')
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

  const hooked = async (sql: unknown, answer: Promise<unknown>) => {
    const result = await answer
    if (hook && !hook.fired && typeof sql === 'string' && hook.at.test(sql)) {
      hook.fired += 1
      await hook.run()
    }
    return result
  }

  beforeEach(async () => {
    serial += 1
    hook = undefined
    WS = { landscapeId: `ls-qaf-${serial}`, versionId: 'v1' }
    repo = new Repo({ network: [] })
    const pool = new Proxy(database.pool, {
      get(target, property) {
        if (property === 'query') {
          return (sql: unknown, params?: unknown[]) => hooked(sql, target.query(sql as string, params))
        }
        if (property === 'connect') {
          return async () => {
            const client = await target.connect()
            return new Proxy(client, {
              get(inner, key) {
                if (key === 'query') {
                  return (sql: unknown, params?: unknown[]) => hooked(sql, inner.query(sql as string, params))
                }
                const value = Reflect.get(inner, key, inner) as unknown
                return typeof value === 'function' ? value.bind(inner) : value
              },
            })
          }
        }
        const value = Reflect.get(target, property, target) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    projector = new StaticDeltaProjector(repo, pool)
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
  const conflicts = async () => (await database.pool.query<Record<string, unknown>>(
    `SELECT entity_id, conflict_paths, current_value->>'name' AS current_name, historical_value->>'name' AS late_name,
            forwarded_value->>'name' AS forwarded_name, current_document_id
       FROM read_model_overlay_conflicts WHERE landscape_id = $1 AND version_id = $2 ORDER BY entity_id`,
    [WS.landscapeId, WS.versionId],
  )).rows
  const ackOf = async (batchId: string) => (await database.pool.query<{ status: string }>(
    `SELECT status FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2 AND batch_id = $3`,
    [WS.landscapeId, WS.versionId, batchId],
  )).rows[0]?.status
  const served = async (id = 'o1') => await roObject(database.pool, WS, id) as Entity | undefined

  /**
   * The state a rotation leaves: `retired` was the head, its entities written
   * there and PROJECTED by its own pass (its snapshot is the forward's merge
   * base), then `current` became the head and was projected empty.
   */
  async function rotated(entities: Record<string, Entity> = { o1: ENTITY }) {
    const retired = repo.create<Head>({ objects: clone(entities), writeHeadVersion: 2, writeBatchIds: ['b-first'] })
    const current = repo.create<Head>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Meta>({
      groups: {}, editsObjectShardUrls: [retired.url], editsObjectShardUrl: retired.url, deletedObjectIds: [],
    })
    await register(meta, 'model-meta')
    await register(retired, 'object-overlay')
    await register(current, 'object-overlay')
    await dispatch(meta, 'model-meta')
    await dispatch(retired, 'object-overlay')
    expect((await served())?.name, 'control: the retired head was projected').toBe(entities.o1!.name)
    meta.change((doc) => {
      doc.editsObjectShardUrls.push(current.url)
      doc.editsObjectShardUrl = current.url
    })
    await dispatch(meta, 'model-meta')
    await dispatch(current, 'object-overlay')
    return { retired, current, meta }
  }
  const write = (handle: DocHandle<Head>, batchId: string | null, change: (objects: Record<string, Entity>) => void) => {
    handle.change((doc) => {
      change(doc.objects!)
      if (batchId) doc.writeBatchIds.push(batchId)
    })
  }


  // ---- QA scenarios ----
  type Internal = {
    resolveDocumentHandle(id: string): Promise<DocHandle<unknown>>
    transactionOnly(...args: unknown[]): Promise<boolean>
    acknowledgeOnly(...args: unknown[]): Promise<void>
    project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
  }
  const inner = () => projector as unknown as Internal
  const settle = async (...heads: DocHandle<Head>[]) => { for (const head of heads) await dispatch(head, 'object-overlay') }
  const openRows = async () => (await database.pool.query<{ entity_id: string; conflict_paths: string[]; c: Entity | null; h: Entity | null; f: Entity | null; d: string }>(
    `SELECT entity_id, conflict_paths, current_value c, historical_value h, forwarded_value f, current_document_id d
       FROM read_model_overlay_conflicts WHERE landscape_id=$1 AND version_id=$2 ORDER BY created_at, entity_id`,
    [WS.landscapeId, WS.versionId])).rows
  const ACK = /INSERT INTO read_model_overlay_batch_acks/

  // S1
  it('S1a head holds a newer folded name, stale copy: head kept, recorded (edit landing at the ledger await)', async () => {
    const { retired, current } = await rotated()
    const folded = { ...clone(ENTITY), id: 'o2', name: 'Folded' }
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'c', [{ entityId: 'o2', data: folded }])
    write(retired, 'b-paul', (o) => { o.o2 = { ...clone(ENTITY), id: 'o2', technology: 'Paul' } })
    hook = { at: ACK, fired: 0, run: () => write(current, 'b-marie', (o) => { o.o2 = { ...clone(folded), description: 'Marie' } }) }
    await dispatch(retired, 'object-overlay')
    expect(hook.fired).toBe(1)
    expect(current.doc()!.objects!.o2).toEqual({ ...folded, description: 'Marie' })
    expect((await openRows()).map((r) => r.entity_id)).toEqual(['o2'])
    expect(await ackOf('b-paul')).toBe('forwarding_conflict')
  })
  // S3
  it('S3 deletion undone mid-forward; entity held by the baseline only: newer folded field kept', async () => {
    const { retired, current, meta } = await rotated()
    const folded = { ...clone(ENTITY), description: 'Folded' }
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'c', [{ entityId: 'o1', data: folded }])
    meta.change((d) => { d.editsObjectShardUrls.splice(0, 1); d.deletedObjectIds.push('o1') })
    await dispatch(meta, 'model-meta')
    write(retired, 'b-paul', (o) => { o.o1!.name = 'Paul' })
    hook = { at: ACK, fired: 0, run: () => { meta.change((d) => { d.deletedObjectIds.splice(0, 1) }) } }
    await dispatch(retired, 'object-overlay')
    expect(hook.fired).toBe(1)
    expect(current.doc()!.objects!.o1).toMatchObject({ name: 'Paul', description: 'Folded' })
  })

  // S10
  const points: [string, RegExp][] = [
    ['retirement read', /FROM read_model_ordinary_head_retirements/],
    ['pending batches', /FROM read_model_overlay_batch_acks/],
    // the base read (`overlaySegmentForwardBase`) also selects the
    // advanced forward base.
    ['segment base', /SELECT last_projected_snapshot,\s+CASE WHEN \(forward_base_candidate IS NOT NULL/],
    ['ledger', ACK],
    ['final ack', /UPDATE read_model_static_document_queue/],
  ]
  it.each(points)('S10 deletion in ModelMeta landing at: %s', async (_, at) => {
    const { retired, current, meta } = await rotated()
    write(current, 'b-marie', (o) => { o.o1 = { ...clone(ENTITY), name: 'Marie' } })
    write(retired, 'b-paul', (o) => { o.o1!.description = 'Paul' })
    hook = { at, fired: 0, run: () => { meta.change((d) => { d.deletedObjectIds.push('o1') }) } }
    await dispatch(retired, 'object-overlay')
    expect(hook.fired).toBe(1)
    expect(meta.doc()!.deletedObjectIds).toEqual(['o1'])
    await dispatch(meta, 'model-meta'); await settle(current)
    expect(await served()).toBeUndefined()
  })

  // S7
  it.each(points.flatMap(([n, at]) => (['other', 'same'] as const).map((f) => [n, f, at] as const)))(
    'S7 first head edit landing at: %s, %s field', async (_, field, at) => {
      const { retired, current } = await rotated()
      write(retired, 'b-paul', (o) => { o.o1![field === 'other' ? 'description' : 'name'] = 'Paul' })
      hook = { at, fired: 0, run: () => write(current, 'b-marie', (o) => {
        if (o.o1) o.o1.name = 'Marie'; else o.o1 = { ...clone(ENTITY), name: 'Marie' } }) }
      await dispatch(retired, 'object-overlay')
      expect(hook.fired).toBe(1)
      hook = undefined
      await settle(current)
      expect((await served())?.name).toBe('Marie')
      if (field === 'other') expect((await served())?.description).toBe('Paul')
      else if (_ !== 'final ack') expect((await openRows()).map((r) => r.conflict_paths)).toEqual([['name']])
    })
  it.each([1, 2, 3, 4])('S7 head edit landing after handle resolution #%i of the pass', async (n) => {
    const { retired, current } = await rotated()
    write(retired, 'b-paul', (o) => { o.o1!.name = 'Paul'; o.o1!.description = 'Paul' })
    const real = inner().resolveDocumentHandle.bind(projector)
    let calls = 0; let landed = false
    inner().resolveDocumentHandle = async (...args) => {
      const handle = await real(...args)
      calls += 1
      if (calls === n) { landed = true; write(current, 'b-marie', (o) => { o.o1 = { ...clone(ENTITY), name: 'Marie' } }) }
      return handle
    }
    await dispatch(retired, 'object-overlay')
    inner().resolveDocumentHandle = real
    expect(landed, 'anti-void: that resolution happened').toBe(true)
    await settle(current)
    expect(await served()).toMatchObject({ name: 'Marie', description: 'Paul' })
    expect((await openRows()).map((r) => r.conflict_paths)).toEqual([['name']])
  })
  it('S7 head edit landing during the flush of the head', async () => {
    const { retired, current } = await rotated()
    write(retired, 'b-paul', (o) => { o.o1!.description = 'Paul' })
    const real = repo.flush.bind(repo); let landed = 0
    repo.flush = async (ids) => { await real(ids); if (current.doc()!.objects!.o1 && !landed++) write(current, 'b-marie', (o) => { o.o1!.name = 'Marie' }) }
    await dispatch(retired, 'object-overlay')
    expect(landed).toBeGreaterThan(0)
    await settle(current)
    expect(await served()).toMatchObject({ name: 'Marie', description: 'Paul' })
  })

  // S6
  async function twoRetired() {
    const first = await rotated()
    write(first.current, 'b-mid', (o) => { o.o1 = { ...clone(ENTITY), technology: 'Mid' } })
    await settle(first.current)
    const head = repo.create<Head>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    await register(head, 'object-overlay')
    first.meta.change((d) => { d.editsObjectShardUrls.push(head.url); d.editsObjectShardUrl = head.url })
    await dispatch(first.meta, 'model-meta'); await settle(head)
    return { r1: first.retired, r2: first.current, head, meta: first.meta }
  }
  it.each(['different', 'same', 'same+marie'] as const)('S6 two retired heads forward concurrently: %s field', async (mode) => {
    const { r1, r2, head } = await twoRetired()
    write(r1, 'b-paul', (o) => { o.o1![mode === 'different' ? 'description' : 'name'] = 'Paul' })
    write(r2, 'b-zoe', (o) => { o.o1!.name = 'Zoe' })
    if (mode === 'same+marie') hook = { at: ACK, fired: 0, run: () => write(head, 'b-marie', (o) => { o.o1 = { ...clone(ENTITY), technology: 'Mid', name: 'Marie' } }) }
    await Promise.all([dispatch(r1, 'object-overlay'), dispatch(r2, 'object-overlay')])
    await settle(head)
    const row = await served(); const open = await openRows()
    expect(row?.technology).toBe('Mid')
    if (mode === 'different') { expect(row).toMatchObject({ name: 'Zoe', description: 'Paul' }); expect(open).toEqual([]) }
    else if (mode === 'same') { expect(['Paul', 'Zoe']).toContain(row?.name); expect(open.map((r) => r.conflict_paths)).toEqual([['name']]); expect(open[0]!.h!.name).toBe(row?.name === 'Paul' ? 'Zoe' : 'Paul') }
    else { expect(row?.name).toBe('Marie'); expect(open.map((r) => r.h!.name).sort()).toEqual(['Paul', 'Zoe']) }
  })

  // S8
  async function rotateTo(meta: DocHandle<Meta>) {
    const next = repo.create<Head>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    await register(next, 'object-overlay')
    return { next, go: () => { meta.change((d) => { d.editsObjectShardUrls.push(next.url); d.editsObjectShardUrl = next.url }) } }
  }
  it('S8c after a moved head the pass is triggered again by itself', async () => {
    const { retired, current, meta } = await rotated()
    const { next, go } = await rotateTo(meta)
    write(retired, 'b-paul', (o) => { o.o1!.description = 'Paul' })
    hook = { at: ACK, fired: 0, run: go }
    await dispatch(retired, 'object-overlay')
    await dispatch(meta, 'model-meta')
    await expect.poll(() => next.doc()!.objects!.o1?.description, { timeout: 6000 }).toBe('Paul')
    expect(current.doc()!.objects).toEqual({})
  })

  // S5
  it('S5a conflicts on new paths in successive rounds are all recorded', async () => {
    const { retired, current } = await rotated()
    write(retired, 'b-paul', (o) => { Object.assign(o.o1!, { name: 'Paul', description: 'Paul', type: 'person' }) })
    const round = (fields: Record<string, string>, then?: () => void) => ({ at: ACK, fired: 0, run: () => {
      write(current, 'b-m' + Object.keys(fields)[0], (o) => { if (!o.o1) o.o1 = clone(ENTITY); Object.assign(o.o1, fields) }); then?.() } })
    let rounds = 0
    hook = round({ name: 'M1' }, () => { rounds++; hook = round({ description: 'M2' }, () => { rounds++; hook = round({ type: 'container' }, () => { rounds++ }) }) })
    await dispatch(retired, 'object-overlay')
    expect(rounds).toBe(3)
    await settle(current)
    expect(await served()).toMatchObject({ name: 'M1', description: 'M2', type: 'container' })
    const rows = await openRows()
    expect(rows.map((r) => [...r.conflict_paths].sort())).toEqual([['description', 'name', 'type']])
    expect(await ackOf('b-paul')).toBe('conflict')
    expect(rows[0]!.c).toMatchObject({ name: 'M1', description: 'M2', type: 'container' })
  })
  it('S5b two entities conflicting in two rounds: both rows', async () => {
    const { retired, current } = await rotated({ o1: ENTITY, o2: { ...clone(ENTITY), id: 'o2' } })
    write(retired, 'b-paul', (o) => { o.o1!.name = 'Paul'; o.o2!.name = 'Paul' })
    hook = { at: ACK, fired: 0, run: () => {
      write(current, 'b-m1', (o) => { o.o1 = { ...clone(ENTITY), name: 'M1' } })
      hook = { at: ACK, fired: 0, run: () => write(current, 'b-m2', (o) => { o.o2 = { ...clone(ENTITY), id: 'o2', name: 'M2' } }) }
    } }
    await dispatch(retired, 'object-overlay'); await settle(current)
    expect([(await served('o1'))?.name, (await served('o2'))?.name]).toEqual(['M1', 'M2'])
    expect((await openRows()).map((r) => r.entity_id).sort()).toEqual(['o1', 'o2'])
  })

  // S11
  it.each(['absent', 'present'])('S11a nested conflict in the retired head, entity %s from the current head', async (where) => {
    const { retired, current } = await rotated()
    if (where === 'present') write(current, 'b-marie', (o) => { o.o1 = { ...clone(ENTITY), type: 'container' } })
    const peer = repo.clone(retired)
    write(retired, 'b-paul', (o) => { o.o1!.name = 'Paul'; o.o1!.description = 'Paul' })
    write(peer, 'b-zoe', (o) => { o.o1!.name = 'Zoe' })
    retired.merge(peer)
    await dispatch(retired, 'object-overlay'); await settle(current)
    expect(await served()).toMatchObject({ description: 'Paul', type: where === 'present' ? 'container' : 'system' })
    const rows = await openRows()
    expect(rows.map((r) => r.conflict_paths)).toEqual([['name']])
    const text = JSON.stringify(rows[0]!.h); expect(text).toContain('Paul'); expect(text).toContain('Zoe')
  })

  // S13
  it('S13a refused ledger: nothing written, owed, the replay settles it', async () => {
    const { retired, current } = await rotated()
    write(retired, 'b-paul', (o) => { o.o1!.description = 'Paul' })
    const real = inner().transactionOnly.bind(projector); let refused = 0
    inner().transactionOnly = async (...a) => (refused++ ? real(...a) : false)
    await dispatch(retired, 'object-overlay')
    expect(refused).toBeGreaterThan(0)
    expect([current.doc()!.objects, await isOwed(retired)]).toEqual([{}, true])
    await settle(retired, current)
    expect((await served())?.description).toBe('Paul')
  })
  it.each(['before', 'after'])('S13b failure between change and ack, Marie edits %s the replay\'s head pass', async (when) => {
    const { retired, current } = await rotated()
    write(retired, 'b-paul', (o) => { o.o1!.description = 'Paul' })
    const real = inner().acknowledgeOnly.bind(projector); let failed = 0
    inner().acknowledgeOnly = async (...a) => { if (!failed++) throw new Error('injected'); return real(...a) }
    await dispatch(retired, 'object-overlay').catch(() => undefined)
    expect(failed).toBeGreaterThan(0)
    expect(await isOwed(retired)).toBe(true)
    if (when === 'after') await settle(current)
    write(current, 'b-marie', (o) => { o.o1!.description = 'Marie' })
    await settle(retired, current)
    expect((await served())?.description).toBe('Marie')
    expect(await isOwed(retired)).toBe(false)
  })

  // ---- QA: killers of the battery's survivors ----
  it('K1 an entity the head lacks is merged over the NEWER value another listed segment holds (M3, M12)', async () => {
    const { r1, head } = await twoRetired()
    write(r1, 'b-paul', (o) => { o.o1!.description = 'Paul' })
    await dispatch(r1, 'object-overlay')
    expect(head.doc()!.objects!.o1).toEqual({ ...ENTITY, technology: 'Mid', description: 'Paul' })
  })
  it('K2 the same when the projector holds no snapshot of that segment: read from its document (M3c)', async () => {
    const { r1, r2, head } = await twoRetired()
    const states = (projector as unknown as { overlayState: Map<string, { objectSegments: Map<string, unknown> }> }).overlayState
    for (const state of states.values()) state.objectSegments.delete(r2.documentId)
    write(r1, 'b-paul', (o) => { o.o1!.description = 'Paul' })
    await dispatch(r1, 'object-overlay')
    expect(head.doc()!.objects!.o1).toEqual({ ...ENTITY, technology: 'Mid', description: 'Paul' })
  })
  it('K11 merged over what another segment last SERVED, not its unprojected document: the late write is served (M3, M3b)', async () => {
    const { retired, current, meta } = await rotated()
    write(current, 'b-marie', (o) => { o.o1 = { ...clone(ENTITY), name: 'Marie' } })
    write(retired, 'b-paul', (o) => { o.o1!.name = 'Paul' })
    const { next, go } = await rotateTo(meta); go()
    await dispatch(meta, 'model-meta')
    // Read live, `current` says Marie: Paul loses to a value nothing serves
    // (a retired segment is never published), and o1 stays at 'Before'.
    await settle(retired, next)
    expect(next.doc()!.objects!.o1?.name).toBe('Paul')
    expect((await served())?.name).toBe('Paul')
  })
  it('K3 a field the late write REMOVED is removed from the head (M14)', async () => {
    const { retired, current } = await rotated()
    write(current, 'b-marie', (o) => { o.o1 = { ...clone(ENTITY), name: 'Marie' } })
    write(retired, 'b-paul', (o) => { delete o.o1!.description })
    await dispatch(retired, 'object-overlay')
    const { description: _removed, ...rest } = ENTITY
    expect(current.doc()!.objects!.o1).toEqual({ ...rest, name: 'Marie' })
    expect(await conflicts()).toEqual([])
  })
  it('K4 the head is durable BEFORE the retired head is acknowledged (M29)', async () => {
    const { retired, current } = await rotated()
    write(retired, 'b-paul', (o) => { o.o1!.description = 'Paul' })
    const real = repo.flush.bind(repo)
    const flushedWith: unknown[] = []
    repo.flush = async (ids) => {
      if (ids?.includes(current.documentId)) flushedWith.push([current.doc()!.objects!.o1?.description, await isOwed(retired)])
      return real(ids)
    }
    await dispatch(retired, 'object-overlay')
    expect(flushedWith).toContainEqual(['Paul', true])
    expect(await isOwed(retired)).toBe(false)
  })
  it('K5 the ledger is committed while the head is still untouched (M28)', async () => {
    const { retired, current } = await rotated()
    write(retired, 'b-paul', (o) => { o.o1!.description = 'Paul' })
    let head: unknown
    hook = { at: ACK, fired: 0, run: () => { head = clone(current.doc()!.objects) } }
    await dispatch(retired, 'object-overlay')
    expect([hook.fired, head]).toEqual([1, {}])
  })
  it('K6 a nested Automerge conflict on an entity whose value equals its base is still recorded (M4)', async () => {
    const { retired } = await rotated()
    const peer = repo.clone(retired)
    // Both write the base value back and another one: whoever wins, the
    // losing branch only lives in the conflict.
    write(retired, 'b-paul', (o) => { o.o1!.name = 'X'; o.o1!.name = 'Before' })
    write(peer, 'b-zoe', (o) => { o.o1!.name = 'Y'; o.o1!.name = 'Before' })
    retired.merge(peer)
    expect(retired.doc()!.objects!.o1!.name, 'control: value as projected').toBe('Before')
    await dispatch(retired, 'object-overlay')
    expect((await openRows()).map((r) => r.conflict_paths)).toEqual([['name']])
  })

  async function connectionsRotated(withMap = true) {
    const link: Entity = { id: 'k1', fromId: 'a', toId: 'b', label: 'Before', technology: 'T0' }
    const retired = repo.create<Head>({ connections: { k1: clone(link) }, writeHeadVersion: 2, writeBatchIds: ['c-first'] })
    const make = () => repo.create<Head>({ ...(withMap ? { connections: {} } : {}), writeHeadVersion: 2, writeBatchIds: [] })
    const current = make()
    const next = make()
    const objects = repo.create<Head>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Meta>({
      groups: {}, editsObjectShardUrls: [objects.url], editsObjectShardUrl: objects.url, deletedObjectIds: [],
      editsConnectionShardUrls: [retired.url], editsConnectionShardUrl: retired.url, deletedConnectionIds: [],
    })
    await register(meta, 'model-meta')
    await register(objects, 'object-overlay')
    for (const handle of [retired, current, next]) await register(handle, 'connection-overlay')
    await upsertObjects(database.pool, WS, null, [
      { id: 'a', name: 'A', type: 'system' }, { id: 'b', name: 'B', type: 'system' },
    ] as never)
    await dispatch(meta, 'model-meta')
    await dispatch(objects, 'object-overlay')
    await dispatch(retired, 'connection-overlay')
    const rotate = (to: DocHandle<Head>) => meta.change((doc) => {
      (doc.editsConnectionShardUrls as string[]).push(to.url)
      doc.editsConnectionShardUrl = to.url
    })
    rotate(current)
    await dispatch(meta, 'model-meta')
    await dispatch(current, 'connection-overlay')
    const late = () => retired.change((doc) => {
      doc.connections!.k1!.technology = 'Paul'
      doc.writeBatchIds.push('c-paul')
    })
    return { retired, current, next, meta, link, rotate, late }
  }
  it('K7 connections: a rotation while the forward runs writes nothing into the head it retired (M18)', async () => {
    const { retired, current, next, meta, link, rotate, late } = await connectionsRotated()
    late()
    hook = { at: ACK, fired: 0, run: () => rotate(next) }
    await dispatch(retired, 'connection-overlay')
    expect(hook.fired).toBe(1)
    expect(current.doc()!.connections).toEqual({})
    expect(await isOwed(retired)).toBe(true)
    await dispatch(meta, 'model-meta')
    await dispatch(retired, 'connection-overlay')
    expect(next.doc()!.connections!.k1).toEqual({ ...link, technology: 'Paul' })
  })
  it('K8 connections: the forward creates the map a bare head lacks (M32)', async () => {
    const { retired, current, link, late } = await connectionsRotated(false)
    expect(current.doc()!.connections, 'control').toBeUndefined()
    late()
    await dispatch(retired, 'connection-overlay')
    expect(current.doc()!.connections!.k1).toEqual({ ...link, technology: 'Paul' })
    expect(await isOwed(retired)).toBe(false)
  })
  it('K9 objects: the forward creates the map a bare head lacks (M31)', async () => {
    const { retired, current } = await rotated()
    current.change((doc) => { delete doc.objects })
    write(retired, 'b-paul', (o) => { o.o1!.description = 'Paul' })
    await dispatch(retired, 'object-overlay')
    expect(current.doc()!.objects!.o1).toEqual({ ...ENTITY, description: 'Paul' })
  })
  it('K10 an entity CREATED late, absent everywhere else, is forwarded without a conflict (M34)', async () => {
    const { retired, current } = await rotated()
    const created = { ...clone(ENTITY), id: 'o7', name: 'Created late' }
    write(retired, 'b-paul', (o) => { o.o7 = clone(created) })
    await dispatch(retired, 'object-overlay')
    expect(current.doc()!.objects).toEqual({ o7: created })
    expect(await conflicts()).toEqual([])
  })
})
