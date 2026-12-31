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
 * the static-plane ageing work, step 1 — QA lens additions to
 * `staticBaselineFallback.integration.test.ts`. Each test here killed at
 * least one mutant the original file let survive:
 *  - the baseline lookup is scoped to the workspace (landscape AND version)
 *    and to the collection;
 *  - the change feed tells clients the restored id was UPSERTED (a delete
 *    would make every client cache drop a row the server still serves);
 *  - a tombstone added while the entity is live still rules over the
 *    baseline (object and connection publish sites);
 *  - the historical forward reads the baseline ONLY for an id no listed
 *    segment holds (a listed value is the current side, not the baseline);
 *  - the table cascades with the static workspace row (demotion);
 *  - the writer's upsert replaces the data; the row key is `entity_id`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Repo, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { recordOverlaySegmentProjection } from './overlayHistoryStore.js'
import { upsertConnections, upsertObjects } from './projector.js'
import { roConnection, roObject } from './queries.js'
import { withStaticBaselineFallback, writeStaticBaselineEntities } from './staticBaselineStore.js'

const CONNECTION = process.env.TEST_DATABASE_URL

type Entity = { id: string; name: string; description?: string; type?: string }
type Link = { id: string; fromId: string; toId: string; label?: string }
type ObjectHead = { objects: Record<string, Entity>; writeHeadVersion: number; writeBatchIds: string[] }
type ConnectionHead = { connections: Record<string, Link>; writeHeadVersion: number; writeBatchIds: string[] }

