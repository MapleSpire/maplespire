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
 * the server-owned registry exits (2), (3) and (5), against a real PostgreSQL and a real
 * Automerge repo, through the projector's real dispatcher (`project()`).
 *
 * The oracles are DOCUMENT CONTENT and ROWS, never emitted SQL: which head an
 * id lands in, how many times, what `ro_diagrams` serves, and which
 * admission, allow-list and queue rows a new document has.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, generateAutomergeUrl, type AutomergeUrl, type DocHandle, type DocumentId } from '@automerge/automerge-repo'

import { findReadyDocument } from '../automergeRepoCompat.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { evictWorkspaceDocumentCache } from '../syncCells/repoFreshness.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { StaticDeltaProjector, insertFoldClaims } from './staticDeltaProjector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const WS = { landscapeId: 'ls-registry-inbox', versionId: 'v1' }

type Meta = { id: string; name: string; type: string; docUrl: string; objectIds: string[]; connectionIds: string[]; groupIds: string[] }
type Shard = { diagrams: Record<string, Meta>; registryInbox?: number }
type Root = { registrySummaryOnly: boolean; modelMetaUrl: string; shardUrls: string[]; registryWriteUrl?: string }
type ModelMetaDoc = { registryInboxUrls?: string[]; deletedDiagramIds: string[] }

const meta = (id: string, name = `Diagram ${id}`): Meta => ({
  id, name, type: 'context', docUrl: `automerge:${id}doc`, objectIds: [], connectionIds: [], groupIds: [],
})

