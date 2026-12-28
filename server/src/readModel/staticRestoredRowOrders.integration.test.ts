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
import { roConnection, roObject } from './queries.js'
import { writeStaticBaselineEntities } from './staticBaselineStore.js'
import { rebuildWorkspaceStats } from './derivedStats.js'
import { syncDiagrams } from './projector.js'

/**
 * The orders and the side effects of the repair
 * that `staticRestoredRow.integration.test.ts` does not hold (what a lift does
 * to counts, groups, tags and renders; two changes crossing; what is written
 * between the proof and the transaction; seeded random sequences).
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

describe.skipIf(!CONNECTION)('an entity put back after its deletion: orders and side effects', () => {
  let db: IsolatedSchemaDb
  let serial = 0
  let debounce = 20
  let WS = { landscapeId: 'ls-restored-orders-0', versionId: 'v1' }
  let lives: Life[] = []

  interface Life { repo: Repo; projector: StaticDeltaProjector; internal: Internal }

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'static_restored_orders')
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
    WS = { landscapeId: `ls-restored-orders-${serial}`, versionId: 'v1' }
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
    storage: new PostgresStorageAdapter({ db: db.pool, trackStaticReadModel: true }), network: [], saveDebounceRate: Number(debounce),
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
  const lift = async (w: Awaited<ReturnType<typeof rotated>>) => {
    w.meta.change((doc) => { doc.deletedObjectIds.splice(doc.deletedObjectIds.indexOf('o1'), 1) })
    await w.life.repo.flush([w.meta.documentId])
    await still()
  }


  const count = async () => (await rowsOf(`SELECT object_count::int AS objects, connection_count::int AS connections, root_object_count::int AS roots, group_count::int AS groups
    FROM ro_workspace_stats WHERE landscape_id = $1 AND version_id = $2`))[0]
  type AnyHead = DocHandle<Record<string, unknown> & { connections: Record<string, Entity> }>
  async function connectionHead(w: Awaited<ReturnType<typeof rotated>>, connections: Record<string, Entity>) {
    const head = w.life.repo.create({ connections, writeHeadVersion: 2, writeBatchIds: ['b-c'] }) as unknown as AnyHead
    await registerStaticReadModelDocuments(db.pool, WS, [{ documentId: head.documentId, kind: 'connection-overlay' }])
    head.change((doc) => { doc.touched = true })
    w.meta.change((doc) => { doc.editsConnectionShardUrls = [head.url]; doc.editsConnectionShardUrl = head.url; doc.deletedConnectionIds = [] })
    await w.life.repo.flush()
    return head
  }
  const dump = async () => ({
    stats: await count(),
    objects: await rowsOf(`SELECT id, name, parent_id, effective_parent_id, data FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 ORDER BY id`),
    connections: await rowsOf(`SELECT id, data FROM ro_connections WHERE landscape_id=$1 AND version_id=$2 ORDER BY id`),
    connectionStats: await rowsOf(`SELECT connection_id, diagram_count, from_name, to_name FROM ro_connection_stats WHERE landscape_id=$1 AND version_id=$2 ORDER BY 1`),
    children: await rowsOf(`SELECT object_id, child_count FROM ro_object_child_stats WHERE landscape_id=$1 AND version_id=$2 AND child_count > 0 ORDER BY 1`),
    members: await rowsOf(`SELECT group_id, object_id FROM ro_group_objects WHERE landscape_id=$1 AND version_id=$2 ORDER BY 1,2`),
    tags: await rowsOf(`SELECT object_id, tag_id FROM ro_object_tags WHERE landscape_id=$1 AND version_id=$2 ORDER BY 1,2`),
  })
  async function rich() {
    const w = await rotated(true)
    w.current.change((doc) => {
      doc.objects.p = { id: 'p', name: 'Parent', type: 'system', tagIds: ['t1'] }
      doc.objects.k = { id: 'k', name: 'Kid', type: 'app', parentId: 'p' }
      doc.objects.k2 = { id: 'k2', name: 'Kid2', type: 'app', parentId: 'p' }
      doc.writeBatchIds!.push('b-rich')
    })
    await w.life.repo.flush()
    await connectionHead(w, { c1: { id: 'c1', label: 'x', fromId: 'p', toId: 'o1' }, c2: { id: 'c2', label: 'y', fromId: 'k', toId: 'p' } })
    w.meta.change((doc) => { (doc.groups as Record<string, unknown>).g = { id: 'g', name: 'G', objectIds: ['p', 'o1'] } })
    await w.life.repo.flush()
    await still()
    await syncDiagrams(db.pool, WS, null, [{ id: 'd1', name: 'D', type: 'context', objectIds: ['p', 'k', 'o1'], connectionIds: ['c1', 'c2'], groupIds: [] } as never])
    return w
  }
  const tombs = async (w: Awaited<ReturnType<typeof rotated>>, objects: string[], connections: string[]) => {
    w.meta.change((doc) => {
      doc.deletedObjectIds.splice(0, doc.deletedObjectIds.length, ...objects)
      const c = doc.deletedConnectionIds as string[]; c.splice(0, c.length, ...connections)
    })
    await w.life.repo.flush([w.meta.documentId])
    await still()
  }

  for (const [name, objects, connections] of [
    ['parent alone', ['p'], []], ['kid alone', ['k'], []], ['parent, kids, connections', ['p', 'k', 'k2'], ['c1', 'c2']],
    ['group member and connection', ['o1'], ['c1']],
  ] as [string, string[], string[]][]) {
    it(`the derived tables, by the ModelMeta pass: ${name}`, async () => {
      const w = await rich()
      const before = await dump()
      await tombs(w, objects, connections)
      expect((await dump()).objects, 'control: gone').not.toEqual(before.objects)
      await tombs(w, [], [])
      const now = await dump()
      const bare = (d: typeof now) => ({ ...d, connectionStats: d.connectionStats.map(({ diagram_count, ...row }) => (void diagram_count, row)) })
      expect(bare(now)).toEqual(bare(before))
    }, 60_000)
    it(`the derived tables, by the tick (lift while stopped): ${name}`, async () => {
      const w = await rich()
      const before = await dump()
      await tombs(w, objects, connections)
      await w.life.projector.stop()
      w.meta.change((doc) => { doc.deletedObjectIds.splice(0); (doc.deletedConnectionIds as string[]).splice(0) })
      await w.life.repo.flush([w.meta.documentId])
      const life = await boot(); await still()
      // The queue says nothing of the repair: its search has begun, then ended.
      await until('the tick has searched', async () => guts(life).missingRowsCheckedAt.size > 0)
      await (life.projector as unknown as { retiredRepairChain: Promise<void> }).retiredRepairChain; await still()
      const now = await dump()
      const bare = (d: typeof now) => ({ ...d, connectionStats: d.connectionStats.map(({ diagram_count, ...row }) => (void diagram_count, row)) })
      expect(bare(now)).toEqual(bare(before))
    }, 60_000)
  }

  it('lift first, then the entity written again with another value (comparison)', async () => {
    const w = await rich()
    await tombs(w, ['p'], ['c1'])
    await tombs(w, [], [])
    w.current.change((doc) => { doc.objects.p = { id: 'p', name: 'Parent2', type: 'system' }; doc.writeBatchIds!.push('b-again') })
    await w.life.repo.flush(); await still()
    expect((await served('p'))?.name).toBe('Parent2')
  }, 60_000)

  /** The head's write queued behind another publish, the ModelMeta pass installed meanwhile. */
  async function raced(value: Entity) {
    const w = await deleted()
    const desc = w.life.internal.descriptors.get(w.ids.meta)!
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const busy = w.life.internal.transactionOnly(desc, async () => { await gate })
    w.current.change((doc) => { doc.objects.o1 = value; doc.writeBatchIds!.push('b-undo') })
    await w.life.repo.flush([w.current.documentId])
    await pause(500)
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) })
    await w.life.repo.flush([w.meta.documentId])
    await pause(500)
    release(); await busy
    await still()
    return w
  }
  it('undone while the workspace tail is held, then the entity edited back to v1', async () => {
    const w = await raced({ ...O1, name: 'V2' })
    expect((await served())?.name, 'control: v2').toBe('V2')
    w.current.change((doc) => { doc.objects.o1!.name = 'Before'; doc.writeBatchIds!.push('b-back') })
    await w.life.repo.flush(); await still()
    expect(await owed()).toEqual([])
    expect((await served())?.name).toBe('Before')
  }, 60_000)
  it('undone while the workspace tail is held, then back to the first value, keys in the order of jsonb', async () => {
    const w = await rotated(true)
    w.current.change((doc) => { doc.objects.s = { id: 's', name: 'V1', type: 'app' }; doc.writeBatchIds!.push('b-s') })
    await w.life.repo.flush(); await still()
    w.meta.change((doc) => { doc.deletedObjectIds.push('s') }); await w.life.repo.flush(); await still()
    expect(await served('s')).toBeUndefined()
    const desc = w.life.internal.descriptors.get(w.ids.meta)!
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const busy = w.life.internal.transactionOnly(desc, async () => { await gate })
    w.current.change((doc) => { doc.objects.s!.name = 'V2'; doc.writeBatchIds!.push('b-undo') })
    await w.life.repo.flush(); await pause(500)
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) }); await w.life.repo.flush(); await pause(500)
    release(); await busy; await still()
    expect((await served('s'))?.name, 'control: undone').toBe('V2')
    w.current.change((doc) => { doc.objects.s!.name = 'V1'; doc.writeBatchIds!.push('b-back') })
    await w.life.repo.flush(); await still()
    const end = (await served('s'))?.name
    w.current.change((doc) => { doc.objects.z = { id: 'z', name: 'Z', type: 'app' }; doc.writeBatchIds!.push('b-z') })
    await w.life.repo.flush(); await still()
    const after = (await served('s'))?.name
    await w.life.projector.stop(); await boot(); await still()
    expect([end, after, (await served('s'))?.name], 'edited, another edit, restarted').toEqual(['V1', 'V1', 'V1'])
  }, 60_000)
  it('undone while the workspace tail is held, then v3', async () => {
    const w = await raced({ ...O1, name: 'V2' })
    w.current.change((doc) => { doc.objects.o1!.name = 'V3'; doc.writeBatchIds!.push('b-back') })
    await w.life.repo.flush(); await still()
    expect((await served())?.name).toBe('V3')
  }, 60_000)
  it('undone while the workspace tail is held, then the entry removed from the head', async () => {
    const w = await raced({ ...O1, name: 'V2' })
    w.current.change((doc) => { delete doc.objects.o1; doc.writeBatchIds!.push('b-rm') })
    await w.life.repo.flush(); await still()
    const end = (await served())?.name
    await w.life.projector.stop(); await boot(); await still()
    expect(end, 'the retired head value').toBe('Before')
  }, 60_000)

  it('control, tail free: undone, then the entry removed from the head', async () => {
    const w = await deleted()
    w.current.change((doc) => { doc.objects.o1 = { ...O1, name: 'V2' }; doc.writeBatchIds!.push('b-undo') })
    await w.life.repo.flush([w.current.documentId]); await still(); await lift(w)
    w.current.change((doc) => { delete doc.objects.o1; doc.writeBatchIds!.push('b-rm') })
    await w.life.repo.flush(); await still()
    expect((await served())?.name).toBe('Before')
  }, 60_000)

  for (const [what, before] of [['an older value', true], ['no entry', false]] as const) {
    it(`undone while the tail is held, the head rotated before the repair, memory holding ${what}: the undone value stays`, async () => {
      const w = await rotated(true)
      const id = before ? 's' : 'n'
      w.current.change((doc) => { doc.objects.s = { id: 's', name: 'V1', type: 'app' }; doc.writeBatchIds!.push('b-s') })
      await w.life.repo.flush(); await still()
      w.meta.change((doc) => { doc.deletedObjectIds.push(id) }); await w.life.repo.flush(); await still()
      expect(await served(id), 'control: deleted').toBeUndefined()
      // The repair waits until the head has rotated.
      const g = guts(w.life); const proven = g.provenRows.bind(w.life.projector)
      let rotatedNow!: () => void
      const rotation = new Promise<void>((resolve) => { rotatedNow = resolve })
      g.provenRows = async (...a) => { await rotation; return proven(...a) }
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const busy = w.life.internal.transactionOnly(w.life.internal.descriptors.get(w.ids.meta)!, async () => { await gate })
      w.current.change((doc) => { doc.objects[id] = { id, name: 'V2', type: 'app' }; doc.writeBatchIds!.push('b-undo') })
      await w.life.repo.flush(); await pause(500)
      w.meta.change((doc) => { doc.deletedObjectIds.splice(0) }); await w.life.repo.flush(); await pause(500)
      release(); await busy; await still()
      expect(await served(id), 'control: the repair has not run').toBeUndefined()
      await rotateTo(w.meta, w.next); await w.life.repo.flush(); await still()
      rotatedNow(); await until('the row is back', async () => (await served(id))?.name === 'V2'); await still()
      w.next.change((doc) => { doc.objects.z = { id: 'z', name: 'Z', type: 'app' }; doc.writeBatchIds!.push('b-z') })
      await w.life.repo.flush(); await still()
      expect((await served('z'))?.name).toBe('Z')
      expect((await served(id))?.name).toBe('V2')
      // And written, then taken out of the new head: what the retired one holds is served.
      w.next.change((doc) => { doc.objects[id] = { id, name: 'V3', type: 'app' }; doc.writeBatchIds!.push('b-3') })
      await w.life.repo.flush(); await still()
      expect((await served(id))?.name).toBe('V3')
      w.next.change((doc) => { delete doc.objects[id]; doc.writeBatchIds!.push('b-4') })
      await w.life.repo.flush(); await still()
      expect((await served(id))?.name).toBe('V2')
    }, 60_000)
  }

  it('a row to revise is read after the publish the replaced head had already queued', async () => {
    const w = await rotated(true)
    w.current.change((doc) => { doc.objects.s = { id: 's', name: 'V1', type: 'app' }; doc.writeBatchIds!.push('b-s') })
    await w.life.repo.flush(); await still()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const busy = w.life.internal.transactionOnly(w.life.internal.descriptors.get(w.ids.meta)!, async () => { await gate })
    // Its pass moves memory to V2 and queues its publish behind the gate.
    w.current.change((doc) => { doc.objects.s!.name = 'V2'; doc.writeBatchIds!.push('b-v2') })
    await w.life.repo.flush(); await pause(500)
    await rotateTo(w.meta, w.next); await w.life.repo.flush(); await pause(500)
    // As a repair queued ahead of that publish leaves it.
    const inner = w.life.projector as unknown as { rowsToRevise: Map<string, Map<string, unknown>>; currentOverlayDocumentIds: Map<string, { object?: string }> }
    const workspace = [...inner.currentOverlayDocumentIds.keys()][0]!
    expect(inner.currentOverlayDocumentIds.get(workspace)!.object, 'control: the head has changed').toBe(w.ids.next)
    inner.rowsToRevise.set(`${workspace}\u0000object`, new Map([['s', { id: 's', name: 'V1', type: 'app' }]]))
    w.next.change((doc) => { doc.objects.z = { id: 'z', name: 'Z', type: 'app' }; doc.writeBatchIds!.push('b-z') })
    await w.life.repo.flush(); await pause(500)
    expect((await served('s'))?.name, 'control: not published yet').toBe('V1')
    release(); await busy; await still()
    expect([(await served('s'))?.name, (await served('z'))?.name]).toEqual(['V2', 'Z'])
    expect(inner.rowsToRevise.get(`${workspace}\u0000object`)?.size, 'taken').toBe(0)
  }, 60_000)

  it('restored from the baseline while memory still holds the removed entry: an edit back to that entry is served', async () => {
    const w = await rotated(true)
    await writeStaticBaselineEntities(db.pool, WS, 'object', 'test', [{ entityId: 's', data: { id: 's', name: 'Base', type: 'app' } }])
    w.current.change((doc) => { doc.objects.s = { id: 's', name: 'V1', type: 'app' }; doc.writeBatchIds!.push('b-s') })
    await w.life.repo.flush(); await still()
    w.meta.change((doc) => { doc.deletedObjectIds.push('s') }); await w.life.repo.flush(); await still()
    expect(await served('s'), 'control: deleted').toBeUndefined()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const busy = w.life.internal.transactionOnly(w.life.internal.descriptors.get(w.ids.meta)!, async () => { await gate })
    w.current.change((doc) => { delete doc.objects.s; doc.writeBatchIds!.push('b-rm') })
    await w.life.repo.flush(); await pause(500)
    // The head's next pass is itself the edit back: none runs in between.
    const inner = w.life.internal; const trigger = inner.trigger.bind(w.life.projector)
    inner.trigger = (descriptor, handle, immediate) => (handle.documentId === w.current.documentId ? undefined : trigger(descriptor, handle, immediate))
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) }); await w.life.repo.flush(); await pause(500)
    release(); await busy
    await until('the baseline value is back', async () => (await served('s'))?.name === 'Base')
    w.current.change((doc) => { doc.objects.s = { id: 's', name: 'V1', type: 'app' }; doc.writeBatchIds!.push('b-back') })
    inner.trigger = trigger
    await w.life.repo.flush(); await still()
    expect((await served('s'))?.name).toBe('V1')
  }, 60_000)

  it('edited back while the repair is queued: the head runs again by itself and the edit is served', async () => {
    const w = await rotated(true)
    w.current.change((doc) => { doc.objects.s = { id: 's', name: 'V1', type: 'app' }; doc.writeBatchIds!.push('b-s') })
    await w.life.repo.flush(); await still()
    w.meta.change((doc) => { doc.deletedObjectIds.push('s') }); await w.life.repo.flush(); await still()
    const inner = w.life.internal; const real = inner.transactionOnly.bind(w.life.projector)
    const meta = inner.descriptors.get(w.ids.meta)!
    const hold = () => { let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve }); void real(meta, async () => { await gate }); return () => release() }
    let crossed = 0
    inner.transactionOnly = async (descriptor, action) => {
      if (crossed || !String(action).includes('unmoved')) return real(descriptor, action)
      crossed += 1
      const releaseRepair = hold()
      const repair = real(descriptor, action)
      // Its pass finds nothing to write: memory holds V1. The repair writes V2 after it looked.
      w.current.change((doc) => { doc.objects.s!.name = 'V1'; doc.writeBatchIds!.push('b-back') })
      await w.life.repo.flush(); await pause(600)
      releaseRepair()
      return repair
    }
    const release = hold()
    w.current.change((doc) => { doc.objects.s!.name = 'V2'; doc.writeBatchIds!.push('b-undo') })
    await w.life.repo.flush(); await pause(500)
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) }); await w.life.repo.flush(); await pause(500)
    release()
    await until('the row is back', async () => Boolean(await served('s'))); await still()
    expect(crossed).toBe(1)
    expect((await served('s'))?.name).toBe('V1')
  }, 60_000)

  it('the repair tells the clients itself, before any other pass', async () => {
    const w = await rotated(true)
    const events = async () => rowsOf<{ e: unknown }>('SELECT to_jsonb(e) AS e FROM read_model_change_events e WHERE landscape_id=$1 AND version_id=$2')
    await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 AND id='o1'`, key())
    const before = (await events()).length
    Object.assign(w.life.projector, { reviseLater: () => undefined })
    await search(w.life)
    expect(await served(), 'control: back').toBeDefined()
    expect((await events()).length).toBe(before + 1)
  }, 60_000)

  it('put back from an entry memory never saw, then taken out of the head: the row goes', async () => {
    const w = await rotated(true)
    w.meta.change((doc) => { doc.deletedObjectIds.push('s') }); await w.life.repo.flush(); await still()
    const inner = w.life.internal; const trigger = inner.trigger.bind(w.life.projector)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const busy = inner.transactionOnly(inner.descriptors.get(w.ids.meta)!, async () => { await gate })
    w.current.change((doc) => { doc.objects.s = { id: 's', name: 'V2', type: 'app' }; doc.writeBatchIds!.push('b-s') })
    await w.life.repo.flush(); await pause(500)
    inner.trigger = (descriptor, handle, immediate) => (handle.documentId === w.current.documentId ? undefined : trigger(descriptor, handle, immediate))
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) }); await w.life.repo.flush(); await pause(500)
    release(); await busy
    await until('the row is back', async () => (await served('s'))?.name === 'V2')
    w.current.change((doc) => { delete doc.objects.s; doc.writeBatchIds!.push('b-rm') })
    inner.trigger = trigger
    trigger(inner.descriptors.get(w.current.documentId)!, w.current, true)
    await w.life.repo.flush(); await still()
    expect(await served('s')).toBeUndefined()
  }, 60_000)

  /** `s` deleted, then written again and undone at once, both queued behind another
   * commit, and a tick's repair judging the lift in between: too early. */
  async function judgedTooEarly(kind: 'object' | 'connection', refuse?: 'in its turn' | 'at once') {
    const w = await rotated(true)
    const entity: Entity = kind === 'object' ? { id: 's', name: 'V2', type: 'app' } : { id: 's', label: 'V2', fromId: 'o1', toId: 'o1' }
    const connections = await connectionHead(w, {}); await still()
    const dead = (doc: Meta) => (kind === 'object' ? doc.deletedObjectIds : doc.deletedConnectionIds as string[])
    const kill = async () => { w.meta.change((doc) => { dead(doc).push('s') }); await w.life.repo.flush() }
    if (refuse === 'at once') w.meta.change((doc) => { dead(doc).push('other') })
    await kill(); await still()
    const row = async () => (kind === 'object' ? served('s') : roConnection(db.pool, WS, 's'))
    const value = async () => { const now = await row() as Entity | undefined; return now?.name ?? now?.label }
    const inner = w.life.internal
    const meta = inner.descriptors.get(w.ids.meta)!
    const repairs = w.life.projector as unknown as {
      liftsOwed: Map<string, unknown>; liftsUnpublished: Map<string, unknown>; retiredRepairChain: Promise<void>
      restoreOwedLifts(descriptor: unknown): Promise<void>; restoreRows(...a: unknown[]): Promise<unknown>
    }
    const publisher = w.life.projector as unknown as { publish(...a: unknown[]): Promise<boolean> }
    const publish = publisher.publish.bind(w.life.projector); let refused = 0
    // Refused in its turn, behind what is queued: nothing of this ModelMeta is applied.
    if (refuse === 'in its turn') publisher.publish = async (...a) => {
      if (a[1] !== 'metadata' || refused) return publish(...a)
      refused += 1; await inner.transactionOnly(meta, async () => {})
      return false
    }
    // Refused with the entity's commit still queued, the lift judged, and another lift for the next pass.
    let next = false
    if (refuse === 'at once') publisher.publish = async (...a) => {
      if (a[1] !== 'metadata' || refused) { next ||= a[1] === 'metadata'; return publish(...a) }
      await repairs.restoreOwedLifts(meta)
      w.meta.change((doc) => { dead(doc).splice(0) }); await w.life.repo.flush()
      refused += 1
      return false
    }
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const busy = inner.transactionOnly(meta, async () => { await gate })
    const queued = new Set<unknown>(); const queue = inner.transactionOnly.bind(w.life.projector)
    inner.transactionOnly = (descriptor, action) => { queued.add(descriptor.documentId); return queue(descriptor, action) }
    const head = kind === 'object' ? w.current.documentId : connections.documentId
    if (kind === 'object') w.current.change((doc) => { doc.objects.s = entity; doc.writeBatchIds!.push('b-s') })
    else connections.change((doc) => { doc.connections.s = entity; (doc.writeBatchIds as string[]).push('b-s') })
    await w.life.repo.flush()
    await until('control: the pass of the head read the tombstone, and waits its turn', async () => queued.has(head))
    w.meta.change((doc) => { dead(doc).splice(dead(doc).indexOf('s'), 1) }); await w.life.repo.flush()
    if (refuse === 'at once') await until('control: refused, and the next pass waits its turn', async () => next)
    else await until('control: the lift is noted', async () => repairs.liftsOwed.size > 0)
    await repairs.restoreOwedLifts(meta)
    expect([await row(), repairs.liftsOwed.size], 'control: judged, nothing to restore yet').toEqual([undefined, 0])
    return { w, repairs, value, kill, refusals: () => refused, open: async () => { release(); await busy } }
  }
  for (const kind of ['object', 'connection'] as const) {
    it(`${kind}: a lift judged before a commit queued ahead of its publish is judged again, once`, async () => {
      const { w, repairs, value, open } = await judgedTooEarly(kind)
      const judge = repairs.restoreRows.bind(repairs); let judged = 0
      repairs.restoreRows = async (...a) => { judged += 1; return judge(...a) }
      // Without a tick: the commit itself asks for it, the author of the undo is waiting.
      const ticking = w.life.projector as unknown as { scheduleRetiredDiagramRepairs(): void }
      const tick = ticking.scheduleRetiredDiagramRepairs; ticking.scheduleRetiredDiagramRepairs = () => {}
      await open()
      await until('the row is back', async () => (await value()) === 'V2')
      ticking.scheduleRetiredDiagramRepairs = tick
      await still(1500)
      expect([judged, repairs.liftsOwed.size, repairs.liftsUnpublished.size], 'and no more over the next ticks').toEqual([1, 0, 0])
    }, 60_000)
    for (const refuse of ['in its turn', 'at once'] as const) it(`${kind}: a lift judged too early survives a publish that applied nothing (refused ${refuse})`, async () => {
      const { value, refusals, open } = await judgedTooEarly(kind, refuse)
      await open()
      await until('control: one publish refused', async () => refusals() === 1)
      await until('the row is back', async () => (await value()) === 'V2')
      expect(refusals(), 'control: one publish refused').toBe(1)
    }, 60_000)
    it(`${kind}: deleted again while the lift owed a second time waits: it stays deleted`, async () => {
      const { w, repairs, value, kill, open } = await judgedTooEarly(kind)
      let free!: () => void
      repairs.retiredRepairChain = repairs.retiredRepairChain.then(() => new Promise<void>((resolve) => { free = resolve }))
      await open(); await still()
      expect([await value(), repairs.liftsOwed.size], 'control: owed a second time, not judged').toEqual([undefined, 1])
      await kill(); await still()
      const shown = new Set<unknown>(); let watching = true
      const watch = (async () => { while (watching) { shown.add(await value()); await pause(5) } })()
      free(); await repairs.retiredRepairChain; await still(1500)
      watching = false; await watch
      expect([[...shown], repairs.liftsOwed.size], 'not even for a moment').toEqual([[undefined], 0])
      await w.life.projector.stop(); await boot(w.life.repo); await still(1200)
      expect(await value(), 'restarted').toBeUndefined()
    }, 60_000)
  }

  it('a released workspace leaves nothing owed behind', async () => {
    const w = await rotated(true); const workspace = `${WS.landscapeId}/${WS.versionId}`
    const kept = w.life.projector as unknown as Record<'missingRowsCheckedAt' | 'liftsOwed' | 'liftsUnpublished' | 'liftsRetryAt' | 'unprovenRows', Map<string, unknown>>
    const maps = [kept.missingRowsCheckedAt, kept.liftsOwed, kept.liftsUnpublished, kept.liftsRetryAt, kept.unprovenRows]
    const name = [...kept.missingRowsCheckedAt.keys()][0] ?? workspace
    for (const map of maps) if (!map.has(name)) map.set(name, new Map())
    w.life.projector.release(WS)
    expect(maps.map((map) => map.has(name))).toEqual([false, false, false, false, false])
  }, 60_000)

  it('an entry without an inner id does not stop the repairs of the tick', async () => {
    const w = await rotated(true)
    const errors: string[] = []
    const real = console.error; console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); }
    try {
      w.current.change((doc) => { (doc.objects as Record<string, unknown>).ghost = { description: 'partial' }; doc.objects.o2 = { ...O1, id: 'o2', name: 'Two' }; doc.writeBatchIds!.push('b-g') })
      await w.life.repo.flush(); await pause(1500)
      await w.life.projector.stop(); errors.length = 0
      let reopened = 0
      const life = newLife()
      const inner = life.projector as unknown as { reopenUnprojectedOnTick: (...a: unknown[]) => Promise<void> }
      const before = inner.reopenUnprojectedOnTick.bind(life.projector)
      inner.reopenUnprojectedOnTick = async (...a) => { reopened += 1; return before(...a) }
      await life.projector.start(); await pause(1500)
      expect(reopened).toBeGreaterThan(0)
      expect(errors.filter((e) => e.includes('repair failed'))).toEqual([])
    } finally { console.error = real }
  }, 60_000)

  it('a baseline-only entity deleted and lifted before the baseline is seeded returns with the search', async () => {
    const w = await rotated(true)
    await registerStaticReadModelDocuments(db.pool, WS, [{ documentId: 'some-object-base', kind: 'object-base' }])
    await db.pool.query(`INSERT INTO ro_objects (landscape_id, version_id, id, name, type, data) VALUES ($1,$2,'b1','Base','system','{"id":"b1","name":"Base","type":"system"}')`, key())
    w.meta.change((doc) => { doc.deletedObjectIds.push('b1') }); await w.life.repo.flush(); await until('gone', async () => !(await served('b1')))
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) }); await w.life.repo.flush(); await pause(800)
    await writeStaticBaselineEntities(db.pool, WS, 'object', 'test', [{ entityId: 'b1', data: { id: 'b1', name: 'Base', type: 'system' } }])
    guts(w.life).missingRowsCheckedAt.clear()
    await pause(1500)
    expect((await served('b1'))?.name).toBe('Base')
  }, 60_000)

  it('one key deleted while another key holds the same inner id, then lifted', async () => {
    const w = await rotated(true)
    w.current.change((doc) => { doc.objects.kk = { ...O1, id: 'o1', name: 'Twin' }; doc.writeBatchIds!.push('b-t') })
    await w.life.repo.flush(); await still()
    const first = (await served())?.name
    w.meta.change((doc) => { doc.deletedObjectIds.push('o1') }); await w.life.repo.flush(); await still()
    const during = (await served())?.name
    await w.life.projector.stop(); await boot(w.life.repo); await still()
    const restarted = (await served())?.name
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) }); await w.life.repo.flush(); await still()
    expect([during, restarted]).toEqual([undefined, undefined])
    expect((await served())?.name).toBe(first)
  }, 60_000)

  it('a sparse draft: the tick gives no row to what only its base version holds', async () => {
    const w = await rotated(true)
    await db.pool.query(`UPDATE read_model_static_workspaces SET base_version_id = 'v0' WHERE landscape_id=$1 AND version_id=$2`, key())
    await writeStaticBaselineEntities(db.pool, WS, 'object', 'test', [{ entityId: 'b1', data: { ...O1, id: 'b1', name: 'Base' } }])
    await writeStaticBaselineEntities(db.pool, WS, 'connection', 'test', [{ entityId: 'cb', data: { id: 'cb', fromId: 'o1', toId: 'o1' } }])
    await w.life.projector.stop(); await boot(w.life.repo); await still()
    expect([await served('b1'), await roConnection(db.pool, WS, 'cb')], 'tick').toEqual([undefined, undefined])
  }, 60_000)

  type Guts = {
    modelMetaRevision(...a: unknown[]): Promise<number | null>
    provenRows(...a: unknown[]): Promise<unknown>
    missingRowsCheckedAt: Map<string, number>
    liftsOwed: Map<string, unknown>
    repairRetiredDiagramRows(): Promise<void>
    restoreMissingRowsOnTick(a: unknown): Promise<void>
    contentLoaded(h: unknown): boolean
  }
  const guts = (life: Life) => life.projector as unknown as Guts

  it('lifted, deleted again, lifted again while the first lift is being judged', async () => {
    const w = await deleted()
    const g = guts(w.life)
    const set = async (dead: boolean) => {
      w.meta.change((doc) => { doc.deletedObjectIds.splice(0); if (dead) doc.deletedObjectIds.push('o1') })
      await w.life.repo.flush([w.meta.documentId])
      await until('the queue is caught up', async () => !(await owed()).length)
      await pause(150)
    }
    const proven = g.provenRows.bind(w.life.projector)
    let second = 0
    // The repair chain is busy (another workspace's tick, say): the first lift waits behind it.
    let release!: () => void
    const chain = g as unknown as { retiredRepairChain: Promise<void> }
    chain.retiredRepairChain = chain.retiredRepairChain.then(() => new Promise<void>((resolve) => { release = resolve }))
    g.provenRows = async (...a) => { const out = await proven(...a); if (!second) { second += 1; await set(false) } return out }
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) }); await w.life.repo.flush([w.meta.documentId])
    await until('the lift is owed', async () => g.liftsOwed.size === 1)
    await set(true)
    release()
    await until('the window', async () => second === 1)
    await still(1500)
    const soon = Boolean(await served())
    g.missingRowsCheckedAt.clear(); await g.repairRetiredDiagramRows()
    expect(soon).toBe(true)
  }, 60_000)

  it('one listed document cannot be read: the entity of a healthy one still returns', async () => {
    const w = await rotated(true)
    w.current.change((doc) => { doc.objects.o2 = { ...O1, id: 'o2', name: 'Two' }; doc.writeBatchIds!.push('b-2') })
    await w.life.repo.flush(); await still()
    w.meta.change((doc) => { doc.deletedObjectIds.push('o1', 'o2') }); await w.life.repo.flush(); await still()
    const g = guts(w.life); const loaded = g.contentLoaded.bind(w.life.projector); let refused = 0
    g.contentLoaded = (h) => { if ((h as { documentId: string }).documentId === w.ids.retired) { refused += 1; return false } return loaded(h) }
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) }); await w.life.repo.flush(); await still(1200)
    expect(refused).toBeGreaterThan(0)
    expect(refused, 'the 60 s back-off').toBeLessThanOrEqual(2)
    expect((await served('o2'))?.name).toBe('Two')
  }, 60_000)

  for (const how of ['lift', 'tick'] as const) it(`450 rows back by the ${how}`, async () => {
    const w = await rotated(true)
    const ids = Array.from({ length: 450 }, (_, i) => `x${String(i).padStart(3, '0')}`)
    w.current.change((doc) => { for (const id of ids) doc.objects[id] = { id, name: id, type: 'app' }; doc.writeBatchIds!.push('b-big') })
    await w.life.repo.flush(); await still()
    const rows = async () => Number((await rowsOf<{ n: string }>(`SELECT count(*)::text AS n FROM ro_objects WHERE landscape_id=$1 AND version_id=$2`))[0]!.n)
    expect(await rows()).toBe(451)
    const g = guts(w.life)
    if (how === 'lift') {
      w.meta.change((doc) => { doc.deletedObjectIds.push(...ids) }); await w.life.repo.flush(); await still()
      expect(await rows()).toBe(1)
      const real = g.restoreMissingRowsOnTick; g.restoreMissingRowsOnTick = async () => {}
      w.meta.change((doc) => { doc.deletedObjectIds.splice(0) }); await w.life.repo.flush(); await still(1200)
      g.restoreMissingRowsOnTick = real
    } else {
      await w.life.projector.stop()
      await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 AND id LIKE 'x%'`, key())
      await rebuildWorkspaceStats(db.pool, WS as never, null as never)
      await boot(); await pause(2500)
    }
    expect(await rows()).toBe(451)
    expect((await count())!.objects).toBe(451)
  }, 60_000)

  it('while a replaced ModelMeta is listed, nothing returns; once it leaves, it does', async () => {
    const w = await deleted()
    await registerStaticReadModelDocuments(db.pool, WS, [{ documentId: 'old-meta', kind: 'model-epoch-source' }])
    w.meta.change((doc) => { doc.deletedObjectIds.splice(0) }); await w.life.repo.flush(); await still()
    const during = Boolean(await served())
    await db.pool.query(`DELETE FROM read_model_static_documents WHERE landscape_id=$1 AND version_id=$2 AND kind='model-epoch-source'`, key())
    ;(w.life.projector as unknown as { liftsRetryAt: Map<string, number> }).liftsRetryAt.clear()
    guts(w.life).missingRowsCheckedAt.clear()
    await pause(1500)
    expect([during, Boolean(await served())]).toEqual([false, true])
  }, 60_000)

  it('the change event, the render generation and the captured bases of a lift and of the tick', async () => {
    const w = await rich()
    await db.pool.query(`INSERT INTO versions (landscape_id, id, root_url, parent_version_id, kind, status, base_manifest)
      VALUES ($1, 'draft', 'automerge:x', $2, 'draft', 'active', '{"mode":"sparse-static"}')`, key())
    const gen = async () => (await rowsOf<{ g: string }>(`SELECT projected_generation::text AS g FROM read_model_projection_state WHERE landscape_id=$1 AND version_id=$2`))[0]!.g
    const events = async (since: string) => JSON.stringify(await rowsOf(`SELECT to_jsonb(e) AS e FROM read_model_change_events e WHERE landscape_id=$1 AND version_id=$2 AND generation > $3::bigint`, [since]))
    const render = async () => JSON.stringify(await rowsOf(`SELECT * FROM read_model_diagram_render_generations WHERE landscape_id=$1 AND version_id=$2`))
    const bases = async () => (await db.pool.query(`SELECT entity_kind, entity_id, existed FROM draft_sparse_base_entities WHERE landscape_id=$1 AND draft_version_id='draft' ORDER BY 1,2`, [WS.landscapeId])).rows
    // k has no row though live, the draft was created while it was missing.
    await w.life.projector.stop()
    await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 AND id='k'`, key())
    await db.pool.query(`DELETE FROM ro_connections WHERE landscape_id=$1 AND version_id=$2 AND id='c1'`, key())
    await db.pool.query(`DELETE FROM read_model_overlay_entity_bases WHERE landscape_id=$1 AND version_id=$2`, key())
    const [g0, r0] = [await gen(), await render()]
    await boot(); await still()
    const seen = await events(g0)
    const heads = await rowsOf(`SELECT collection, entity_id, existed FROM read_model_overlay_entity_bases WHERE landscape_id=$1 AND version_id=$2 ORDER BY 1,2`)
    expect(await served('k')).toBeDefined()
    expect(seen.includes('"k"') || seen.includes('reset'), 'event').toBe(true)
    expect(r0 !== await render(), 'render').toBe(true)
    expect(await bases(), 'draft bases').toEqual(expect.arrayContaining([{ entity_kind: 'connection', entity_id: 'c1', existed: false }, { entity_kind: 'object', entity_id: 'k', existed: false }]))
    expect(heads, 'head bases').toEqual(expect.arrayContaining([{ collection: 'connection', entity_id: 'c1', existed: false }, { collection: 'object', entity_id: 'k', existed: false }]))
  }, 60_000)

  it('the tombstone reaches the storage after the documents were read: no row, whoever wrote it', async () => {
    const w = await rotated(true)
    await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 AND id='o1'`, key())
    const g = guts(w.life); let hit = 0
    const other = storageRepo()
    const internal = w.life.internal; const transactionOnly = internal.transactionOnly.bind(w.life.projector)
    internal.transactionOnly = async (descriptor, action) => {
      if (!hit && String(action).includes('unmoved')) {
        hit += 1
        // Another server's write: this projector's memory never hears of it.
        const meta = await other.find<Meta>(w.meta.url); meta.change((doc) => { doc.deletedObjectIds.push('o1') }); await other.flush([meta.documentId])
      }
      return transactionOnly(descriptor, action)
    }
    g.missingRowsCheckedAt.clear()
    await g.restoreMissingRowsOnTick([...w.life.internal.descriptors.values()][0])
    expect(hit).toBe(1)
    expect(await served()).toBeUndefined()
  }, 60_000)

  type Tail = Guts & { liftsRetryAt: Map<string, number>; scheduleRetiredDiagramRepairs(): void }
  const tail = (life: Life) => life.projector as unknown as Tail
  /** Runs `once` between the proof of the rows and the transaction that writes them. */
  function beforeWrite(life: Life, once: () => Promise<void>) {
    const internal = life.internal; const real = internal.transactionOnly.bind(life.projector); const seen = { hits: 0 }
    internal.transactionOnly = async (descriptor, action) => {
      if (!seen.hits && String(action).includes('unmoved')) { seen.hits += 1; await once() }
      return real(descriptor, action)
    }
    return seen
  }
  const search = async (life: Life) => { tail(life).missingRowsCheckedAt.clear(); tail(life).liftsRetryAt.clear(); await tail(life).repairRetiredDiagramRows() }
  const loseO1 = () => db.pool.query(`DELETE FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 AND id='o1'`, key())

  it('a row written meanwhile is not overwritten', async () => {
    const w = await rotated(true); await loseO1()
    const seen = beforeWrite(w.life, async () => { await db.pool.query(`INSERT INTO ro_objects (landscape_id, version_id, id, name, type, data) VALUES ($1,$2,'o1','Newer','system','{"id":"o1","name":"Newer","type":"system"}')`, key()) })
    await search(w.life)
    expect(seen.hits).toBe(1); expect((await served())?.name).toBe('Newer')
  }, 60_000)

  it('the winning segment changed after the proof: nothing is written from an unproven one', async () => {
    const w = await rotated(true); await loseO1()
    const seen = beforeWrite(w.life, async () => { await db.pool.query(`UPDATE read_model_overlay_segments SET last_projected_revision = 5, last_projected_snapshot = '{"o1":{"id":"o1","name":"Unproven","type":"system"}}' WHERE landscape_id=$1 AND version_id=$2 AND document_id=$3`, [...key(), w.ids.current]) })
    await tail(w.life).restoreMissingRowsOnTick([...w.life.internal.descriptors.values()][0]).catch(() => undefined)
    if (!seen.hits) { tail(w.life).missingRowsCheckedAt.clear(); await tail(w.life).restoreMissingRowsOnTick([...w.life.internal.descriptors.values()][0]) }
    expect(seen.hits).toBe(1); expect(await served()).toBeUndefined()
  }, 60_000)

  it('a lift that gave up (ModelMeta moved) is retried', async () => {
    const w = await deleted(); tail(w.life).restoreMissingRowsOnTick = async () => {}
    const seen = beforeWrite(w.life, async () => { w.meta.change((doc) => { doc.touchedAgain = true }); await w.life.repo.flush([w.meta.documentId]) })
    await lift(w); await still(1000)
    expect(seen.hits).toBe(1); expect((await served())?.name).toBe('Before')
  }, 60_000)

  it('a postponed lift stays owed', async () => {
    const w = await deleted(); const g = tail(w.life); g.restoreMissingRowsOnTick = async () => {}
    const loaded = g.contentLoaded.bind(w.life.projector); let asked = 0
    g.contentLoaded = (h) => { if ((h as { documentId: string }).documentId === w.ids.retired) { asked += 1; return false } return loaded(h) }
    await lift(w); expect(asked).toBeGreaterThan(0); expect(await served()).toBeUndefined()
    g.contentLoaded = loaded; g.liftsRetryAt.clear(); await g.repairRetiredDiagramRows()
    expect((await served())?.name).toBe('Before')
  }, 60_000)

  it('an entity its document lacked is judged again once written back with the same value', async () => {
    const w = await rotated(true); await w.life.projector.stop()
    await db.pool.query(`UPDATE read_model_overlay_segments SET last_projected_revision = GREATEST(last_projected_revision, 1), last_projected_snapshot = '{"gh":{"id":"gh","name":"Back","type":"app"}}' WHERE landscape_id=$1 AND version_id=$2 AND document_id=$3`, [...key(), w.ids.current])
    const life = await boot(w.life.repo); await still(); await search(life)
    expect(await served('gh')).toBeUndefined()
    w.current.change((doc) => { doc.objects.gh = { id: 'gh', name: 'Back', type: 'app' }; doc.writeBatchIds!.push('b-gh') }); await w.life.repo.flush(); await still()
    await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 AND id='gh'`, key())
    await search(life)
    expect((await served('gh'))?.name).toBe('Back')
  }, 60_000)

  it('one key, two inner ids in two segments: the last one is the entity searched', async () => {
    const w = await rotated(true)
    w.current.change((doc) => { doc.objects.kk = { id: 'b', name: 'B', type: 'app' }; doc.writeBatchIds!.push('b-kk') }); await w.life.repo.flush(); await still()
    expect((await served('b'))?.name).toBe('B')
    await db.pool.query(`UPDATE read_model_overlay_segments SET last_projected_snapshot = last_projected_snapshot || '{"kk":{"id":"a","name":"A","type":"app"}}' WHERE landscape_id=$1 AND version_id=$2 AND document_id=$3`, [...key(), w.ids.retired])
    await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 AND id='b'`, key())
    await search(w.life)
    expect((await served('b'))?.name).toBe('B'); expect(await served('a')).toBeUndefined()
  }, 60_000)

  it('the renders of the diagrams holding a restored object are invalidated', async () => {
    const w = await rich()
    // The row alone is lost; the diagram still lists it.
    await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 AND id='k'`, key())
    const render = async () => JSON.stringify(await rowsOf(`SELECT * FROM read_model_diagram_render_generations WHERE landscape_id=$1 AND version_id=$2`))
    const before = await render(); await search(w.life)
    expect(await served('k')).toBeDefined(); expect(await render()).not.toBe(before)
  }, 60_000)

  it('the pass that lifts repairs at once, without the tick', async () => {
    const w = await deleted(); tail(w.life).scheduleRetiredDiagramRepairs = () => {}
    await lift(w); expect((await served())?.name).toBe('Before')
  }, 60_000)

  it('a search that throws waits its turn', async () => {
    const w = await rotated(true); const g = tail(w.life); const query = db.pool.query.bind(db.pool); let thrown = 0
    ;(db.pool as unknown as { query: unknown }).query = (...a: unknown[]) => {
      if (String(a[0]).includes('winner.inner_id')) { thrown += 1; return Promise.reject(new Error('under test: search')) }
      return (query as (...b: unknown[]) => unknown)(...a)
    }
    try { g.missingRowsCheckedAt.clear(); await pause(1200) } finally { (db.pool as unknown as { query: unknown }).query = query }
    expect(thrown).toBe(1)
  }, 60_000)

  /** A second ModelMeta change saved between the snapshot of a pass and its reading of the queue revision. */
  for (const what of ['delete', 'lift'] as const) it(`a second ModelMeta change (${what}) saved between a pass's snapshot and its revision`, async () => {
    const w = what === 'delete' ? await rotated(true) : await deleted()
    const flush = w.life.repo.flush.bind(w.life.repo)
    let armed = false; let fired = 0
    w.life.repo.flush = async (ids) => {
      if (armed && ids?.length === 1 && String(ids[0]) === w.ids.meta) {
        armed = false; fired += 1
        w.meta.change((doc) => { doc.deletedObjectIds.splice(0); if (what === 'delete') doc.deletedObjectIds.push('o1') })
      }
      return flush(ids)
    }
    armed = true
    w.meta.change((doc) => { (doc.groups as Record<string, unknown>).g = { id: 'g', name: 'G', objectIds: [] } })
    await pause(1500); await still()
    expect(fired).toBe(1)
    const now = Boolean(await served())
    await w.life.projector.stop(); await boot(); await still(1200)
    const restarted = Boolean(await served())
    expect([now, restarted]).toEqual(what === 'delete' ? [false, false] : [true, true])
  }, 60_000)

  /** The projector's pass reads a ModelMeta change BEFORE its save: same queue revision, newer content. */
  for (const what of ['delete', 'lift', 'lift then delete again'] as const) it(`ModelMeta read before its save: ${what}`, async () => {
    debounce = 1500
    try {
      const w = await rotated(true)
      const set = async (dead: boolean) => {
        w.meta.change((doc) => { doc.deletedObjectIds.splice(0); if (dead) doc.deletedObjectIds.push('o1') })
        await pause(3000); await still()
      }
      await set(true)
      if (what === 'delete') { expect(await served()).toBeUndefined(); return }
      await set(false)
      if (what === 'lift') { expect(await served()).toBeDefined(); return }
      await set(true)
      expect(await served()).toBeUndefined()
    } finally { debounce = 20 }
  }, 60_000)

  for (const seed of [1, 2, 3, 4]) it(`25 random deletions, undos, edits and restarts, seed ${seed}: the rows are the documents'`, async () => {
    let s = seed * 7919
    const rnd = (n: number) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor(s / 65536) % n }
    const w = await rich()
    let life = w.life
    const ids = ['o1', 'p', 'k', 'k2']; const log: string[] = []
    for (let i = 0; i < 25; i += 1) {
      const id = ids[rnd(4)]!; const op = rnd(10)
      if (op < 3) { w.meta.change((doc) => { if (!doc.deletedObjectIds.includes(id)) doc.deletedObjectIds.push(id) }); log.push(`del ${id}`) }
      else if (op < 7) {
        const name = `n${rnd(3)}`; const lift = () => w.meta.change((doc) => { const at = doc.deletedObjectIds.indexOf(id); if (at >= 0) doc.deletedObjectIds.splice(at, 1) })
        const write = () => w.current.change((doc) => { doc.objects[id] = { id, name, type: 'system', ...(id[0] === 'k' ? { parentId: 'p' } : {}) }; doc.writeBatchIds!.push(`b${i}`) })
        if (op < 5) { write(); await pause(rnd(60)); lift() } else { lift(); await pause(rnd(60)); write() }
        log.push(`undo ${id}=${name}${op < 5 ? ' W>L' : ' L>W'}`)
      } else if (op === 7) { w.meta.change((doc) => { const c = doc.deletedConnectionIds as string[]; if (c.length) c.splice(0); else c.push('c1') }); log.push('toggle c1') }
      else if (op === 8 && w.current.doc()!.objects[id]) { w.current.change((doc) => { doc.objects[id]!.name = `e${i}`; doc.writeBatchIds!.push(`b${i}`) }); log.push(`edit ${id}`) }
      else if (op === 9 && rnd(3) === 0) { await life.projector.stop(); life = await boot(w.life.repo); log.push('restart') }
      if (rnd(2)) await pause(rnd(200))
    }
    await w.life.repo.flush(); await still(900)
    const dead = new Set(w.meta.doc()!.deletedObjectIds)
    const merged = { ...w.retired.doc()!.objects, ...w.current.doc()!.objects }
    const want = Object.fromEntries(Object.entries(merged).filter(([id]) => !dead.has(id)).map(([id, v]) => [id, v.name]).sort())
    const got = Object.fromEntries((await rowsOf<{ id: string; name: string }>(`SELECT id, name FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 ORDER BY id`)).map((r) => [r.id, r.name]))
    expect(got, log.join(' | ')).toEqual(want)
    expect(Boolean(await roConnection(db.pool, WS, 'c1')), `c1 ${log.join(' | ')}`).toBe(!(w.meta.doc()!.deletedConnectionIds as string[]).includes('c1'))
    const stats = await count()
    await rebuildWorkspaceStats(db.pool, WS as never, null as never)
    expect(stats, `stats ${log.join(' | ')}`).toEqual(await count())
  }, 90_000)
})
