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
 * the static-plane ageing work, step 1: the static projector's readers of the "current"
 * value fall back to the STATIC BASELINE (`read_model_static_baseline_entities`)
 * for an entity no listed overlay segment holds.
 *
 * The state under test is the one a baseline compaction leaves: some older
 * segments taken OFF the listed chain, their values in the baseline table.
 * The compaction itself is a later step of the static-plane ageing work, so this file BUILDS that
 * state by hand (a ModelMeta that lists only the current head, baseline rows
 * written directly). What it pins is the readers, not the compaction:
 *
 *  - an entity that loses its last listed holder WITHOUT a tombstone is served
 *    from the baseline, not deleted (before: the row left `ro_objects`, the
 *    defect `overlayChainFold.ts` names for `compactOverlay`);
 *  - the same for a connection (the second publish site);
 *  - a tombstone still rules: the baseline never resurrects a deleted id;
 *  - no baseline row: the row is deleted, as before (the fallback invents
 *    nothing);
 *  - a late write on a segment folded away (unlisted) merges over the
 *    BASELINE value, so a newer folded field written by another user is kept
 *    (the field-merge rule, extended to the static plane).
 *
 * Real Automerge repo, the real projector's dispatch, real PostgreSQL in an
 * isolated schema; skips without TEST_DATABASE_URL (REQUIRE_DB_TESTS=1 makes
 * that a failure).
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
import { writeStaticBaselineEntities } from './staticBaselineStore.js'

const CONNECTION = process.env.TEST_DATABASE_URL

type Entity = { id: string; name: string; description?: string; type?: string }
type Link = { id: string; fromId: string; toId: string; label?: string }
type ObjectHead = { objects: Record<string, Entity>; writeHeadVersion: number; writeBatchIds: string[] }
type ConnectionHead = { connections: Record<string, Link>; writeHeadVersion: number; writeBatchIds: string[] }