describe.skipIf(!CONNECTION)('QA — static baseline fallback edges', () => {
  let database: IsolatedSchemaDb
  let repo: Repo
  let projector: StaticDeltaProjector
  let serial = 0
  let WS = { landscapeId: 'ls-fallback-qa-0', versionId: 'v1' }

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_baseline_fallback_qa')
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
    WS = { landscapeId: `ls-fallback-qa-${serial}`, versionId: 'v1' }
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
    // these cases model a COMPLETE table (seeded); the unseeded rule is
    // pinned in `staticBaselineFallback.integration.test.ts`.
    await database.pool.query(
      `INSERT INTO read_model_static_baseline_seeds (landscape_id, version_id, mark, seed_id, seeded_at)
         SELECT landscape_id, version_id, created_at, 'seed:test', now()
           FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2
         ON CONFLICT (landscape_id, version_id) DO UPDATE
           SET mark = EXCLUDED.mark, seed_id = EXCLUDED.seed_id, seeded_at = EXCLUDED.seeded_at`,
      [WS.landscapeId, WS.versionId],
    )
  })

  const register = async (handle: DocHandle<unknown>, kind: string) => {
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: handle.documentId, kind: kind as 'object-overlay' }])
    const internal = projector as unknown as { descriptors: Map<string, Record<string, unknown>> }
    internal.descriptors.set(handle.documentId, { ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null })
  }

  async function dispatch(handle: DocHandle<unknown>, kind: string, revision: number): Promise<void> {
    await database.pool.query(
      `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE SET revision = EXCLUDED.revision`,
      [WS.landscapeId, WS.versionId, handle.documentId, revision],
    )
    const internal = projector as unknown as {
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }
    await internal.project({ ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null }, handle)
  }

  const servedObject = async (id: string) => await roObject(database.pool, WS, id) as Entity | undefined
  const servedConnection = async (id: string) => await roConnection(database.pool, WS, id) as Link | undefined

  /** The newest change event of `kind` for the workspace. */
  async function lastChange(kind: 'objects' | 'connections') {
    const { rows } = await database.pool.query<{ payload: { upsertIds?: string[]; deleteIds?: string[] } }>(
      `SELECT payload FROM read_model_change_events
       WHERE landscape_id = $1 AND version_id = $2 AND change_kind = $3
       ORDER BY generation DESC LIMIT 1`,
      [WS.landscapeId, WS.versionId, kind],
    )
    return rows[0]?.payload
  }

  /** As the original file: the listed chain is `[s]`, `s` holds `o1`. */
  async function foldedChain(options: { baseline?: Entity } = {}) {
    const s = repo.create<ObjectHead>({
      objects: { o1: { id: 'o1', name: 'Head', type: 'system' } }, writeHeadVersion: 2, writeBatchIds: ['b1'],
    })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [s.url], editsObjectShardUrl: s.url,
    })
    await register(meta as DocHandle<unknown>, 'model-meta')
    await register(s as DocHandle<unknown>, 'object-overlay')
    if (options.baseline) {
      await writeStaticBaselineEntities(database.pool, WS, 'object', 'c-test', [
        { entityId: 'o1', data: options.baseline },
      ])
    }
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Head', type: 'system' }] as never)
    await dispatch(meta as DocHandle<unknown>, 'model-meta', 1)
    await dispatch(s as DocHandle<unknown>, 'object-overlay', 1)
    return { s, meta }
  }

  async function removeFromHead(s: DocHandle<ObjectHead>, revision: number) {
    s.change((doc) => {
      delete doc.objects.o1
      doc.writeBatchIds.push(`b-remove-${revision}`)
    })
    await dispatch(s as DocHandle<unknown>, 'object-overlay', revision)
  }

  it('the lookup is scoped: another version, another landscape, the other collection never serve the row', async () => {
    const otherVersion = { landscapeId: WS.landscapeId, versionId: 'v2' }
    const otherLandscape = { landscapeId: `${WS.landscapeId}-other`, versionId: WS.versionId }
    await markStaticReadModelWorkspace(database.pool, otherVersion, 'test')
    await markStaticReadModelWorkspace(database.pool, otherLandscape, 'test')
    const foreign = { id: 'o1', name: 'Foreign', type: 'system' }
    await writeStaticBaselineEntities(database.pool, otherVersion, 'object', 'c-x', [{ entityId: 'o1', data: foreign }])
    await writeStaticBaselineEntities(database.pool, otherLandscape, 'object', 'c-x', [{ entityId: 'o1', data: foreign }])
    const { s } = await foldedChain()
    await writeStaticBaselineEntities(database.pool, WS, 'connection', 'c-x', [{ entityId: 'o1', data: foreign }])
    await removeFromHead(s, 2)
    expect(await servedObject('o1')).toBeUndefined()
  })

  it('the change feed names the restored object as UPSERTED, not deleted', async () => {
    const { s } = await foldedChain({ baseline: { id: 'o1', name: 'Folded', type: 'system' } })
    await removeFromHead(s, 2)
    expect((await servedObject('o1'))?.name).toBe('Folded')
    const payload = await lastChange('objects')
    expect(payload?.upsertIds ?? []).toContain('o1')
    expect(payload?.deleteIds ?? []).not.toContain('o1')
  })

  it('a tombstone added while the object is live rules over the baseline', async () => {
    const { s, meta } = await foldedChain({ baseline: { id: 'o1', name: 'Folded', type: 'system' } })
    expect((await servedObject('o1'))?.name).toBe('Head')
    meta.change((doc) => { doc.deletedObjectIds = ['o1'] })
    await dispatch(meta as DocHandle<unknown>, 'model-meta', 2)
    // A later edit of the head that touches o1 (here: removes it).
    await removeFromHead(s, 2)
    expect(await servedObject('o1')).toBeUndefined()
  })

  async function connectionChain() {
    const objects = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const s = repo.create<ConnectionHead>({
      connections: { k1: { id: 'k1', fromId: 'a', toId: 'b', label: 'Head' } }, writeHeadVersion: 2, writeBatchIds: ['c1'],
    })
    const meta = repo.create<Record<string, unknown>>({
      groups: {},
      editsObjectShardUrls: [objects.url], editsObjectShardUrl: objects.url,
      editsConnectionShardUrls: [s.url], editsConnectionShardUrl: s.url,
    })
    await register(meta as DocHandle<unknown>, 'model-meta')
    await register(objects as DocHandle<unknown>, 'object-overlay')
    await register(s as DocHandle<unknown>, 'connection-overlay')
    await writeStaticBaselineEntities(database.pool, WS, 'connection', 'c-test', [
      { entityId: 'k1', data: { id: 'k1', fromId: 'a', toId: 'b', label: 'Folded' } },
    ])
    await upsertObjects(database.pool, WS, null, [
      { id: 'a', name: 'A', type: 'system' }, { id: 'b', name: 'B', type: 'system' },
    ] as never)
    await upsertConnections(database.pool, WS, null, [{ id: 'k1', fromId: 'a', toId: 'b', label: 'Head' }])
    await dispatch(meta as DocHandle<unknown>, 'model-meta', 1)
    await dispatch(s as DocHandle<unknown>, 'connection-overlay', 1)
    expect((await servedConnection('k1'))?.label).toBe('Head')
    const removeK1 = async (revision: number) => {
      s.change((doc) => {
        delete doc.connections.k1
        doc.writeBatchIds.push(`c-remove-${revision}`)
      })
      await dispatch(s as DocHandle<unknown>, 'connection-overlay', revision)
    }
    return { meta, removeK1 }
  }

  it('the change feed names the restored connection as UPSERTED, not deleted', async () => {
    const { removeK1 } = await connectionChain()
    await removeK1(2)
    expect((await servedConnection('k1'))?.label).toBe('Folded')
    const payload = await lastChange('connections')
    expect(payload?.upsertIds ?? []).toContain('k1')
    expect(payload?.deleteIds ?? []).not.toContain('k1')
  })

  it('a tombstone added while the connection is live rules over the baseline', async () => {
    const { meta, removeK1 } = await connectionChain()
    meta.change((doc) => { doc.deletedConnectionIds = ['k1'] })
    await dispatch(meta as DocHandle<unknown>, 'model-meta', 2)
    await removeK1(2)
    expect(await servedConnection('k1')).toBeUndefined()
  })

  it('a late write merges over the LISTED value when a listed segment holds the id, not over a baseline row', async () => {
    // `o2` (held by no listed segment) makes the baseline lookup run: the
    // lookup must return only the ids it was asked for, never `o1`.
    const h0 = repo.create<ObjectHead>({
      objects: {
        o1: { id: 'o1', name: 'Before', description: 'D0', type: 'system' },
        o2: { id: 'o2', name: 'Other', type: 'system' },
      },
      writeHeadVersion: 2, writeBatchIds: ['b0'],
    })
    // The listed head holds o1 with a newer description.
    const s = repo.create<ObjectHead>({
      objects: { o1: { id: 'o1', name: 'Before', description: 'Listed', type: 'system' } },
      writeHeadVersion: 2, writeBatchIds: ['b1'],
    })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [s.url], editsObjectShardUrl: s.url,
    })
    await register(meta as DocHandle<unknown>, 'model-meta')
    await register(h0 as DocHandle<unknown>, 'object-overlay')
    await register(s as DocHandle<unknown>, 'object-overlay')
    await recordOverlaySegmentProjection(database.pool, WS, 'object', h0.documentId, 1, {
      o1: { id: 'o1', name: 'Before', description: 'D0', type: 'system' },
      o2: { id: 'o2', name: 'Other', type: 'system' },
    })
    // An older folded value, superseded by the listed head.
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'c-test', [
      { entityId: 'o1', data: { id: 'o1', name: 'Before', description: 'Stale', type: 'system' } },
      { entityId: 'o2', data: { id: 'o2', name: 'Other', type: 'system' } },
    ])
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Before', description: 'Listed', type: 'system' }] as never)
    await dispatch(meta as DocHandle<unknown>, 'model-meta', 1)
    await dispatch(s as DocHandle<unknown>, 'object-overlay', 1)
    h0.change((doc) => {
      doc.objects.o1.name = 'Marie'
      doc.writeBatchIds.push('b-marie')
    })
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay', 2)
    const forwarded = s.doc()?.objects.o1
    expect(forwarded?.name).toBe('Marie')
    expect(forwarded?.description).toBe('Listed')
  })

  // Through the projector, a tombstoned id never reaches `deleteIds`: a
  // changed tombstone set rebuilds `effective` without it (`sameTombstones`
  // gates `preserveObjectState`), so no prior, no delete. The filter is
  // defence in depth, and only a direct call can make it fail.
  it('withStaticBaselineFallback: a tombstoned delete is never restored, an untombstoned one is', async () => {
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'c-test', [
      { entityId: 'o1', data: { id: 'o1', name: 'Folded' } },
      { entityId: 'o2', data: { id: 'o2', name: 'Folded2' } },
    ])
    const writes = await withStaticBaselineFallback(
      database.pool, WS, 'object', [] as { id: string }[], ['o1', 'o2', 'o3'], new Set(['o1']),
    )
    expect(writes.deleteIds.sort()).toEqual(['o1', 'o3'])
    expect(writes.upserts.map((row) => row.id)).toEqual(['o2'])
  })

  it('the baseline rows go with the static workspace row (demotion cascades)', async () => {
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'c-test', [
      { entityId: 'o1', data: { id: 'o1', name: 'Folded' } },
    ])
    await database.pool.query(
      'DELETE FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2',
      [WS.landscapeId, WS.versionId],
    )
    const { rows } = await database.pool.query(
      'SELECT 1 FROM read_model_static_baseline_entities WHERE landscape_id = $1 AND version_id = $2',
      [WS.landscapeId, WS.versionId],
    )
    expect(rows).toHaveLength(0)
  })

  // The QA lens's risk note, adopted: a RE-MARK (a new baseline: re-seed,
  // version copy, sparse draft, promotion) clears the folded values of the
  // old one, as it clears the fenced changes of an older epoch.
  it('a re-marked workspace (a new baseline) does not keep the old baseline\'s folded values', async () => {
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'c-test', [
      { entityId: 'o1', data: { id: 'o1', name: 'Folded' } },
    ])
    await markStaticReadModelWorkspace(database.pool, WS, 'test-reseed')
    const { rows } = await database.pool.query(
      'SELECT 1 FROM read_model_static_baseline_entities WHERE landscape_id = $1 AND version_id = $2',
      [WS.landscapeId, WS.versionId],
    )
    expect(rows).toHaveLength(0)
  })

  it('a rewrite replaces the data; the served row is keyed by entity_id, not by data.id', async () => {
    const { s } = await foldedChain({ baseline: { id: 'o1', name: 'First', type: 'system' } })
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'c-2', [
      { entityId: 'o1', data: { id: 'o1-misfiled', name: 'Second', type: 'system' } },
    ])
    await removeFromHead(s, 2)
    expect((await servedObject('o1'))?.name).toBe('Second')
  })
})