describe.skipIf(!CONNECTION)('T-SUM-1 — the server folds client inboxes into a bounded, rotated registry head', () => {
  let database: IsolatedSchemaDb
  let repo: Repo
  let projector: StaticDeltaProjector
  let root: DocHandle<Root>
  let head: DocHandle<Shard>
  let modelMeta: DocHandle<ModelMetaDoc>
  const previousCeiling = process.env.AM_REGISTRY_HEAD_CEILING

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'registry_inbox_fold')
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
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root') ON CONFLICT DO NOTHING`,
      [WS.landscapeId, WS.versionId],
    )
  })
  afterAll(async () => { await database?.teardown() })

  beforeEach(() => openWorkspace(new Repo({ network: [] })))

  async function openWorkspace(on: Repo): Promise<void> {
    process.env.AM_REGISTRY_HEAD_CEILING = '3'
    repo = on
    projector = new StaticDeltaProjector(repo, database.pool)
    for (const table of [
      'ro_diagrams', 'ro_diagram_summaries', 'read_model_static_documents', 'read_model_static_document_queue',
      'read_model_static_membership_deltas', 'ro_workspace_stats', 'automerge_document_workspace',
      'read_model_registry_folds', 'read_model_registry_head_rotations',
    ]) {
      await database.pool.query(`DELETE FROM ${table} WHERE landscape_id = $1 AND version_id = $2`, [WS.landscapeId, WS.versionId])
    }
    await markStaticReadModelWorkspace(database.pool, WS, 'test')
    modelMeta = repo.create<ModelMetaDoc>({ registryInboxUrls: [], deletedDiagramIds: [] })
    head = repo.create<Shard>({ diagrams: {} })
    const base = repo.create<Shard>({ diagrams: { base1: meta('base1') } })
    root = repo.create<Root>({
      registrySummaryOnly: true, modelMetaUrl: modelMeta.url,
      shardUrls: [base.url, head.url], registryWriteUrl: head.url,
    })
    await registerStaticReadModelDocuments(database.pool, WS, [
      { documentId: root.documentId, kind: 'root' },
      { documentId: modelMeta.documentId, kind: 'model-meta' },
      { documentId: base.documentId, kind: 'registry' },
      { documentId: head.documentId, kind: 'registry-shard' },
    ])
    await (projector as unknown as { reloadDescriptors(): Promise<void> }).reloadDescriptors()
  }
  afterEach(async () => {
    await projector?.stop()
    if (previousCeiling === undefined) delete process.env.AM_REGISTRY_HEAD_CEILING
    else process.env.AM_REGISTRY_HEAD_CEILING = previousCeiling
  })

  async function dispatch(handle: DocHandle<unknown>, kind: string, instance = projector): Promise<void> {
    const internal = instance as unknown as {
      project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
    }
    await internal.project({ ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null }, handle)
  }

  /** A client's inbox, declared in ModelMeta as the bridge declares it. */
  async function inbox(...metas: Meta[]): Promise<DocHandle<Shard>> {
    const handle = repo.create<Shard>({ diagrams: Object.fromEntries(metas.map((m) => [m.id, m])), registryInbox: 1 })
    modelMeta.change((doc) => {
      doc.registryInboxUrls ??= []
      doc.registryInboxUrls.push(handle.url)
    })
    await dispatch(modelMeta, 'model-meta')
    return handle
  }

  const headIds = (handle: DocHandle<Shard>) => Object.keys(handle.doc()?.diagrams ?? {}).sort()
  const roDiagramIds = async () => (await database.pool.query<{ id: string }>(
    `SELECT id FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 ORDER BY id`,
    [WS.landscapeId, WS.versionId],
  )).rows.map((row) => row.id)
  const staticKind = async (documentId: string) => (await database.pool.query<{ kind: string }>(
    `SELECT kind FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
    [WS.landscapeId, WS.versionId, documentId],
  )).rows[0]?.kind ?? null
  const admittedTo = async (documentId: string) => (await database.pool.query<{ landscape_id: string; version_id: string }>(
    `SELECT landscape_id, version_id FROM automerge_document_workspace WHERE document_id = $1`, [documentId],
  )).rows[0] ?? null
  const queueRow = async (documentId: string) => (await database.pool.query<{ revision: string; projected_revision: string }>(
    `SELECT revision, projected_revision FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
    [WS.landscapeId, WS.versionId, documentId],
  )).rows[0] ?? null
  const ledger = async () => (await database.pool.query<{ diagram_id: string; source_document_id: string; head_document_id: string }>(
    `SELECT diagram_id, source_document_id, head_document_id FROM read_model_registry_folds
      WHERE landscape_id = $1 AND version_id = $2 ORDER BY diagram_id`,
    [WS.landscapeId, WS.versionId],
  )).rows
  const currentHead = async (): Promise<DocHandle<Shard>> => {
    const url = root.doc()?.registryWriteUrl
    expect(url, 'the root names a registry head').toBeTruthy()
    return repo.find<Shard>(url as AutomergeUrl)
  }

  // ── exit (5) ────────────────────────────────────────────────────────────
  it('(5) an inbox declared in ModelMeta is admitted, claimed, allow-listed and enrolled in the queue', async () => {
    const box = await inbox(meta('dg-a'))
    expect(await staticKind(box.documentId)).toBe('registry-inbox')
    expect(await admittedTo(box.documentId)).toEqual({ landscape_id: WS.landscapeId, version_id: WS.versionId })
    const queued = await queueRow(box.documentId)
    expect(queued, 'the inbox has a projection queue row').not.toBeNull()
    expect(Number(queued!.revision)).toBeGreaterThan(Number(queued!.projected_revision))
  })

  it('(5) an inbox url already registered under ANOTHER kind is never re-kinded', async () => {
    const other = repo.create<Shard>({ diagrams: {} })
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: other.documentId, kind: 'registry' }])
    modelMeta.change((doc) => { doc.registryInboxUrls!.push(other.url) })
    await dispatch(modelMeta, 'model-meta')
    expect(await staticKind(other.documentId)).toBe('registry')
  })

  // ── exit (3) ────────────────────────────────────────────────────────────
  it('(3) the fold writes the inbox entry into the head, the head pass serves it, and a re-fold changes nothing', async () => {
    const box = await inbox(meta('dg-a'))
    await dispatch(box, 'registry-inbox')
    expect(headIds(head)).toEqual(['dg-a'])
    expect(await ledger()).toEqual([{ diagram_id: 'dg-a', source_document_id: box.documentId, head_document_id: head.documentId }])
    await dispatch(head, 'registry-shard')
    expect(await roDiagramIds()).toEqual(['dg-a'])

    const heads = head.heads()
    await dispatch(box, 'registry-inbox')
    expect(head.heads(), 'an idempotent re-fold writes nothing').toEqual(heads)
    expect(Number((await queueRow(box.documentId))!.projected_revision)).toBeGreaterThan(0)
  })

  it('(3) a rename in the inbox is forwarded to the head the id lives in', async () => {
    const box = await inbox(meta('dg-a'))
    await dispatch(box, 'registry-inbox')
    box.change((doc) => { doc.diagrams['dg-a'].name = 'Renamed' })
    await dispatch(box, 'registry-inbox')
    expect(head.doc()?.diagrams['dg-a']?.name).toBe('Renamed')
  })

  it('(3) a deletion in the inbox is forwarded: the head drops it and so does ro_diagrams', async () => {
    const box = await inbox(meta('dg-a'), meta('dg-b'))
    await dispatch(box, 'registry-inbox')
    await dispatch(head, 'registry-shard')
    expect(await roDiagramIds()).toEqual(['dg-a', 'dg-b'])
    box.change((doc) => { delete doc.diagrams['dg-a'] })
    await dispatch(box, 'registry-inbox')
    expect(headIds(head)).toEqual(['dg-b'])
    await dispatch(head, 'registry-shard')
    expect(await roDiagramIds()).toEqual(['dg-b'])
    // The decision is kept, marked deleted, so no other inbox resurrects it.
    const { rows } = await database.pool.query<{ diagram_id: string; deleted: boolean }>(
      `SELECT diagram_id, deleted FROM read_model_registry_folds
        WHERE landscape_id = $1 AND version_id = $2 ORDER BY diagram_id`,
      [WS.landscapeId, WS.versionId],
    )
    expect(rows).toEqual([{ diagram_id: 'dg-a', deleted: true }, { diagram_id: 'dg-b', deleted: false }])
  })

  it('(3) two inboxes naming one id (one browser replaying into a newer inbox) fold it ONCE; the last edit wins', async () => {
    const first = await inbox(meta('dg-x'))
    await dispatch(first, 'registry-inbox')
    const second = await inbox(meta('dg-x', 'renamed after a rollover'))
    await dispatch(second, 'registry-inbox')
    expect(headIds(head)).toEqual(['dg-x'])
    expect(head.doc()?.diagrams['dg-x']?.name).toBe('renamed after a rollover')
    // The deletion is forwarded from the inbox that holds it now…
    second.change((doc) => { delete doc.diagrams['dg-x'] })
    await dispatch(second, 'registry-inbox')
    expect(headIds(head)).toEqual([])
    // …and the older inbox, still listing it UNCHANGED, cannot resurrect it.
    first.change((doc) => { doc.registryInbox = 1 })
    await dispatch(first, 'registry-inbox')
    expect(headIds(head)).toEqual([])
  })

  it('(3) the fold is EDGE-triggered: an unchanged inbox never reverts a later writer of the head', async () => {
    const box = await inbox(meta('dg-a'))
    await dispatch(box, 'registry-inbox')
    // An operator repair repoints the entry (repair-missing-diagram-documents).
    head.change((doc) => { doc.diagrams['dg-a'].docUrl = 'automerge:repaired' })
    box.change((doc) => { doc.diagrams['dg-other'] = meta('dg-other') })
    await dispatch(box, 'registry-inbox')
    expect(head.doc()?.diagrams['dg-a']?.docUrl).toBe('automerge:repaired')
    expect(headIds(head)).toEqual(['dg-a', 'dg-other'])
  })

  it('(3) a head the ledger names that does not resolve leaves the inbox pass OWED (no acknowledgement)', async () => {
    const box = await inbox(meta('dg-a'))
    await database.pool.query(
      `INSERT INTO read_model_registry_folds (landscape_id, version_id, diagram_id, source_document_id, head_document_id)
       VALUES ($1, $2, 'dg-a', $3, 'NoSuchHeadDocument')`,
      [WS.landscapeId, WS.versionId, box.documentId],
    )
    await dispatch(box, 'registry-inbox')
    expect(Number((await queueRow(box.documentId))!.projected_revision)).toBe(0)
  })

  it('I4: a fold that cannot finish (a head lost for good) RESTS instead of resolving everything on every tick', async () => {
    const box = await inbox(meta('dg-a'))
    const lost = generateAutomergeUrl().replace(/^automerge:/, '')
    await database.pool.query(
      `INSERT INTO read_model_registry_folds (landscape_id, version_id, diagram_id, source_document_id, head_document_id)
       VALUES ($1, $2, 'dg-a', $3, $4)`,
      [WS.landscapeId, WS.versionId, box.documentId, lost],
    )
    await dispatch(box, 'registry-inbox')
    expect(Number((await queueRow(box.documentId))!.projected_revision), 'owed').toBe(0)
    const find = vi.spyOn(repo, 'find')
    try {
      await (projector as unknown as { recoverChangedDocuments(): Promise<void> }).recoverChangedDocuments()
      // The recovery STARTS the pass and does not await it: give it the time
      // a resolve of the lost head takes (five tries, 250 ms apart).
      const deadline = Date.now() + 2_500
      while (!find.mock.calls.some(([url]) => String(url).includes(lost)) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(find.mock.calls.filter(([url]) => String(url).includes(lost)), 'the lost head is not asked for again at once').toEqual([])
    } finally {
      find.mockRestore()
    }
    expect(Number((await queueRow(box.documentId))!.projected_revision), 'still owed').toBe(0)
  })

  it('(3) an id already in a head (an older build wrote it there) is adopted, not copied into a second head', async () => {
    head.change((doc) => { doc.diagrams['dg-legacy'] = meta('dg-legacy') })
    await dispatch(head, 'registry-shard')
    const box = await inbox(meta('dg-legacy', 'from the inbox'))
    await dispatch(box, 'registry-inbox')
    expect(await ledger()).toEqual([{ diagram_id: 'dg-legacy', source_document_id: box.documentId, head_document_id: head.documentId }])
    expect(head.doc()?.diagrams['dg-legacy']?.name).toBe('from the inbox')
  })

  it('(3) during a takeover, a second cell folding the same inbox follows the ledger and duplicates nothing', async () => {
    // The first cell decided the head (ledger row) and died before writing it.
    // The row is written BEFORE the inbox is declared: declaring it enrols it,
    // and the enrolment TRIGGERS a fold it does not await — under CI load
    // that fold claimed `dg-a` first and this INSERT hit the ledger's key
    // (ci:local 2026-12-14, 20261214T230505Z).
    const box = repo.create<Shard>({ diagrams: { 'dg-a': meta('dg-a') }, registryInbox: 1 })
    const elsewhere = repo.create<Shard>({ diagrams: {} })
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: elsewhere.documentId, kind: 'registry-shard' }])
    await database.pool.query(
      `INSERT INTO read_model_registry_folds (landscape_id, version_id, diagram_id, source_document_id, head_document_id)
       VALUES ($1, $2, 'dg-a', $3, $4)`,
      [WS.landscapeId, WS.versionId, box.documentId, elsewhere.documentId],
    )
    modelMeta.change((doc) => {
      doc.registryInboxUrls ??= []
      doc.registryInboxUrls.push(box.url)
    })
    await dispatch(modelMeta, 'model-meta')
    const takeover = new StaticDeltaProjector(repo, database.pool)
    try {
      await (takeover as unknown as { reloadDescriptors(): Promise<void> }).reloadDescriptors()
      await dispatch(box, 'registry-inbox', takeover)
      await dispatch(box, 'registry-inbox', projector)
    } finally {
      await takeover.stop()
    }
    expect(headIds(elsewhere)).toEqual(['dg-a'])
    expect(headIds(head), 'never a second copy in the current head').toEqual([])
  })

  it('(3) the ledger is FIRST CLAIM WINS: a second cell\'s claim for the same id is a no-op', async () => {
    await insertFoldClaims(database.pool, WS, 'inbox-cell-a', [{ diagramId: 'dg-race', headDocumentId: 'head-a' }])
    await insertFoldClaims(database.pool, WS, 'inbox-cell-b', [{ diagramId: 'dg-race', headDocumentId: 'head-b' }])
    expect(await ledger()).toEqual([{ diagram_id: 'dg-race', source_document_id: 'inbox-cell-a', head_document_id: 'head-a' }])
  })

  // ── exit (2) ────────────────────────────────────────────────────────────
  it('(2) past the ceiling the SERVER rotates the head: claimed, allow-listed, enrolled, named by the root', async () => {
    const box = await inbox(meta('dg-1'), meta('dg-2'), meta('dg-3'), meta('dg-4'))
    await dispatch(box, 'registry-inbox')

    const next = await currentHead()
    expect(next.documentId).not.toBe(head.documentId)
    expect(headIds(head)).toEqual(['dg-1', 'dg-2', 'dg-3'])
    expect(headIds(next)).toEqual(['dg-4'])
    expect([...(root.doc()?.shardUrls ?? [])]).toContain(next.url)
    expect([...(root.doc()?.shardUrls ?? [])]).toContain(head.url)
    expect(await staticKind(next.documentId)).toBe('registry-shard')
    expect(await admittedTo(next.documentId)).toEqual({ landscape_id: WS.landscapeId, version_id: WS.versionId })
    const queued = await queueRow(next.documentId)
    expect(queued, 'the rotated head is ENROLLED in the projection queue').not.toBeNull()
    const { rows } = await database.pool.query<{ status: string }>(
      `SELECT status FROM read_model_registry_head_rotations WHERE landscape_id = $1 AND version_id = $2`,
      [WS.landscapeId, WS.versionId],
    )
    expect(rows.map((row) => row.status)).toEqual(['published'])

    await dispatch(head, 'registry-shard')
    await dispatch(next, 'registry-shard')
    expect(await roDiagramIds()).toEqual(['dg-1', 'dg-2', 'dg-3', 'dg-4'])
  })

  it('(2) two inboxes folded back to back never overfill a head (its content AND the ledger count as load)', async () => {
    const a = await inbox(meta('dg-a1'), meta('dg-a2'))
    const b = await inbox(meta('dg-b1'), meta('dg-b2'))
    await dispatch(a, 'registry-inbox')
    await dispatch(b, 'registry-inbox')
    const next = await currentHead()
    expect(next.documentId).not.toBe(head.documentId)
    expect(headIds(head).length).toBeLessThanOrEqual(3)
    expect([...headIds(head), ...headIds(next)].sort()).toEqual(['dg-a1', 'dg-a2', 'dg-b1', 'dg-b2'])
  })

  it('(2) a claim not yet written into the current head still counts against its ceiling', async () => {
    head.change((doc) => { doc.diagrams['dg-h1'] = meta('dg-h1') })
    await database.pool.query(
      `INSERT INTO read_model_registry_folds (landscape_id, version_id, diagram_id, source_document_id, head_document_id)
       VALUES ($1, $2, 'dg-pending1', 'OtherInbox', $3), ($1, $2, 'dg-pending2', 'OtherInbox', $3)`,
      [WS.landscapeId, WS.versionId, head.documentId],
    )
    const box = await inbox(meta('dg-new'))
    await dispatch(box, 'registry-inbox')
    expect(headIds(head)).toEqual(['dg-h1'])
    expect(headIds(await currentHead())).toEqual(['dg-new'])
  })

  it('(2) an ADMITTED rotation whose child never reached storage does not wedge the rotation', async () => {
    await database.pool.query(
      `INSERT INTO read_model_registry_head_rotations (landscape_id, version_id, old_document_id, new_document_id, new_url, status)
       VALUES ($1, $2, $3, 'NeverStoredChild', 'automerge:NeverStoredChild', 'admitted')`,
      [WS.landscapeId, WS.versionId, head.documentId],
    )
    const box = await inbox(meta('dg-1'), meta('dg-2'), meta('dg-3'), meta('dg-4'))
    await dispatch(box, 'registry-inbox')
    const next = await currentHead()
    expect(next.documentId).not.toBe(head.documentId)
    expect(headIds(next)).toEqual(['dg-4'])
    const { rows } = await database.pool.query<{ new_document_id: string; status: string }>(
      `SELECT new_document_id, status FROM read_model_registry_head_rotations
        WHERE landscape_id = $1 AND version_id = $2 ORDER BY created_at`,
      [WS.landscapeId, WS.versionId],
    )
    expect(rows).toEqual([
      { new_document_id: 'NeverStoredChild', status: 'superseded' },
      { new_document_id: next.documentId, status: 'published' },
    ])
  })

  it('(2) an ADMITTED rotation whose child is stored is RESUMED, not duplicated', async () => {
    const stored = repo.create<Shard>({ diagrams: {} })
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: stored.documentId, kind: 'registry-shard' }])
    await database.pool.query(
      `INSERT INTO read_model_registry_head_rotations (landscape_id, version_id, old_document_id, new_document_id, new_url, status)
       VALUES ($1, $2, $3, $4, $5, 'admitted')`,
      [WS.landscapeId, WS.versionId, head.documentId, stored.documentId, stored.url],
    )
    const box = await inbox(meta('dg-1'), meta('dg-2'), meta('dg-3'), meta('dg-4'))
    await dispatch(box, 'registry-inbox')
    expect((await currentHead()).documentId).toBe(stored.documentId)
    expect(headIds(stored)).toEqual(['dg-4'])
  })

  it('(2) a head an older build overfills DIRECTLY schedules a server rotation from its own pass', async () => {
    head.change((doc) => { for (const id of ['dg-1', 'dg-2', 'dg-3', 'dg-4']) doc.diagrams[id] = meta(id) })
    await dispatch(head, 'registry-shard')
    const deadline = Date.now() + 10_000
    while (root.doc()?.registryWriteUrl === head.url && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(root.doc()?.registryWriteUrl).not.toBe(head.url)
  })

  it('a cell that held the root before a rotation takes the new head when it takes the workspace over', async () => {
    await projector.stop()
    await database.pool.query('CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq')
    const storage = () => new PostgresStorageAdapter({ db: database.pool })
    await openWorkspace(new Repo({ network: [], storage: storage() }))
    await repo.flush()
    await database.pool.query('UPDATE versions SET root_url = $3 WHERE landscape_id = $1 AND id = $2', [WS.landscapeId, WS.versionId, root.url])
    const standby = new Repo({ network: [], storage: storage() })
    try {
      const held = await findReadyDocument<Root>(standby, root.url)
      const box = await inbox(meta('dg-1'), meta('dg-2'), meta('dg-3'), meta('dg-4'))
      await dispatch(box, 'registry-inbox')
      const next = await currentHead()
      expect(next.documentId, 'the server rotated the head').not.toBe(head.documentId)
      expect(held.doc().registryWriteUrl, 'nothing tells the standby').toBe(head.url)
      await evictWorkspaceDocumentCache(standby, database.pool, WS)
      expect(held.doc().registryWriteUrl).toBe(next.url)
      expect([...held.doc().shardUrls]).toContain(next.url)
    } finally {
      await database.pool.query("UPDATE versions SET root_url = 'automerge:root' WHERE landscape_id = $1 AND id = $2", [WS.landscapeId, WS.versionId])
      await standby.shutdown()
    }
  })

  it('(5) enrolment is LIVE: a declared inbox is folded without anyone dispatching it', async () => {
    await inbox(meta('dg-live'))
    const deadline = Date.now() + 10_000
    while (!headIds(head).includes('dg-live') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(headIds(head)).toEqual(['dg-live'])
  })

  it('(5) an inbox already claimed by ANOTHER workspace is not allow-listed here', async () => {
    const foreign = repo.create<Shard>({ diagrams: { 'dg-f': meta('dg-f') }, registryInbox: 1 })
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ('ls-other', 'v1', 'automerge:other') ON CONFLICT DO NOTHING`,
    )
    await database.pool.query(
      `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, 'ls-other', 'v1')`,
      [foreign.documentId],
    )
    modelMeta.change((doc) => { doc.registryInboxUrls!.push(foreign.url) })
    await dispatch(modelMeta, 'model-meta')
    expect(await staticKind(foreign.documentId)).toBeNull()
  })

  // ── milestone C ─────────────────────────────────────────

  /** Stamp every field of `entry` at `at` (a brand-new id, the client's rule). */
  const stampAll = (entry: Meta, at: number) => Object.fromEntries(Object.keys(entry).map((key) => [key, at]))
  /** An inbox whose entries carry their stamps from the FIRST change (the
   * client writes an entry and its stamps in one change). */
  async function stampedInbox(...items: Array<[Meta, Record<string, number>]>): Promise<DocHandle<Shard>> {
    const handle = repo.create<Shard & { editedAt: Record<string, Record<string, number>> }>({
      diagrams: Object.fromEntries(items.map(([m]) => [m.id, m])),
      registryInbox: 1,
      editedAt: Object.fromEntries(items.map(([m, stamps]) => [m.id, stamps])),
    })
    modelMeta.change((doc) => {
      doc.registryInboxUrls ??= []
      doc.registryInboxUrls.push(handle.url)
    })
    await dispatch(modelMeta, 'model-meta')
    return handle as unknown as DocHandle<Shard>
  }
  /** One client write: the field and its stamp in ONE change. */
  const rename = (handle: DocHandle<Shard>, id: string, name: string, at: number) => handle.change((doc) => {
    const inboxDoc = doc as Shard & { editedAt?: Record<string, Record<string, number>> }
    inboxDoc.diagrams[id].name = name
    inboxDoc.editedAt ??= {}
    inboxDoc.editedAt[id] ??= {}
    inboxDoc.editedAt[id].name = at
  })

  it('B1: a RE-PROMOTION keeps what each inbox contributed — an unchanged inbox resurrects and reverts nothing', async () => {
    const box = await inbox(meta('dg-x'), meta('dg-y'))
    await dispatch(box, 'registry-inbox')
    expect(headIds(head)).toEqual(['dg-x', 'dg-y'])
    // Demotion; a CLASSIC session (Paul) then edits the old head directly:
    // deletes X and renames Y.
    head.change((doc) => {
      delete doc.diagrams['dg-x']
      doc.diagrams['dg-y'].name = 'renamed by Paul'
    })
    // Re-promotion: the old head is a frozen baseline `registry` shard now and
    // a fresh head is minted; the reused inbox is allow-listed again.
    const fresh = repo.create<Shard>({ diagrams: {} })
    root.change((doc) => { doc.shardUrls.push(fresh.url); doc.registryWriteUrl = fresh.url })
    await markStaticReadModelWorkspace(database.pool, WS, 'test')
    await registerStaticReadModelDocuments(database.pool, WS, [
      { documentId: root.documentId, kind: 'root' },
      { documentId: modelMeta.documentId, kind: 'model-meta' },
      { documentId: head.documentId, kind: 'registry' },
      { documentId: fresh.documentId, kind: 'registry-shard' },
      { documentId: box.documentId, kind: 'registry-inbox' },
    ])
    await (projector as unknown as { reloadDescriptors(): Promise<void> }).reloadDescriptors()
    // Marie creates Z in the same inbox.
    box.change((doc) => { doc.diagrams['dg-z'] = meta('dg-z') })
    await dispatch(box, 'registry-inbox')

    expect(headIds(fresh), 'only the new creation is folded, never a copy of the old entries').toEqual(['dg-z'])
    expect(headIds(head)).toEqual(['dg-y'])
    expect(head.doc()?.diagrams['dg-y']?.name).toBe('renamed by Paul')
  })

  it('I1: the fold merges FIELD BY FIELD — an older build\'s concurrent edit of another field of the entry survives', async () => {
    const box = await stampedInbox([meta('dg-a'), stampAll(meta('dg-a'), 1_000)])
    await dispatch(box, 'registry-inbox')
    expect(headIds(head)).toEqual(['dg-a'])
    // An older build, concurrently with the next fold, repairs the docUrl on
    // ITS copy of the head (same history, a concurrent change).
    const older = repo.import<Shard>(A.save(head.doc() as A.Doc<Shard>))
    older.change((doc) => { doc.diagrams['dg-a'].docUrl = 'automerge:repaired' })
    rename(box, 'dg-a', 'Renamed', 2_000)
    await dispatch(box, 'registry-inbox')
    head.merge(older)
    expect(head.doc()?.diagrams['dg-a']?.name).toBe('Renamed')
    expect(head.doc()?.diagrams['dg-a']?.docUrl, 'the concurrent op is on the SAME map, not an orphaned one').toBe('automerge:repaired')
  })

  it('I1: two inboxes naming one id resolve by EDIT RECENCY, not arrival — an older rename folded last loses', async () => {
    const marie = await stampedInbox([meta('dg-x'), stampAll(meta('dg-x'), 1_000)])
    await dispatch(marie, 'registry-inbox')
    // Marie renames at t=3000 and it folds first; Paul's offline rename of
    // Marie's diagram was made EARLIER (t=2000) and arrives last. Paul's
    // inbox holds a copy whose only stamped field is the one he changed.
    rename(marie, 'dg-x', 'Marie, latest', 3_000)
    await dispatch(marie, 'registry-inbox')
    const paul = await stampedInbox([meta('dg-x', 'Paul, earlier'), { name: 2_000 }])
    await dispatch(paul, 'registry-inbox')
    expect(head.doc()?.diagrams['dg-x']?.name).toBe('Marie, latest')
    expect(headIds(head)).toEqual(['dg-x'])
  })

  it('I1: the same two writers in the REVERSE arrival order converge to the same entry', async () => {
    const marie = await stampedInbox([meta('dg-x'), stampAll(meta('dg-x'), 1_000)])
    await dispatch(marie, 'registry-inbox')
    const paul = await stampedInbox([meta('dg-x', 'Paul, earlier'), { name: 2_000 }])
    await dispatch(paul, 'registry-inbox')
    rename(marie, 'dg-x', 'Marie, latest', 3_000)
    await dispatch(marie, 'registry-inbox')
    expect(head.doc()?.diagrams['dg-x']?.name).toBe('Marie, latest')
  })

  it('I1: a fold whose acknowledgement failed is RETRIED without reverting a newer fold made meanwhile', async () => {
    const first = await stampedInbox([meta('dg-x'), stampAll(meta('dg-x'), 1_000)])
    await dispatch(first, 'registry-inbox')
    // The live projector listens to the inbox and would fold the next change
    // itself: only the yielding cell below may see it.
    await projector.stop()
    // Inbox A renames at t=5000; its pass writes the head, then its
    // acknowledgement transaction fails (every time, for that cell).
    rename(first, 'dg-x', 'A', 5_000)
    let injected = 0
    // Only promise-style `connect()` is wrapped; everything else is the pool's
    // own method bound to the pool (its `query` calls `this.connect(callback)`).
    const failing = new Proxy(database.pool, {
      get(target, property) {
        if (property === 'connect') {
          return async (...callback: unknown[]) => {
            if (callback.length) return (target.connect as (...args: unknown[]) => unknown)(...callback)
            const client = await target.connect()
            return new Proxy(client, {
              get(clientTarget, clientProperty, clientReceiver) {
                if (clientProperty !== 'query') return Reflect.get(clientTarget, clientProperty, clientReceiver)
                return async (sql: unknown, params?: unknown[]) => {
                  if (typeof sql === 'string' && sql.includes('INSERT INTO read_model_registry_fold_sources')) {
                    injected += 1
                    throw new Error('acknowledgement transaction lost (injected)')
                  }
                  return (clientTarget.query as (...args: unknown[]) => unknown).call(clientTarget, sql, params)
                }
              },
            })
          }
        }
        const value = Reflect.get(target, property, target) as unknown
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
      },
    })
    const yielding = new StaticDeltaProjector(repo, failing as typeof database.pool)
    try {
      await (yielding as unknown as { reloadDescriptors(): Promise<void> }).reloadDescriptors()
      await dispatch(first, 'registry-inbox', yielding).catch(() => undefined)
    } finally {
      await yielding.stop()
    }
    expect(injected, 'the injected failure fired').toBeGreaterThan(0)
    expect(head.doc()?.diagrams['dg-x']?.name, 'the yielded pass had written the head').toBe('A')
    // A healthy cell takes over. Inbox B renames LATER (t=6000) and folds.
    projector = new StaticDeltaProjector(repo, database.pool)
    await (projector as unknown as { reloadDescriptors(): Promise<void> }).reloadDescriptors()
    const second = await stampedInbox([meta('dg-x', 'B'), { name: 6_000 }])
    await dispatch(second, 'registry-inbox')
    expect(head.doc()?.diagrams['dg-x']?.name).toBe('B')
    // A's pass is retried: it must not revert B.
    await dispatch(first, 'registry-inbox')
    expect(head.doc()?.diagrams['dg-x']?.name).toBe('B')
  })

  it('M1: an inbox declared on a NON-summary static root is never enrolled, and the root gets no head', async () => {
    root.change((doc) => {
      doc.registrySummaryOnly = false
      delete doc.registryWriteUrl
    })
    const box = await inbox(meta('dg-a'))
    await dispatch(box, 'registry-inbox').catch(() => undefined)
    expect(await staticKind(box.documentId)).toBeNull()
    expect(root.doc()?.registryWriteUrl).toBeUndefined()
  })

  it('M1: a root naming a FROZEN (non registry-shard) document as its head is never written into', async () => {
    const frozen = repo.create<Shard>({ diagrams: {} })
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: frozen.documentId, kind: 'registry' }])
    root.change((doc) => { doc.registryWriteUrl = frozen.url })
    await (projector as unknown as { reloadDescriptors(): Promise<void> }).reloadDescriptors()
    const box = await inbox(meta('dg-a'))
    await dispatch(box, 'registry-inbox')
    expect(headIds(frozen)).toEqual([])
    const next = await currentHead()
    expect(next.documentId).not.toBe(frozen.documentId)
    expect(headIds(next)).toEqual(['dg-a'])
  })

  it('M2/I4: a rotation whose child cannot be STORED registers, claims and enrols nothing', async () => {
    const known = new Set([root.documentId, head.documentId, modelMeta.documentId])
    const realFlush = repo.flush.bind(repo)
    // Only the rotation flushes a document the test did not create: the child.
    const flush = vi.spyOn(repo, 'flush').mockImplementation(async (ids?: DocumentId[]) => {
      if (ids?.some((id) => !known.has(id))) throw new Error('storage refused the child (injected)')
      return realFlush(ids)
    })
    try {
      const box = await inbox(meta('dg-1'), meta('dg-2'), meta('dg-3'), meta('dg-4'))
      known.add(box.documentId)
      await dispatch(box, 'registry-inbox').catch(() => undefined)
    } finally {
      flush.mockRestore()
    }
    const { rows } = await database.pool.query<{ document_id: string }>(
      `SELECT document_id FROM read_model_static_documents
        WHERE landscape_id = $1 AND version_id = $2 AND kind = 'registry-shard' AND document_id <> $3`,
      [WS.landscapeId, WS.versionId, head.documentId],
    )
    expect(rows, 'no registered child that storage does not hold').toEqual([])
    const { rows: queued } = await database.pool.query<{ document_id: string }>(
      `SELECT queue.document_id FROM read_model_static_document_queue queue
        WHERE queue.landscape_id = $1 AND queue.version_id = $2
          AND NOT EXISTS (SELECT 1 FROM read_model_static_documents document
                           WHERE document.landscape_id = queue.landscape_id AND document.version_id = queue.version_id
                             AND document.document_id = queue.document_id)`,
      [WS.landscapeId, WS.versionId],
    )
    expect(queued).toEqual([])
    expect(root.doc()?.registryWriteUrl).toBe(head.url)
  })

  it('I5: an ADMITTED rotation the root does not name yet (crash before the pointer) is PUBLISHED by the recovery', async () => {
    const stored = repo.create<Shard>({ diagrams: {} })
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: stored.documentId, kind: 'registry-shard' }])
    await database.pool.query(
      `INSERT INTO read_model_registry_head_rotations (landscape_id, version_id, old_document_id, new_document_id, new_url, status)
       VALUES ($1, $2, $3, $4, $5, 'admitted')`,
      [WS.landscapeId, WS.versionId, head.documentId, stored.documentId, stored.url],
    )
    await projector.start()
    const deadline = Date.now() + 5_000
    while (root.doc()?.registryWriteUrl !== stored.url && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(root.doc()?.registryWriteUrl).toBe(stored.url)
    expect([...(root.doc()?.shardUrls ?? [])]).toContain(stored.url)
    await expect.poll(async () => (await database.pool.query<{ status: string }>(
      `SELECT status FROM read_model_registry_head_rotations WHERE landscape_id = $1 AND version_id = $2 AND new_document_id = $3`,
      [WS.landscapeId, WS.versionId, stored.documentId],
    )).rows[0]?.status, { timeout: 5_000 }).toBe('published')
  })

  it('I5: an ADMITTED rotation the root ALREADY names (durability unproven at the time) is marked published', async () => {
    const stored = repo.create<Shard>({ diagrams: {} })
    await registerStaticReadModelDocuments(database.pool, WS, [{ documentId: stored.documentId, kind: 'registry-shard' }])
    await database.pool.query(
      `INSERT INTO read_model_registry_head_rotations (landscape_id, version_id, old_document_id, new_document_id, new_url, status)
       VALUES ($1, $2, $3, $4, $5, 'admitted')`,
      [WS.landscapeId, WS.versionId, head.documentId, stored.documentId, stored.url],
    )
    root.change((doc) => { doc.registryWriteUrl = stored.url; doc.shardUrls.push(stored.url) })
    await projector.start()
    await expect.poll(async () => (await database.pool.query<{ status: string }>(
      `SELECT status FROM read_model_registry_head_rotations WHERE landscape_id = $1 AND version_id = $2 AND new_document_id = $3`,
      [WS.landscapeId, WS.versionId, stored.documentId],
    )).rows[0]?.status, { timeout: 5_000 }).toBe('published')
  })

  it('I5: the recovery CLOSES admitted rotations the root moved past — published if listed, superseded if not', async () => {
    const listed = repo.create<Shard>({ diagrams: {} })
    const unlisted = repo.create<Shard>({ diagrams: {} })
    root.change((doc) => { doc.shardUrls.push(listed.url) })
    await database.pool.query(
      `INSERT INTO read_model_registry_head_rotations (landscape_id, version_id, old_document_id, new_document_id, new_url, status)
       VALUES ($1, $2, 'SomeOlderHead', $3, $4, 'admitted'), ($1, $2, 'AnotherOlderHead', $5, $6, 'admitted')`,
      [WS.landscapeId, WS.versionId, listed.documentId, listed.url, unlisted.documentId, unlisted.url],
    )
    await projector.start()
    const status = async (documentId: string) => (await database.pool.query<{ status: string }>(
      `SELECT status FROM read_model_registry_head_rotations WHERE landscape_id = $1 AND version_id = $2 AND new_document_id = $3`,
      [WS.landscapeId, WS.versionId, documentId],
    )).rows[0]?.status
    await expect.poll(() => status(listed.documentId), { timeout: 5_000 }).toBe('published')
    await expect.poll(() => status(unlisted.documentId), { timeout: 5_000 }).toBe('superseded')
    expect(root.doc()?.registryWriteUrl, 'the head is not moved by a sweep').toBe(head.url)
  })

  it('B3: a pass with an inbox snapshot OLDER than the last fold plans nothing (no deletion from a stale copy)', async () => {
    const box = await inbox(meta('dg-a'))
    await dispatch(box, 'registry-inbox')
    // A sample taken before X: its plain content and its heads, as `project()` takes them.
    const stale = JSON.parse(JSON.stringify(box.doc())) as Shard
    const staleHeads = box.heads()
    box.change((doc) => { doc.diagrams['dg-x'] = meta('dg-x') })
    await dispatch(box, 'registry-inbox')
    expect(headIds(head)).toEqual(['dg-a', 'dg-x'])
    // The stale pass runs AFTER the fold of the newer sample (a pass that
    // waited, another cell's copy).
    const internal = projector as unknown as {
      foldRegistryInboxNow(descriptor: Record<string, unknown>, doc: unknown, revision: number, heads: string[]): Promise<void>
    }
    await internal.foldRegistryInboxNow(
      { ...WS, documentId: box.documentId, kind: 'registry-inbox', entityId: null, orgId: null }, stale, 99, staleHeads,
    )
    expect(headIds(head)).toEqual(['dg-a', 'dg-x'])
    const { rows } = await database.pool.query<{ deleted: boolean }>(
      `SELECT deleted FROM read_model_registry_folds WHERE landscape_id = $1 AND version_id = $2 AND diagram_id = 'dg-x'`,
      [WS.landscapeId, WS.versionId],
    )
    expect(rows).toEqual([{ deleted: false }])
  })

  it('(2) a summary root naming no head gets its first head from the SERVER', async () => {
    root.change((doc) => { delete doc.registryWriteUrl })
    const box = await inbox(meta('dg-1'))
    await dispatch(box, 'registry-inbox')
    const first = await currentHead()
    expect(first.documentId).not.toBe(head.documentId)
    expect(headIds(first)).toEqual(['dg-1'])
    expect(await staticKind(first.documentId)).toBe('registry-shard')
  })
})
