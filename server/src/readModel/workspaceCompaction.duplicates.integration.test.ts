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
import { Repo, type DocHandle } from '@automerge/automerge-repo'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { OVERLAY_COMPACTION_FOLD_MESSAGE } from './compaction.js'
import { AutomergeResidencyLeases } from '../automergeResidency.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { setWorkspaceDocumentsRegistrationForTest } from '../rbac/docScope.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { readProjectionAcknowledgement } from './compaction.js'
import { listDuplicateOverrides } from './modelEpochOverrides.js'
import { startReadModelProjector } from './projectorService.js'
import { ensureReadModelSchema } from './schema.js'
import { runWorkspaceCompaction, type WorkspaceCompactionDeps } from './workspaceCompaction.js'

/**
 * The nightly fold writes the head's copy of an element over the older
 * one, so what a user typed there is repaired BEFORE it: joined, or offered.
 * Real compaction, projector, storage and PostgreSQL.
 */

type Entity = Record<string, unknown>
type Shard = { objects: Record<string, Entity> }
const KEY = { landscapeId: 'ls-dup', versionId: 'v1' }
const X = { id: 'x', name: 'Before', type: 'system' }

describe.skipIf(!process.env.TEST_DATABASE_URL)('the nightly fold of a workspace that holds elements twice', () => {
  let db: IsolatedSchemaDb
  let restoreRegistration = () => {}
  const claim = (documentIds: readonly string[]) => db.pool.query(
    `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id)
     SELECT unnest($1::text[]), $2, $3 ON CONFLICT DO NOTHING`, [documentIds, KEY.landscapeId, KEY.versionId])

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(process.env.TEST_DATABASE_URL!, 'compaction_duplicates')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE automerge_storage (
        key text PRIMARY KEY, data bytea NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        arrival_seq bigint DEFAULT nextval('automerge_arrival_seq'));
      CREATE TABLE automerge_document_workspace (
        document_id text PRIMARY KEY, landscape_id text NOT NULL, version_id text NOT NULL, registered_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE scopes (kind text, landscape_id text, version_id text, org_id text)`)
    restoreRegistration = setWorkspaceDocumentsRegistrationForTest(async ({ documentIds }) => {
      await claim(documentIds)
      return { claimed: documentIds, alreadyOurs: [], foreign: [], missingVersion: false }
    })
    for (const method of ['log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => {})
  })
  afterAll(async () => {
    vi.restoreAllMocks()
    restoreRegistration()
    await db?.teardown()
  })
  beforeEach(async () => {
    await db.pool.query(`TRUNCATE automerge_storage, automerge_document_workspace, ro_objects, read_model_projection_state,
      read_model_change_events, read_model_document_watermarks, read_model_ordinary_head_retirements, read_model_model_epoch_overrides`)
  })

  /** The write head took its copy at second 1000; the older one is listed after it. */
  async function world(edits: { head?: Entity | null; late?: Entity; usual?: boolean }) {
    const repo = new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 0 })
    const at = (handle: DocHandle<Shard>, time: number, change: (objects: Record<string, Entity>) => void) =>
      handle.update((doc) => A.change(doc, { time }, (d) => { change(d.objects) }))
    const head = repo.create<Shard>({ objects: {} })
    const late = repo.create<Shard>({ objects: {} })
    for (const shard of [head, late]) at(shard, 1, (objects) => { objects[`other-${shard.documentId}`] = { id: `other-${shard.documentId}`, name: 'Other', type: 'system' } })
    at(late, 10, (objects) => { objects.x = { ...X } })
    if (edits.head !== null) at(head, 1000, (objects) => { objects.x = { ...X, ...edits.head } })
    at(late, 1500, (objects) => { Object.assign(objects.x!, edits.late) })
    const connHead = repo.create({ connections: {} })
    const meta = repo.create<Record<string, unknown>>({
      objectShardUrls: edits.usual ? [late.url, head.url] : [head.url, late.url], editsObjectShardUrls: [head.url], editsObjectShardUrl: head.url,
      connectionShardUrls: [connHead.url], editsConnectionShardUrls: [connHead.url], editsConnectionShardUrl: connHead.url, groups: {},
    })
    const registry = repo.create({ diagrams: {} })
    const root = repo.create({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [registry.url] })
    await repo.flush()
    await claim([head, late, connHead, meta, registry, root].map((handle) => String(handle.documentId)))

    let instance: string | null = null
    let stop: (() => void) | null = null
    let releases = 0
    let onRelease = () => {}
    const fleet = {
      isResident: () => stop !== null,
      ensure: async () => {
        stop ??= await startReadModelProjector(repo, root.url, db.pool, KEY, undefined, 0, undefined, undefined, undefined, (id) => { instance = id })
        return true
      },
      release: () => { releases += 1; stop?.(); stop = null; onRelease() },
      endCompactionWindow: () => {},
      residentProjectorInstanceId: () => instance,
    } satisfies WorkspaceCompactionDeps['fleet']
    await fleet.ensure()
    const deps: WorkspaceCompactionDeps = {
      repo, rootUrl: root.url, db: db.pool, fleet, connect: () => db.pool.connect(),
      ownership: { owns: () => true }, isShuttingDown: () => false, log: () => {}, warn: () => {},
    }
    return {
      repo, head, late, meta, at,
      releases: () => releases,
      onRelease: (then: () => void) => { onRelease = then },
      stop: () => { stop?.(); stop = null },
      async compact(over: Partial<WorkspaceCompactionDeps> = {}) {
        for (;;) {
          await expect.poll(async () => (await readProjectionAcknowledgement(db.pool, KEY)).acknowledged, { timeout: 15_000 }).toBe(true)
          const outcome = await runWorkspaceCompaction(KEY, { ...deps, ...over })
          // The projection of an earlier write can start in between.
          if (outcome.result.skippedReason !== 'projection_not_acknowledged') return outcome
        }
      },
    }
  }
  const offered = async () => (await listDuplicateOverrides(db.pool, KEY)).map((row) => [row.path.join('.'), row.lateValue, row.currentValueAtForward])
  const served = async () => (await db.pool.query<{ data: Entity }>(
    `SELECT data FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'x'`, [KEY.landscapeId, KEY.versionId])).rows[0]?.data

  it('keeps what the user typed in the older copy: joined, or offered', async () => {
    const t = await world({ head: { name: 'AI' }, late: { name: 'user', description: 'user' } })
    try {
      const outcome = await t.compact()
      expect(outcome.result.skippedReason).toBeUndefined()
      expect(outcome.result.objectsFolded).toBeGreaterThan(0)
      expect(t.late.doc()!.objects.x).toEqual({ ...X, name: 'AI', description: 'user' })
      expect(await offered()).toEqual([['objects.x.name', 'user', 'AI']])
      expect(await served()).toMatchObject({ name: 'AI', description: 'user' })

      // Again: nothing new. Then an old tab writes in the older copy.
      await t.compact()
      expect(await offered()).toHaveLength(1)
      t.late.change((doc) => { doc.objects.x!.description = 'old tab' })
      await t.repo.flush()
      await t.compact()
      // Shown if the fold had cleared the head's copy, offered if it had kept it.
      const shown = (await served())!.description
      expect([shown, ...(await offered()).map(([, value]) => value)]).toContain('old tab')
      expect(await offered()).toContainEqual(['objects.x.name', 'user', 'AI'])
    } finally { t.stop() }
  })

  it('does not fold when the repair was stopped: nothing detached, the next pass finishes', async () => {
    const t = await world({ head: { name: 'AI' }, late: { name: 'user', description: 'user' } })
    try {
      // The lease goes once the offer is stored, before the head is written.
      let owned = true
      const connect = async () => {
        const client = await db.pool.connect()
        const query = async (text: string, values?: unknown[]) => {
          const result = await client.query(text, values)
          if (text === 'COMMIT') owned = false
          return result
        }
        return { query, release: (error?: Error) => client.release(error) } as never
      }
      const stopped = await t.compact({ connect, ownership: { owns: () => owned } })
      expect(stopped).toMatchObject({ result: { skippedReason: 'duplicate_repair_pending', objectsFolded: 0 }, reattach: 'not_detached' })
      expect(t.releases()).toBe(0)
      expect(t.late.doc()!.objects.x).toEqual({ ...X, name: 'user', description: 'user' })
      expect(await offered()).toHaveLength(1)
      expect((await t.compact()).result.skippedReason).toBeUndefined()
      expect(t.late.doc()!.objects.x).toEqual({ ...X, name: 'AI', description: 'user' })
      expect(await offered()).toHaveLength(1)
    } finally { t.stop() }
  })

  it('does not repair nor fold on a server another one has replaced', async () => {
    for (const late of [{ name: 'user' }, { description: 'user' }]) {
      const t = await world({ head: { name: 'AI' }, late })
      try {
        await expect.poll(async () => (await readProjectionAcknowledgement(db.pool, KEY)).acknowledged, { timeout: 15_000 }).toBe(true)
        await db.pool.query(`UPDATE read_model_projection_state SET write_fence = 'another server'`)
        expect((await t.compact()).result.skippedReason).toBe('duplicate_repair_pending')
        expect(t.head.doc()!.objects.x).toEqual({ ...X, name: 'AI' })
        expect(t.late.doc()!.objects.x).toEqual({ ...X, ...late })
        expect(await offered()).toEqual([])
      } finally { t.stop() }
    }
  })

  it('keeps what a tab that was offline typed in a base shard in its usual place', async () => {
    const t = await world({ head: { name: 'AI' }, late: { name: 'user', description: 'user' }, usual: true })
    try {
      expect(await served()).toEqual({ ...X, name: 'AI' })
      expect((await t.compact()).result).toMatchObject({ objectsFolded: 2, objectsKept: 0 })
      expect(t.late.doc()!.objects.x).toEqual({ ...X, name: 'AI', description: 'user' })
      expect(t.head.doc()!.objects.x).toBeUndefined()
      expect(await offered()).toEqual([['objects.x.name', 'user', 'AI']])
      expect(A.getAllChanges(t.late.doc()!).map((change) => A.decodeChange(change).message)).toContain(OVERLAY_COMPACTION_FOLD_MESSAGE)
    } finally { t.stop() }
  })

  it('does not fold a copy that reaches the head after the repair, nor over a base shard listed since', async () => {
    const t = await world({ head: null, late: { name: 'user' } })
    try {
      const listed = t.repo.create<Shard>({ objects: {} })
      t.at(listed, 1500, (objects) => { objects.z = { id: 'z', name: 'user', type: 'system' } })
      t.at(t.head, 1000, (objects) => { objects.z = { id: 'z', name: 'AI', type: 'system' } })
      await t.repo.flush()
      await claim([String(listed.documentId)])
      t.onRelease(() => {
        t.at(t.head, 1000, (objects) => { objects.x = { ...X, description: 'stale tab' } })
        t.meta.change((d) => { (d.objectShardUrls as string[]).push(listed.url) })
      })
      expect((await t.compact()).result).toMatchObject({ objectsKept: 2 })
      expect(t.late.doc()!.objects.x).toEqual({ ...X, name: 'user' })
      expect(t.head.doc()!.objects.x).toMatchObject({ description: 'stale tab' })
      expect(listed.doc()!.objects.z).toMatchObject({ name: 'user' })
    } finally { t.stop() }
  })

  it('does not write over what an old tab types between the repair and the fold', async () => {
    const t = await world({ head: { name: 'AI' } })
    try {
      t.at(t.head, 1100, (objects) => { objects.y = { id: 'y', name: 'AI', type: 'system' } })
      t.at(t.late, 1200, (objects) => { objects.y = { id: 'y', name: 'Before', type: 'system' } })
      // After the repair, before the fold reads the shards.
      t.onRelease(() => t.at(t.late, 3000, (objects) => { objects.x!.description = 'old tab' }))
      const { result } = await t.compact()
      expect(result).toMatchObject({ objectsFolded: 2, objectsKept: 1 })
      expect(t.late.doc()!.objects.x).toEqual({ ...X, description: 'old tab' })
      expect(t.late.doc()!.objects.y).toMatchObject({ name: 'AI' })
      expect(await served()).toEqual({ ...X, name: 'AI' })
      // The next pass repairs it, then folds it.
      t.onRelease(() => {})
      await t.compact()
      const kept = [(await served())!.description, ...(await offered()).map(([, value]) => value)]
      expect(kept).toContain('old tab')
    } finally { t.stop() }
  })

  it('leaves alone the collection of a document with a part missing, without stopping the pass', async () => {
    const t = await world({ head: { name: 'AI' }, late: { name: 'user' } })
    try {
      const before = A.change(A.clone(t.late.doc()!), (doc) => { doc.objects.x!.status = 'one' })
      const after = A.change(before, (doc) => { doc.objects.x!.status = 'two' })
      t.late.update((doc) => A.applyChanges(doc, A.getChanges(before, after))[0])
      expect(A.getMissingDeps(t.late.doc()!, []), 'control: a part is missing').toHaveLength(1)
      const outcome = await t.compact()
      expect(outcome.result).toMatchObject({ objectsFolded: 0, incompleteCollections: ['objects'] })
      expect(outcome.result.skippedReason).toBeUndefined()
      expect(t.late.doc()!.objects.x!.name).toBe('user')
      expect(await offered()).toEqual([])
    } finally { t.stop() }
  })

  it('takes again an element that moved during the analysis, and does not fold while one keeps moving', async () => {
    const t = await world({ head: { name: 'AI' }, late: { name: 'user', description: 'user' } })
    try {
      let moves = 0
      let until = 1
      const connect = async () => {
        const client = await db.pool.connect()
        const query = async (text: string, values?: unknown[]) => {
          if (text === 'COMMIT' && moves < until) {
            moves += 1
            t.at(t.head, 2000 + moves, (objects) => { objects.x!.status = `status ${moves}` })
          }
          return client.query(text, values)
        }
        return { query, release: (error?: Error) => client.release(error) } as never
      }
      until = 100
      expect((await t.compact({ connect })).result.skippedReason).toBe('duplicate_repair_pending')
      expect(t.releases()).toBe(0)
      until = moves + 1
      expect((await t.compact({ connect })).result.skippedReason).toBeUndefined()
      expect(t.late.doc()!.objects.x).toEqual({ ...X, name: 'AI', description: 'user', status: `status ${moves}` })
    } finally { t.stop() }
  })

  // The projector the pass has just stopped had a lookup of the same document
  // under way: it unloads what it finds, unless somebody else was given it.
  it('folds into a shard the stopped projector was still looking for', async () => {
    const t = await world({ head: { name: 'AI' } })
    const residency = new AutomergeResidencyLeases(t.repo)
    const find = t.repo.find.bind(t.repo)
    try {
      let stopped = false
      let unloads = 0
      t.onRelease(() => { stopped = true })
      vi.spyOn(t.repo, 'find').mockImplementation((async (...args: Parameters<Repo['find']>) => {
        const first = stopped && args[0] === t.late.url && unloads++ === 0
        // Not in memory: the stopped projector's lookup is what brings it back.
        if (first) await t.repo.removeFromCache(t.late.documentId)
        const theirs = first ? residency.lookingUp('stopped-projector', () => find(...args)) : null
        const handle = await find(...args)
        if (theirs) {
          expect(await theirs, 'control: one read for both').toBe(handle)
          residency.unloadFound(handle, 'stopped-projector')
        }
        return handle
      }) as Repo['find'])
      const { result } = await t.compact()
      expect(result.skippedReason).toBeUndefined()
      expect(unloads, 'control: the stopped projector and the pass had it at once').toBeGreaterThan(0)
      await residency.drain()
      const stored = await new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [] }).find<Shard>(t.late.url)
      expect(stored.doc().objects.x, 'the folded edit, cleared from the head, is in storage').toMatchObject({ name: 'AI' })
    } finally { t.stop() }
  })
})