describe.skipIf(!CONNECTION)('static readers fall back to the static baseline (Automerge → Postgres)', () => {
  let database: IsolatedSchemaDb
  let repo: Repo
  let projector: StaticDeltaProjector
  let serial = 0
  let WS = { landscapeId: 'ls-fallback-0', versionId: 'v1' }

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_baseline_fallback')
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
    WS = { landscapeId: `ls-fallback-${serial}`, versionId: 'v1' }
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
    // The state a compaction leaves is a SEEDED one;
    // the unseeded rule has its own case below.
    await markSeeded()
  })

  const markSeeded = async () => {
    await database.pool.query(
      `INSERT INTO read_model_static_baseline_seeds (landscape_id, version_id, mark, seed_id, seeded_at)
         SELECT landscape_id, version_id, created_at, 'seed:test', now()
           FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2
         ON CONFLICT (landscape_id, version_id) DO UPDATE
           SET mark = EXCLUDED.mark, seed_id = EXCLUDED.seed_id, seeded_at = EXCLUDED.seeded_at`,
      [WS.landscapeId, WS.versionId],
    )
  }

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

  /**
   * After a (hand-built) baseline compaction: the listed chain is `[s]` only,
   * `s` holds `o1` (an edit made after the fold), the ModelMeta projected,
   * `ro_objects` serving `s`'s value, `s` projected once so the projector's
   * effective state holds `o1`. `baseline` is the folded value, when given.
   */
  async function foldedChain(options: { baseline?: Entity; tombstoned?: boolean } = {}) {
    const s = repo.create<ObjectHead>({
      objects: { o1: { id: 'o1', name: 'Head', type: 'system' } }, writeHeadVersion: 2, writeBatchIds: ['b1'],
    })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [s.url], editsObjectShardUrl: s.url,
      ...(options.tombstoned ? { deletedObjectIds: ['o1'] } : {}),
    })
    await register(meta as DocHandle<unknown>, 'model-meta')
    await register(s as DocHandle<unknown>, 'object-overlay')
    if (options.baseline) {
      await writeStaticBaselineEntities(database.pool, WS, 'object', 'c-test', [
        { entityId: options.baseline.id, data: options.baseline },
      ])
    }
    await upsertObjects(database.pool, WS, null, [{ id: 'o1', name: 'Head', type: 'system' }] as never)
    await dispatch(meta as DocHandle<unknown>, 'model-meta', 1)
    await dispatch(s as DocHandle<unknown>, 'object-overlay', 1)
    return { s, meta }
  }

  /** `o1` leaves `s` with no tombstone (a key removed from the head). */
  async function removeFromHead(s: DocHandle<ObjectHead>, revision: number) {
    s.change((doc) => {
      delete doc.objects.o1
      doc.writeBatchIds.push(`b-remove-${revision}`)
    })
    await dispatch(s as DocHandle<unknown>, 'object-overlay', revision)
  }

  it('control: the head\'s value is served while the head holds it', async () => {
    await foldedChain({ baseline: { id: 'o1', name: 'Folded', type: 'system' } })
    expect((await servedObject('o1'))?.name).toBe('Head')
  })

  it('an object leaving its last listed holder without a tombstone is served from the baseline, not deleted', async () => {
    const { s } = await foldedChain({ baseline: { id: 'o1', name: 'Folded', description: 'Paul', type: 'system' } })
    await removeFromHead(s, 2)
    const row = await servedObject('o1')
    expect(row?.name).toBe('Folded')
    expect(row?.description).toBe('Paul')
  })

  it('no baseline row: the row is deleted, as before (the fallback invents nothing)', async () => {
    const { s } = await foldedChain()
    expect((await servedObject('o1'))?.name).toBe('Head')
    await removeFromHead(s, 2)
    expect(await servedObject('o1')).toBeUndefined()
  })

  const unseed = () => database.pool.query(
    'DELETE FROM read_model_static_baseline_seeds WHERE landscape_id = $1 AND version_id = $2',
    [WS.landscapeId, WS.versionId],
  )

  it('Owner decision: UNSEEDED, with an object base document listed, and no baseline row: the row is KEPT (the delete is not provably right)', async () => {
    await unseed()
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: 'some-object-base', kind: 'object-base' }])
    const { s } = await foldedChain()
    await removeFromHead(s, 2)
    expect((await servedObject('o1'))?.name).toBe('Head')
  })

  it('Owner decision: a seed row naming an OLDER mark proves nothing — the workspace reads as unseeded and the row is KEPT', async () => {
    await database.pool.query(
      `UPDATE read_model_static_baseline_seeds SET mark = mark - interval '1 hour' WHERE landscape_id = $1 AND version_id = $2`,
      [WS.landscapeId, WS.versionId],
    )
    expect((await database.pool.query(
      'SELECT 1 FROM read_model_static_baseline_seeds WHERE landscape_id = $1 AND version_id = $2', [WS.landscapeId, WS.versionId],
    )).rowCount, 'anti-void: the stale seed row is there').toBe(1)
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: 'some-object-base', kind: 'object-base' }])
    const { s } = await foldedChain()
    await removeFromHead(s, 2)
    expect((await servedObject('o1'))?.name).toBe('Head')
  })

  it('Owner decision: UNSEEDED but with NO object base document (an empty baseline by construction): the delete stands', async () => {
    await unseed()
    // A CONNECTION base document does not make the OBJECT baseline unknown.
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: 'some-connection-base', kind: 'connection-base' }])
    const { s } = await foldedChain()
    await removeFromHead(s, 2)
    expect(await servedObject('o1')).toBeUndefined()
  })

  it('Owner decision: a SPARSE DRAFT, unseeded and with a base document listed: the delete stands (its reads are its base version)', async () => {
    await unseed()
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: 'some-object-base', kind: 'object-base' }])
    await database.pool.query(
      `UPDATE read_model_static_workspaces SET base_version_id = 'v0' WHERE landscape_id = $1 AND version_id = $2`,
      [WS.landscapeId, WS.versionId],
    )
    const { s } = await foldedChain()
    await removeFromHead(s, 2)
    expect(await servedObject('o1')).toBeUndefined()
  })

  // A CONTROL, not the filter's test: tombstoned from the start, `o1` never
  // enters the effective state, so its removal emits no delete and the
  // fallback is never called (correctness lens NB-1). The tombstone filter
  // itself is pinned in `staticBaselineStore.test.ts`.
  it('control: an object tombstoned from the start stays deleted across a head removal, baseline row or not', async () => {
    const { s } = await foldedChain({ baseline: { id: 'o1', name: 'Folded', type: 'system' }, tombstoned: true })
    expect(await servedObject('o1')).toBeUndefined()
    await removeFromHead(s, 2)
    expect(await servedObject('o1')).toBeUndefined()
  })

  it('a connection leaving its last listed holder without a tombstone is served from the baseline', async () => {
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
    s.change((doc) => {
      delete doc.connections.k1
      doc.writeBatchIds.push('c-remove')
    })
    await dispatch(s as DocHandle<unknown>, 'connection-overlay', 2)
    expect((await servedConnection('k1'))?.label).toBe('Folded')
  })

  it('a late write on a segment folded away keeps a newer folded field written by another user', async () => {
    // `h0`: Marie's old head, retired, then folded into a sealed product and
    // that product into the baseline — so no longer LISTED. Its projected
    // snapshot (the merge base) is the value Marie last synced.
    const h0 = repo.create<ObjectHead>({
      objects: { o1: { id: 'o1', name: 'Before', description: 'D0', type: 'system' } },
      writeHeadVersion: 2, writeBatchIds: ['b0'],
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [s.url], editsObjectShardUrl: s.url,
    })
    await register(meta as DocHandle<unknown>, 'model-meta')
    await register(h0 as DocHandle<unknown>, 'object-overlay')
    await register(s as DocHandle<unknown>, 'object-overlay')
    await recordOverlaySegmentProjection(database.pool, WS, 'object', h0.documentId, 1, {
      o1: { id: 'o1', name: 'Before', description: 'D0', type: 'system' },
    })
    // Paul's later edit of ANOTHER field, folded into the baseline.
    const folded = { id: 'o1', name: 'Before', description: 'Paul', type: 'system' }
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'c-test', [{ entityId: 'o1', data: folded }])
    await upsertObjects(database.pool, WS, null, [folded] as never)
    await dispatch(meta as DocHandle<unknown>, 'model-meta', 1)
    await dispatch(s as DocHandle<unknown>, 'object-overlay', 1)
    expect((await servedObject('o1'))?.description).toBe('Paul')

    // Marie, offline since before the fold, renames o1 in h0.
    h0.change((doc) => {
      doc.objects.o1.name = 'Marie'
      doc.writeBatchIds.push('b-marie')
    })
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay', 2)

    const forwarded = s.doc()?.objects.o1
    expect(forwarded?.name).toBe('Marie')
    expect(forwarded?.description).toBe('Paul')
    // The forwarded head is projected by its own pass.
    await dispatch(s as DocHandle<unknown>, 'object-overlay', 2)
    const row = await servedObject('o1')
    expect(row?.name).toBe('Marie')
    expect(row?.description).toBe('Paul')
  })

  // the static-plane ageing work step 2, architect lens B1, the historical snapshot path:
  // SEEDED, a base entity the retired segment never held (absent from its
  // projected snapshot, the merge base) is first edited there by a stale
  // client. Merged against "absent" with the baseline as `current`, the
  // rename became a whole-entity `$` conflict and the current value won.
  it('seeded: a stale FIRST edit of a base entity the retired segment never held is forwarded over the baseline value', async () => {
    const h0 = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: ['b0'] })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [s.url], editsObjectShardUrl: s.url,
    })
    await register(meta as DocHandle<unknown>, 'model-meta')
    await register(h0 as DocHandle<unknown>, 'object-overlay')
    await register(s as DocHandle<unknown>, 'object-overlay')
    await recordOverlaySegmentProjection(database.pool, WS, 'object', h0.documentId, 1, {})
    const frozen = { id: 'o1', name: 'Before', description: 'D0', type: 'system' }
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'seed:test', [{ entityId: 'o1', data: frozen }])
    await upsertObjects(database.pool, WS, null, [frozen] as never)
    await dispatch(meta as DocHandle<unknown>, 'model-meta', 1)
    await dispatch(s as DocHandle<unknown>, 'object-overlay', 1)

    h0.change((doc) => {
      doc.objects.o1 = { ...frozen, name: 'Marie' }
      doc.writeBatchIds.push('b-marie')
    })
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay', 2)

    expect(s.doc()?.objects.o1).toEqual({ ...frozen, name: 'Marie' })
    await dispatch(s as DocHandle<unknown>, 'object-overlay', 2)
    expect((await servedObject('o1'))?.name).toBe('Marie')
  })

  it('a misfiled key is looked up by its INNER id and keeps its identity in the forward (correctness lens NB-2)', async () => {
    // Key `k-old` holds `{id: 'o9'}`: the rows, and the baseline, are keyed
    // by `o9`. Looked up by the key, the merge met "absent", dropped Paul's
    // field and could forward `id: 'k-old'`.
    const h0 = repo.create<ObjectHead>({
      objects: { 'k-old': { id: 'o9', name: 'Before', description: 'D0', type: 'system' } },
      writeHeadVersion: 2, writeBatchIds: ['b0'],
    })
    const s = repo.create<ObjectHead>({ objects: {}, writeHeadVersion: 2, writeBatchIds: [] })
    const meta = repo.create<Record<string, unknown>>({
      groups: {}, editsObjectShardUrls: [s.url], editsObjectShardUrl: s.url,
    })
    await register(meta as DocHandle<unknown>, 'model-meta')
    await register(h0 as DocHandle<unknown>, 'object-overlay')
    await register(s as DocHandle<unknown>, 'object-overlay')
    await recordOverlaySegmentProjection(database.pool, WS, 'object', h0.documentId, 1, {
      'k-old': { id: 'o9', name: 'Before', description: 'D0', type: 'system' },
    })
    const folded = { id: 'o9', name: 'Before', description: 'Paul', type: 'system' }
    await writeStaticBaselineEntities(database.pool, WS, 'object', 'c-test', [{ entityId: 'o9', data: folded }])
    await upsertObjects(database.pool, WS, null, [folded] as never)
    await dispatch(meta as DocHandle<unknown>, 'model-meta', 1)
    await dispatch(s as DocHandle<unknown>, 'object-overlay', 1)

    h0.change((doc) => {
      doc.objects['k-old'].name = 'Marie'
      doc.writeBatchIds.push('b-marie')
    })
    await dispatch(h0 as DocHandle<unknown>, 'object-overlay', 2)

    const forwarded = s.doc()?.objects['k-old']
    expect(forwarded?.id).toBe('o9')
    expect(forwarded?.name).toBe('Marie')
    expect(forwarded?.description).toBe('Paul')
  })
})
