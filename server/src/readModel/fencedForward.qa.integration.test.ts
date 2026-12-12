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
 * The fenced forward (`forwardFencedDocumentNow`) driven without a socket:
 * edits, deletions and refusals landing at its awaits, objects and connections.
 * The sync loop around it is `fencedForward.integration.test.ts`.
 *
 * Real Automerge repo, real PostgreSQL; skips without TEST_DATABASE_URL.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Repo, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { getChanges } from '@automerge/automerge'
import { decodeFencedChanges, recordFencedChanges } from './fencedForward.js'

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

describe.skipIf(!CONNECTION)('QA lens: a fenced forward plans against the LIVE head and ModelMeta (Automerge → Postgres)', () => {
  let database: IsolatedSchemaDb
  let repo: Repo
  let projector: StaticDeltaProjector
  let serial = 0
  let WS = { landscapeId: 'ls-qax-0', versionId: 'v1' }
  /** Runs once, right AFTER the first statement matching `at` succeeded. */
  let hook: { at: RegExp; run: () => void | Promise<void>; fired: number } | undefined

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'qa_fenced')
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
    WS = { landscapeId: `ls-qax-${serial}`, versionId: 'v1' }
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
  // ---- QA: the fenced forward, driven without a socket ----
  type Plane = {
    transactionNow(...args: unknown[]): Promise<boolean>
    forwardFencedDocumentNow(key: unknown, id: string): Promise<boolean>
    stopped: boolean
  }
  const plane = () => projector as unknown as Plane
  const LINK: Entity = { id: 'k1', fromId: 'a', toId: 'b', label: 'Before', technology: 'T0' }

  /** A frozen base document of `kind`, an empty overlay head, and Paul's
   * fenced edit of the base recorded (not forwarded). */
  async function fenced(kind: 'object' | 'connection', edit: (entity: Entity) => void) {
    const collection = kind === 'object' ? 'objects' : 'connections'
    const id = kind === 'object' ? 'o1' : 'k1'
    const entity = kind === 'object' ? ENTITY : LINK
    const base = repo.create<Head>({ [collection]: { [id]: clone(entity) }, writeHeadVersion: 2, writeBatchIds: [] })
    const head = repo.create<Head>({ [collection]: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Meta>({
      groups: {}, editsObjectShardUrls: [], editsObjectShardUrl: '', deletedObjectIds: [],
      editsConnectionShardUrls: [], editsConnectionShardUrl: '', deletedConnectionIds: [],
      ...(kind === 'object'
        ? { editsObjectShardUrls: [head.url], editsObjectShardUrl: head.url }
        : { editsConnectionShardUrls: [head.url], editsConnectionShardUrl: head.url }),
    })
    await register(meta, 'model-meta')
    await register(head, `${kind}-overlay`)
    await register(base, `${kind}-base` as Kind)
    const paul = repo.clone(base)
    paul.change((doc) => edit(doc[collection]![id]!))
    const outcome = await recordFencedChanges(database.pool, base.documentId, decodeFencedChanges(getChanges(base.doc()!, paul.doc()!)))
    expect(outcome.status, 'control: recorded').toBe('recorded')
    const entities = () => head.doc()![collection]!
    const put = (value: Entity) => head.change((doc) => { doc[collection]![id] = clone(value) })
    return { base, head, meta, entity, entities, put }
  }
  /** Runs `act` right after the fenced ownership check: the last await before
   * the change. */
  function afterCheck(act: () => void) {
    const real = plane().transactionNow.bind(projector)
    const seen = { landed: 0 }
    plane().transactionNow = async (...args) => {
      const committed = await real(...args)
      if (!seen.landed) { seen.landed += 1; act() }
      return committed
    }
    return seen
  }
  const paths = async () => (await database.pool.query<{ entity_id: string; conflict_paths: string[] }>(
    `SELECT entity_id, conflict_paths FROM read_model_overlay_conflicts WHERE landscape_id = $1 AND version_id = $2`,
    [WS.landscapeId, WS.versionId])).rows.map((row) => row.conflict_paths)

  it.each([['object', 'name'], ['connection', 'label']] as const)('F1 %s: a same-field edit landing during the check is kept and reported', async (kind, field) => {
    const { base, entity, entities, put } = await fenced(kind, (value) => { value[field] = 'Paul'; value.technology = 'Paul' })
    const seen = afterCheck(() => put({ ...entity, [field]: 'Marie' }))
    expect(await plane().forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    expect(seen.landed).toBe(1)
    expect(entities()[entity.id]).toEqual({ ...entity, [field]: 'Marie', technology: 'Paul' })
    expect(await paths()).toEqual([[field]])
  })

  it.each(['object', 'connection'] as const)('F2 %s: a deletion landing during the check stands, nothing is written', async (kind) => {
    const { base, entity, entities, meta } = await fenced(kind, (value) => { value.technology = 'Paul' })
    const field = kind === 'object' ? 'deletedObjectIds' : 'deletedConnectionIds'
    const seen = afterCheck(() => meta.change((doc) => { (doc[field] as string[]).push(entity.id) }))
    expect(await plane().forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    expect(seen.landed).toBe(1)
    expect(entities()).toEqual({})
    expect(meta.doc()![field]).toEqual([entity.id])
  })

  it('F3 a refused check, or a projector stopped during it, writes nothing and stays owed', async () => {
    const { base, entity, entities } = await fenced('object', (value) => { value.technology = 'Paul' })
    const real = plane().transactionNow.bind(projector)
    plane().transactionNow = async () => false
    expect(await plane().forwardFencedDocumentNow(WS, base.documentId)).toBe(false)
    expect(entities(), 'refused').toEqual({})
    plane().transactionNow = real
    const seen = afterCheck(() => { plane().stopped = true })
    expect(await plane().forwardFencedDocumentNow(WS, base.documentId)).toBe(false)
    expect(seen.landed).toBe(1)
    expect(entities(), 'stopped').toEqual({})
    plane().stopped = false
    expect(await plane().forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    expect(entities()[entity.id]!.technology).toBe('Paul')
  })

  it('F5 a same-field edit landing while the contributions are read is kept and reported', async () => {
    const { base, entities, put } = await fenced('object', (value) => { value.name = 'Paul' })
    hook = { at: /FROM read_model_fenced_forward_sources/, fired: 0, run: () => { put({ ...ENTITY, name: 'Marie' }) } }
    expect(await plane().forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    expect(hook.fired).toBe(1)
    expect(entities().o1!.name).toBe('Marie')
    expect(await paths()).toEqual([['name']])
  })


  it('F6 a deletion undone while the contributions are read: the edit is not dropped silently', async () => {
    const { base, entities, meta } = await fenced('object', (value) => { value.name = 'Paul' })
    meta.change((doc) => { doc.deletedObjectIds.push('o1') })
    hook = { at: /FROM read_model_fenced_forward_sources/, fired: 0, run: () => { meta.change((doc) => { doc.deletedObjectIds.splice(0, 1) }) } }
    const done = await plane().forwardFencedDocumentNow(WS, base.documentId)
    expect(hook.fired).toBe(1)
    expect([done, entities().o1?.name]).toEqual([true, 'Paul'])
  })

  it('F7 first plan has no write (same value already there), then the head moves: kept, not silently lost', async () => {
    const { base, entities, put } = await fenced('object', (value) => { value.name = 'Paul' })
    put({ ...ENTITY, name: 'Paul' })
    hook = { at: /FROM read_model_fenced_forward_sources/, fired: 0, run: () => { put({ ...ENTITY, name: 'Marie' }) } }
    expect(await plane().forwardFencedDocumentNow(WS, base.documentId)).toBe(true)
    expect(entities().o1!.name).toBe('Marie')
  })
})
