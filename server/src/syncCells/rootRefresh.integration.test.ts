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
 * The ROOT, when a cell takes a workspace over: `evictWorkspaceDocumentCache`
 * must bring all that is durable into the resident root, on the same handle,
 * lose nothing it held, and write nothing. Two repos on one PostgreSQL behind the real storage fence;
 * "durable" is always asked of a third, cold repo.
 *
 * The whole path, with real servers: `rootAfterTakeover.process.integration.test.ts`.
 */
import pg from 'pg'
import { Repo, type DocHandle, type DocumentId } from '@automerge/automerge-repo'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { applyChangesetDurably } from '../draft/applyMerge.js'
import type { FullModel } from '../draft/materialize.js'
import { evictWorkspaceDocumentCache } from './repoFreshness.js'
import { ensureSyncCellOwnershipSchema } from './ownership.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL
/** Above the Repo's 100 ms save delay: a save that was going to leave has left. */
const PAST_SAVE_DELAY_MS = 500

type Cell = 'a' | 'b'
interface Root { shardUrls: string[]; modelUrl: string; registryWriteUrl?: string; registrySummaryOnly?: boolean }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!TEST_DATABASE_URL)('the root a cell takes back (live Postgres, two repos)', () => {
  let db: IsolatedSchemaDb
  let serial = 0
  let workspace: { landscapeId: string; versionId: string }
  let holder: Cell | null
  let token: number
  const adapters = {} as Record<Cell, PostgresStorageAdapter>
  const repos = {} as Record<Cell, Repo>
  let root: DocHandle<Root>

  /** The durable fence row and what the cells answer move together, except
   *  during an admission: there the row names the taker and nobody answers. */
  async function fence(cell: Cell, answers: boolean): Promise<void> {
    token += 1
    holder = answers ? cell : null
    await db.pool.query(
      `INSERT INTO sync_workspace_ownership (landscape_id, version_id, cell_id, fencing_token, lease_observed_expires_at, released_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '1 hour', NULL)
       ON CONFLICT (landscape_id, version_id) DO UPDATE SET cell_id = EXCLUDED.cell_id, fencing_token = EXCLUDED.fencing_token`,
      [workspace.landscapeId, workspace.versionId, cell, token])
  }
  const refresh = (cell: Cell, options?: { rootReadTimeoutMs?: number }) =>
    evictWorkspaceDocumentCache(repos[cell], db.pool, workspace, null, options)
  /** A whole takeover: the row, the listener, then the lease is answered for. */
  async function takeOver(cell: Cell): Promise<void> {
    await fence(cell, false)
    await refresh(cell)
    holder = cell
  }
  async function durable(): Promise<Root> {
    const cold = new Repo({ network: [], storage: new PostgresStorageAdapter({ db: db.pool }) })
    return JSON.parse(JSON.stringify((await findReadyDocument<Root>(cold, root.url)).doc())) as Root
  }
  const rowsOfRoot = async () => (await db.pool.query(
    `SELECT key, arrival_seq::text FROM automerge_storage WHERE key LIKE $1 AND key NOT LIKE '%sync-state%' ORDER BY key`, [`${root.documentId}/%`])).rows

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'rc31_root')
    await db.pool.query(`
      CREATE TABLE landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT);
      CREATE TABLE versions (id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, label TEXT NOT NULL, root_url TEXT NOT NULL,
        parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
        base_manifest JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      CREATE SEQUENCE automerge_arrival_seq;
      CREATE TABLE automerge_storage (key TEXT PRIMARY KEY, data BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await ensureSyncCellOwnershipSchema(db.pool)
    const { ensureReadModelSchema } = await import('../readModel/schema.js')
    await ensureReadModelSchema(db.pool)
  }, 120_000)
  afterAll(async () => { await db?.teardown() })

  beforeEach(async () => {
    serial += 1
    workspace = { landscapeId: `land-${serial}`, versionId: `version-${serial}` }
    token = 0
    for (const cell of ['a', 'b'] as const) {
      adapters[cell] = new PostgresStorageAdapter({
        db: db.pool,
        ownership: { fencingToken: (key) => (holder === cell && key.versionId === workspace.versionId ? String(token) : null) },
      })
      repos[cell] = new Repo({ network: [], storage: adapters[cell] })
    }
    await db.pool.query('INSERT INTO landscapes (id, name) VALUES ($1, $1)', [workspace.landscapeId])
    await db.pool.query("INSERT INTO versions (id, landscape_id, label, root_url) VALUES ($1, $2, $1, '')", [workspace.versionId, workspace.landscapeId])
    await fence('a', true)
    root = repos.a.create<Root>({ shardUrls: ['first'], modelUrl: 'model' })
    await db.pool.query('UPDATE versions SET root_url = $2 WHERE id = $1', [workspace.versionId, root.url])
    await db.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)',
      [root.documentId, workspace.landscapeId, workspace.versionId])
    await repos.a.flush([root.documentId])
    expect(await durable()).toEqual({ shardUrls: ['first'], modelUrl: 'model' })
  })

  /** B holds the workspace and changes the root durably. */
  async function changedByB(change: (draft: Root) => void): Promise<void> {
    await takeOver('b')
    const there = await findReadyDocument<Root>(repos.b, root.url)
    there.change(change)
    await repos.b.flush([there.documentId])
  }

  it('reads what the other cell wrote, on the same handle, and tells its listeners', async () => {
    await changedByB((draft) => { draft.shardUrls.push('from B') })
    const changed = vi.fn()
    root.on('change', changed)
    await takeOver('a')
    expect(root.doc().shardUrls).toEqual(['first', 'from B'])
    expect(await findReadyDocument(repos.a, root.url)).toBe(root)
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('writes nothing, then or after the save delay, and nothing is waiting to be saved', async () => {
    await changedByB((draft) => { draft.shardUrls.push('from B') })
    const before = await rowsOfRoot()
    const save = vi.spyOn(adapters.a, 'save')
    const remove = vi.spyOn(adapters.a, 'remove')
    await takeOver('a')
    await sleep(PAST_SAVE_DELAY_MS)
    await repos.a.flush([root.documentId])
    expect([save.mock.calls.length, remove.mock.calls.length]).toEqual([0, 0])
    expect(await rowsOfRoot()).toEqual(before)
    // The control: the same spies see the next real edit.
    root.change((draft) => { draft.shardUrls.push('A again') })
    await sleep(PAST_SAVE_DELAY_MS)
    expect(save.mock.calls.length).toBeGreaterThan(0)
    expect((await durable()).shardUrls).toEqual(['first', 'from B', 'A again'])
  })

  it('keeps what was made durable and what the fence refused: the next save carries both', async () => {
    root.change((draft) => { draft.shardUrls.push('accepted') })
    await repos.a.flush([root.documentId])
    await fence('b', true)
    root.change((draft) => { draft.shardUrls.push('refused') })
    await expect(repos.a.flush([root.documentId])).rejects.toThrow()
    await changedByB((draft) => { draft.shardUrls.push('from B') })
    await takeOver('a')
    expect([...root.doc().shardUrls].sort()).toEqual(['accepted', 'first', 'from B', 'refused'])
    root.change((draft) => { draft.shardUrls.push('A again') })
    await repos.a.flush([root.documentId])
    await sleep(PAST_SAVE_DELAY_MS)
    expect((await durable()).shardUrls.sort()).toEqual(['A again', 'accepted', 'first', 'from B', 'refused'])
  })

  describe('changes that only this cell holds', () => {
    /** A holds 'refused', which the fence refused; B may have written since. */
    async function refusedHere(fromB: boolean): Promise<void> {
      await fence('b', true)
      root.change((draft) => { draft.shardUrls.push('refused') })
      await expect(repos.a.flush([root.documentId])).rejects.toThrow()
      await sleep(PAST_SAVE_DELAY_MS)
      if (fromB) await changedByB((draft) => { draft.shardUrls.push('from B') })
    }

    for (const fromB of [true, false]) {
      it(`nothing is stored before the lease is published, all of it soon after, without another edit (${fromB ? 'B wrote too' : 'B wrote nothing'})`, async () => {
        await refusedHere(fromB)
        const before = await rowsOfRoot()
        await fence('a', false)
        await refresh('a')
        await expect(repos.a.flush([root.documentId]), 'no success is answered yet').rejects.toThrow()
        // Longer than the save delay AND the first tries: they all meet the fence.
        await sleep(2 * PAST_SAVE_DELAY_MS)
        expect(await rowsOfRoot()).toEqual(before)
        holder = 'a'
        const expected = fromB ? ['first', 'from B', 'refused'] : ['first', 'refused']
        await vi.waitFor(async () => expect((await durable()).shardUrls.sort()).toEqual(expected), { timeout: 6_000 })
        expect([...root.doc().shardUrls].sort()).toEqual(expected)
      }, 15_000)
    }

    it('a root erased from storage meanwhile is not written back', async () => {
      await refusedHere(true)
      await db.pool.query('DELETE FROM automerge_storage WHERE key LIKE $1', [`${root.documentId}/%`])
      const save = vi.spyOn(adapters.a, 'save')
      await takeOver('a')
      await sleep(3 * PAST_SAVE_DELAY_MS)
      expect(save).not.toHaveBeenCalled()
      expect(await rowsOfRoot()).toEqual([])
    })

    it('a workspace deleted meanwhile is not written back', async () => {
      await refusedHere(true)
      await db.pool.query('DELETE FROM automerge_storage WHERE key LIKE $1', [`${root.documentId}/%`])
      await db.pool.query('DELETE FROM automerge_document_workspace WHERE version_id = $1', [workspace.versionId])
      await db.pool.query('DELETE FROM versions WHERE id = $1', [workspace.versionId])
      const save = vi.spyOn(adapters.a, 'save')
      await refresh('a')
      holder = 'a'
      await sleep(3 * PAST_SAVE_DELAY_MS)
      expect(save).not.toHaveBeenCalled()
      expect(await rowsOfRoot()).toEqual([])
    })
  })

  // The first cell kept the refused link to its new registry, and it came
  // back beside the registry the other cell had made.
  describe('a merge refused half-way, asked again on the other cell, leaves one registry', () => {
    const empty = (): FullModel => ({ objects: {}, connections: {}, groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {}, diagrams: {}, missing: [] })
    const drafted = { ...empty(), diagrams: { d1: { meta: { id: 'd1', name: 'D1', type: 'context' }, detail: {} } } } as unknown as FullModel
    const merge = (cell: Cell) => applyChangesetDurably(repos[cell], root.url, drafted, empty(),
      [{ kind: 'created', collection: 'diagram', id: 'd1', label: 'D1' }], { diagramContent: () => ({ name: 'D1', layouts: {} }) })
    type Registry = { diagrams: Record<string, { docUrl: string }> }

    /** The registries the durable root names, and what each one lists. */
    async function registries(): Promise<string[][]> {
      const cold = new Repo({ network: [], storage: new PostgresStorageAdapter({ db: db.pool }) })
      return Promise.all((await durable()).shardUrls.map(async (url) =>
        Object.keys((await findReadyDocument<Registry>(cold, url as DocHandle<Registry>['url'])).doc().diagrams)))
    }

    for (const leavesAt of ['the link in the root', 'the entry in the new registry'] as const) {
      it(`the lease leaves at ${leavesAt}`, async () => {
        const atLink = leavesAt === 'the link in the root'
        root.change((draft) => { draft.shardUrls.splice(0) })
        await repos.a.flush([root.documentId])
        const real = adapters.a.save.bind(adapters.a)
        const save = vi.spyOn(adapters.a, 'save').mockImplementation(async (key, data) => {
          if (holder === 'a' && atLink && key[0] === root.documentId) holder = null
          if (holder === 'a' && !atLink && root.doc().shardUrls.length) {
            // Unmapped documents pass this fence: the registry must be refused.
            await db.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)',
              [root.doc().shardUrls[0]!.replace('automerge:', ''), workspace.landscapeId, workspace.versionId])
            holder = null
          }
          return real(key, data)
        })
        await expect(merge('a')).rejects.toThrow()
        expect(holder, 'the lease never left').toBe(null)
        await sleep(PAST_SAVE_DELAY_MS)
        save.mockRestore()
        expect(await registries()).toEqual(atLink ? [] : [[]])
        await takeOver('b')
        await merge('b')
        expect(await registries()).toEqual([['d1']])
        await takeOver('a')
        // Whatever the first cell kept goes to storage now.
        root.change((draft) => { draft.modelUrl = 'touched' })
        await repos.a.flush([root.documentId])
        expect((await durable()).modelUrl).toBe('touched')
        expect(await registries()).toEqual([['d1']])
      })
    }
  })

  // It used to succeed, with its diagram changes lost.
  it.each(['nobody', 'b'] as const)('a merge whose lease goes to %s and comes back is not answered as done, and asked again it is complete', async (between) => {
    const make = async (name: string) => {
      const handle = repos.a.create<{ name: string; layouts: Record<string, unknown> }>({ name, layouts: {} })
      await db.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)',
        [handle.documentId, workspace.landscapeId, workspace.versionId])
      await repos.a.flush([handle.documentId])
      return handle
    }
    const [d1, d2] = [await make('old 1'), await make('old 2')]
    // D2 is not in memory: the merge has to read it, after it has changed D1.
    await repos.a.removeFromCache(d2.documentId)
    const model = (prefix: string) => ({
      objects: {}, connections: {}, groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {}, missing: [],
      diagrams: Object.fromEntries([['d1', d1], ['d2', d2]].map(([id, handle]) => [id as string, {
        meta: { id, docUrl: (handle as typeof d1).url },
        detail: { settings: { name: `${prefix} ${id as string}` }, objectIds: [], connectionIds: [], groupIds: [], layouts: {}, flows: {} },
      }])),
    }) as unknown as FullModel
    const real = adapters.a.loadRange.bind(adapters.a)
    let moved = false
    vi.spyOn(adapters.a, 'loadRange').mockImplementation(async (key) => {
      if (key[0] === d2.documentId && !moved) {
        moved = true
        if (between === 'b') await takeOver('b')
        else holder = null
        await sleep(PAST_SAVE_DELAY_MS)
        await takeOver('a')
      }
      return real(key)
    })
    const merge = () => applyChangesetDurably(repos.a, root.url, model('new'), model('old'),
      ['d1', 'd2'].map((id) => ({ kind: 'updated' as const, collection: 'diagram' as const, id, label: id })))
    await expect(merge()).rejects.toMatchObject({ name: 'UnconfirmedWriteError', reason: 'lost' })
    await merge()
    const cold = new Repo({ network: [], storage: new PostgresStorageAdapter({ db: db.pool }) })
    const names = await Promise.all([d1, d2].map(async (handle) => (await findReadyDocument<{ name: string }>(cold, handle.url)).doc().name))
    expect(moved).toBe(true)
    expect(names).toEqual(['new d1', 'new d2'])
  })

  describe('the schedule of what storage lacks', () => {
    async function refusedHere(): Promise<void> {
      await fence('b', true)
      root.change((draft) => { draft.shardUrls.push('refused') })
      await expect(repos.a.flush([root.documentId])).rejects.toThrow()
      await sleep(PAST_SAVE_DELAY_MS)
      await fence('a', false)
    }

    /** The delays the schedule asks for: no clock is read. */
    function delaysAsked(): () => number[] {
      const timers = vi.spyOn(globalThis, 'setTimeout')
      return () => timers.mock.calls.filter(([run]) => String(run).includes('.flush(')).map(([, ms]) => Number(ms))
    }
    afterEach(() => { vi.restoreAllMocks() })

    it('spaces its tries out while the lease is not published', async () => {
      await refusedHere()
      const delays = delaysAsked()
      await refresh('a')
      await vi.waitFor(() => expect(delays().length).toBeGreaterThanOrEqual(3), { timeout: 10_000 })
      expect(delays().slice(0, 3)).toEqual([250, 1_000, 2_000])
    })

    it('a try of an earlier refresh that fails late does not put back the schedule of the last one', async () => {
      await refusedHere()
      const real = adapters.a.save.bind(adapters.a)
      let refuse = () => {}
      const save = vi.spyOn(adapters.a, 'save').mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
        refuse = () => reject(new Error('refused late'))
      })).mockImplementation(real)
      const delays = delaysAsked()
      await refresh('a')
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1), { timeout: 5_000 })
      await refresh('a')
      holder = 'a'
      refuse()
      await vi.waitFor(async () => expect((await durable()).shardUrls).toEqual(['first', 'refused']), { timeout: 10_000 })
      // One first try per refresh; the earlier one asks for no second.
      expect(delays()).toEqual([250, 250])
    })
  })

  it('tells its listeners once the children are dropped, not before', async () => {
    const child = repos.a.create<{ n: number }>({ n: 1 })
    await db.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)',
      [child.documentId, workspace.landscapeId, workspace.versionId])
    await repos.a.flush([child.documentId])
    // Another version of the same landscape: its root is not this one.
    await db.pool.query("INSERT INTO versions (id, landscape_id, label, root_url) VALUES ($1, $2, $1, 'automerge:other')", [`${workspace.versionId}-other`, workspace.landscapeId])
    await changedByB((draft) => { draft.shardUrls.push('from B') })
    const cachedThen: boolean[] = []
    root.on('change', () => { cachedThen.push(child.documentId in repos.a.handles) })
    expect(child.documentId in repos.a.handles).toBe(true)
    await takeOver('a')
    expect(cachedThen).toEqual([false])
  })

  it('leaves the cached documents of another version alone: this cell may still hold it, with changes not saved yet', async () => {
    const otherVersion = `${workspace.versionId}-other`
    const [mine, theirs, theirRoot] = [1, 2, 3].map((n) => repos.a.create<{ n: number }>({ n }))
    await db.pool.query('INSERT INTO versions (id, landscape_id, label, root_url) VALUES ($1, $2, $1, $3)', [otherVersion, workspace.landscapeId, theirRoot!.url])
    for (const [handle, versionId] of [[mine!, workspace.versionId], [theirs!, otherVersion], [theirRoot!, otherVersion]] as const) {
      await db.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)',
        [handle.documentId, workspace.landscapeId, versionId])
    }
    await fence('a', false)
    expect(await refresh('a')).toBe(1)
    expect([mine!, theirs!, theirRoot!].map((handle) => repos.a.handles[handle.documentId] === handle)).toEqual([false, true, true])
  })

  it('a save already sent that commits after the read: the root taken back has it', async () => {
    const real = adapters.a.save.bind(adapters.a)
    let commit = () => {}
    const sent = new Promise<void>((resolve) => { commit = resolve })
    const save = vi.spyOn(adapters.a, 'save').mockImplementation(async (key, data) => {
      if (key[0] !== root.documentId || key[1] === 'sync-state') return real(key, data)
      await sent
      // Stands for a statement that passed the fence before the lease moved.
      holder = 'a'
      try { await real(key, data) } finally { holder = null }
    })
    root.change((draft) => { draft.shardUrls.push('sent before the lease moved') })
    await vi.waitFor(() => expect(save).toHaveBeenCalled())
    await fence('a', false)
    await refresh('a')
    commit()
    await vi.waitFor(async () => expect((await durable()).shardUrls).toEqual(['first', 'sent before the lease moved']), { timeout: 5_000 })
    save.mockRestore()
    expect(root.doc().shardUrls).toEqual(['first', 'sent before the lease moved'])
  })

  it('a change the server has made and not flushed yet: the flush that follows the takeover makes it durable', async () => {
    root.change((draft) => { draft.shardUrls.push('from a merge in progress') })
    await fence('a', false)
    await refresh('a')
    holder = 'a'
    await repos.a.flush([root.documentId])
    expect((await durable()).shardUrls, 'a flush that resolves is what a merge answers success on').toEqual(['first', 'from a merge in progress'])
  })

  it('a save stopped by a ceiling and tried again after the takeover: the root has it, like storage', async () => {
    const url = new URL(TEST_DATABASE_URL!)
    const schema = (await db.pool.query<{ s: string }>('SELECT current_schema() AS s')).rows[0]!.s
    const bounded = guardIdleClientErrors(new pg.Pool({
      connectionString: url.toString(), max: 4, options: `-c search_path=${schema},public -c statement_timeout=200`,
    }), 'rc31-bounded')
    const retried = new PostgresStorageAdapter({
      db: db.pool, writeDb: bounded, ceilingRetryDelaysMs: [600],
      ownership: { fencingToken: (key) => (holder === 'a' && key.versionId === workspace.versionId ? String(token) : null) },
    })
    const repo = new Repo({ network: [], storage: retried })
    const blocker = await db.pool.connect()
    try {
      const here = await findReadyDocument<Root>(repo, root.url)
      await blocker.query('BEGIN; LOCK TABLE automerge_storage IN SHARE MODE')
      here.change((draft) => { draft.shardUrls.push('stopped by a ceiling') })
      await expect(repo.flush([here.documentId])).rejects.toThrow()
      await blocker.query('ROLLBACK')
      await fence('a', false)
      await evictWorkspaceDocumentCache(repo, db.pool, workspace)
      expect((await durable()).shardUrls, 'not tried again yet').toEqual(['first'])
      holder = 'a'
      await vi.waitFor(async () => expect((await durable()).shardUrls).toEqual(['first', 'stopped by a ceiling']), { timeout: 5_000 })
      expect(here.doc().shardUrls).toEqual(['first', 'stopped by a ceiling'])
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined)
      blocker.release()
      retried.close()
      await bounded.end()
    }
  })

  it('takes the pointers of a summary promotion and of a registry head rotation', async () => {
    await changedByB((draft) => { draft.registrySummaryOnly = true; draft.registryWriteUrl = 'head 1'; draft.shardUrls.push('head 1') })
    await takeOver('a')
    expect(root.doc()).toMatchObject({ registrySummaryOnly: true, registryWriteUrl: 'head 1' })
    await changedByB((draft) => { draft.registryWriteUrl = 'head 2'; draft.shardUrls.push('head 2') })
    await takeOver('a')
    expect(root.doc()).toMatchObject({ registryWriteUrl: 'head 2', shardUrls: ['first', 'head 1', 'head 2'] })
  })

  it('a root looked up before it existed is readable once taken over', async () => {
    const early = new Repo({ network: [], storage: adapters.b })
    const ghost = new Repo({ network: [] }).create<Root>({ shardUrls: ['late'], modelUrl: 'model' })
    await expect(findReadyDocument(early, ghost.url)).rejects.toThrow()
    await db.pool.query('UPDATE versions SET root_url = $2 WHERE id = $1', [workspace.versionId, ghost.url])
    await db.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)',
      [ghost.documentId, workspace.landscapeId, workspace.versionId])
    const writer = new Repo({ network: [], storage: adapters.a })
    const { save } = await import('@automerge/automerge')
    writer.import(save(ghost.doc()), { docId: ghost.documentId })
    await writer.flush([ghost.documentId as DocumentId])
    await fence('b', false)
    await evictWorkspaceDocumentCache(early, db.pool, workspace)
    expect((await findReadyDocument<Root>(early, ghost.url)).doc().shardUrls).toEqual(['late'])
  })

  describe('a root that cannot be read', () => {
    /** Holds the reads of the root, and of it only, until released. */
    function holdReads(): { release: () => void; reads: () => number } {
      const real = adapters.a.loadRange.bind(adapters.a)
      let release = () => {}
      const gate = new Promise<void>((resolve) => { release = resolve })
      let reads = 0
      vi.spyOn(adapters.a, 'loadRange').mockImplementation(async (key) => {
        if (key[0] !== root.documentId) return real(key)
        reads += 1
        const answer = await real(key)
        await gate
        return answer
      })
      return { release, reads: () => reads }
    }

    it('refuses this workspace within its bound, naming it, and the old root is left as it was', async () => {
      await changedByB((draft) => { draft.shardUrls.push('from B') })
      await fence('a', false)
      const held = holdReads()
      const started = Date.now()
      await expect(refresh('a', { rootReadTimeoutMs: 200 })).rejects.toThrow(new RegExp(`${workspace.versionId}.*200 ms`))
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(root.doc().shardUrls).toEqual(['first'])
      held.release()
    })

    it('a pending read is not doubled: refused at once until it ends, then read again', async () => {
      await changedByB((draft) => { draft.shardUrls.push('from B') })
      await fence('a', false)
      const held = holdReads()
      await expect(refresh('a', { rootReadTimeoutMs: 100 })).rejects.toThrow()
      const readsOfTheFirst = held.reads()
      // B takes it again meanwhile, and writes: the held read has not seen this.
      await changedByB((draft) => { draft.shardUrls.push('from B, later') })
      await fence('a', false)
      const started = Date.now()
      await expect(refresh('a')).rejects.toThrow('still being read')
      expect(Date.now() - started).toBeLessThan(1_000)
      expect(held.reads()).toBe(readsOfTheFirst)
      held.release()
      await vi.waitFor(() => expect(root.doc().shardUrls).toEqual(['first', 'from B']))
      await refresh('a')
      expect(root.doc().shardUrls).toEqual(['first', 'from B', 'from B, later'])
    })

    it('a read that never ends is given up after a minute; ending later still, it takes nothing back', async () => {
      await changedByB((draft) => { draft.shardUrls.push('from B') })
      await fence('a', false)
      const held = holdReads()
      await expect(refresh('a', { rootReadTimeoutMs: 100 })).rejects.toThrow()
      vi.mocked(adapters.a.loadRange).mockRestore()
      await changedByB((draft) => { draft.shardUrls.push('from B, later') })
      await fence('a', false)
      const now = Date.now.bind(Date)
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 55_000)
      try {
        await expect(refresh('a')).rejects.toThrow('still being read')
        clock.mockImplementation(() => now() + 61_000)
        await refresh('a')
      } finally { clock.mockRestore() }
      expect(root.doc().shardUrls).toEqual(['first', 'from B', 'from B, later'])
      const loaded = vi.fn()
      repos.a.storageSubsystem!.on('document-loaded', loaded)
      held.release()
      await vi.waitFor(() => expect(loaded).toHaveBeenCalled())
      await sleep(PAST_SAVE_DELAY_MS)
      expect(root.doc().shardUrls).toEqual(['first', 'from B', 'from B, later'])
    })

    it('reads that never end do not add up: two at most, whatever the time that passes', async () => {
      await changedByB((draft) => { draft.shardUrls.push('from B') })
      await fence('a', false)
      const held = holdReads()
      const now = Date.now.bind(Date)
      let minutes = 0
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + minutes * 61_000)
      try {
        for (; minutes < 6; minutes += 1) await expect(refresh('a', { rootReadTimeoutMs: 50 })).rejects.toThrow()
        expect(held.reads()).toBe(2)
        await expect(refresh('a')).rejects.toThrow('2 pending')
        held.release()
        await vi.waitFor(() => refresh('a'))
      } finally { clock.mockRestore() }
      expect(root.doc().shardUrls).toEqual(['first', 'from B'])
    })

    it('damaged bytes refuse the workspace; it is taken once they are readable', async () => {
      await changedByB((draft) => { draft.shardUrls.push('from B') })
      const { rows } = await db.pool.query<{ key: string; data: Buffer }>('SELECT key, data FROM automerge_storage WHERE key LIKE $1', [`${root.documentId}/%`])
      await db.pool.query('UPDATE automerge_storage SET data = $2 WHERE key = $1', [rows[0]!.key, Buffer.from('not a chunk')])
      await fence('a', false)
      await expect(refresh('a')).rejects.toThrow(workspace.versionId)
      expect(root.doc().shardUrls).toEqual(['first'])
      await db.pool.query('UPDATE automerge_storage SET data = $2 WHERE key = $1', [rows[0]!.key, rows[0]!.data])
      await refresh('a')
      expect(root.doc().shardUrls).toEqual(['first', 'from B'])
    })

    it('no durable byte at all: nothing is newer than the resident root, which stays', async () => {
      await db.pool.query('DELETE FROM automerge_storage WHERE key LIKE $1', [`${root.documentId}/%`])
      await fence('a', false)
      await refresh('a')
      expect(root.doc().shardUrls).toEqual(['first'])
    })
  })
})
