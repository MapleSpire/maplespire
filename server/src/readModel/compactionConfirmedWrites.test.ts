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

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, type DocHandle, type DocumentId, type StorageAdapterInterface } from '@automerge/automerge-repo'
import { AutomergeResidencyLeases } from '../automergeResidency.js'
import { modelShardReadOrder, readMetaUrl, readMetaUrls } from '../modelMetaUrls.js'
import { compactOverlay, type CompactionOptions, type CompactionResult } from './compaction.js'

/**
 * a document can leave the memory while a compaction runs (the idle
 * sweep, the end of a merge or an import). At EVERY moment of the pass, each of
 * the documents it uses is unloaded, alone or with the others, by the real
 * `evict`: whatever the pass answers, a reload shows the user's data, and the
 * next pass finishes the work.
 */

type Entity = Record<string, unknown>
type Shard = { objects: Record<string, Entity>; writeHeadVersion?: number }
type Meta = Record<string, unknown> & { deletedObjectIds?: string[] }

/** Storage in memory whose every answer takes a turn, and tells when. */
class SteppedStorage implements StorageAdapterInterface {
  readonly rows = new Map<string, Uint8Array>()
  /** The document whose saves fail, as on a statement timeout. */
  refused: string | null = null
  constructor(private readonly step: (event: string) => Promise<void>) {}
  private async at<T>(event: string, run: () => T): Promise<T> {
    await this.step(`${event}>`)
    const result = run()
    await this.step(`${event}<`)
    return result
  }
  load(key: string[]) { return this.at('load', () => this.rows.get(key.join('/'))) }
  save(key: string[], data: Uint8Array) {
    return this.at('save', () => {
      if (key[0] === this.refused && key[1] !== 'sync-state') throw new Error('storage refused the save')
      this.rows.set(key.join('/'), data)
    })
  }
  remove(key: string[]) { return this.at('remove', () => { this.rows.delete(key.join('/')) }) }
  loadRange(prefix: string[]) {
    const start = `${prefix.join('/')}/`
    return this.at('loadRange', () => [...this.rows].filter(([key]) => key.startsWith(start))
      .map(([key, data]) => ({ key: key.split('/'), data })))
  }
  removeRange(prefix: string[]) {
    const start = `${prefix.join('/')}/`
    return this.at('removeRange', () => { for (const key of [...this.rows.keys()]) if (key.startsWith(start)) this.rows.delete(key) })
  }
}

/** Only what the pass itself saves is saved: the delayed save never runs. */
const NEVER_MS = 60_000
const open = (storage: StorageAdapterInterface) => new Repo({ storage, network: [], saveDebounceRate: NEVER_MS })

interface Play {
  /** The moment, counted from 1; 0 unloads nothing. */
  at: number
  unload: (names: readonly Name[]) => readonly Name[]
  /** Instead of unloading: the process stops, and this is what is stored. */
  stop?: (rows: Map<string, Uint8Array>) => void
  options?: Partial<CompactionOptions>
}
type Name = 'root' | 'meta' | 'full' | 'room' | 'old' | 'head'
const NAMES: readonly Name[] = ['root', 'meta', 'full', 'room', 'old', 'head']
const UNLOADED: Record<string, Play['unload']> = {
  ...Object.fromEntries(NAMES.slice(1).map((name) => [name, () => [name]])),
  everything: (names) => names,
  // The document of the user's last action is recent: the sweep keeps it.
  'everything but the head': (names) => names.filter((name) => name !== 'head'),
  'everything but ModelMeta': (names) => names.filter((name) => name !== 'meta'),
}

async function play({ at, unload, stop, options }: Play) {
  let running = false
  let moments = 0
  let act: () => Promise<void> = async () => {}
  const step = async () => {
    if (running) {
      moments += 1
      if (moments === at) await act()
    }
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  }
  const storage = new SteppedStorage(step)
  const seed = open(storage)
  const object = (id: string, name: string): Entity => ({ id, type: 'system', name })
  const handles = {
    // Full at the shard size of the pass, and one with room.
    full: seed.create<Shard>({ objects: { b1: object('b1', 'Base'), b2: object('b2', 'To delete'), b3: object('b3', 'Other') } }),
    room: seed.create<Shard>({ objects: { b4: object('b4', 'Room') } }),
    old: seed.create<Shard>({ objects: { b1: object('b1', 'Edited by the user'), n1: object('n1', 'Created') }, writeHeadVersion: 2 }),
    head: seed.create<Shard>({ objects: Object.fromEntries(['n2', 'n3', 'n4'].map((id) => [id, object(id, 'Created')])), writeHeadVersion: 2 }),
  }
  const { full, room, old, head } = handles
  const meta = seed.create<Meta>({
    objectShardUrls: [full.url, room.url, old.url, head.url], editsObjectShardUrls: [old.url, head.url], editsObjectShardUrl: head.url,
    connectionShardUrls: [], deletedObjectIds: ['b2'],
  })
  const root = seed.create({ modelUrl: '', modelMetaUrl: meta.url, shardUrls: [] as string[] })
  const ids: Record<Name, DocumentId> = {
    root: root.documentId, meta: meta.documentId, full: full.documentId, room: room.documentId, old: old.documentId, head: head.documentId,
  }
  await seed.flush()

  const repo = open(storage)
  const residency = new AutomergeResidencyLeases(repo)
  act = async () => {
    if (stop) return stop(new Map(storage.rows))
    await Promise.all(unload(NAMES).map((name) => residency.evict(ids[name])))
  }
  const stored = (documentId: string) => {
    let doc = A.init<Entity>()
    for (const [key, data] of storage.rows) if (key.startsWith(`${documentId}/`) && !key.includes('/sync-state/')) doc = A.loadIncremental(doc, data)
    return doc
  }
  const settled: string[] = []
  running = true
  const result = await compactOverlay(repo, root.url, {
    mode: 'apply', shardSize: 3,
    stillSafeToWrite: async () => { await step(); return true },
    settleRewrittenSegments: async (_collection, segments) => {
      await step()
      for (const segment of segments) {
        settled.push(segment.documentId)
        const doc = stored(segment.documentId)
        expect(A.hasHeads(doc, [...segment.heads]), 'the row names heads storage has').toBe(true)
      }
    },
    ...options,
  })
  running = false
  // What the delayed saves would have done, for the documents still in memory.
  await repo.flush()
  return { storage, root, result, moments, settled, headUrl: head.url }
}

/** A pass of a server that starts now, and what its delayed saves add. */
async function nextPass(storage: StorageAdapterInterface, rootUrl: DocHandle<unknown>['url']): Promise<CompactionResult> {
  const repo = open(storage)
  const result = await compactOverlay(repo, rootUrl, { mode: 'apply', shardSize: 3 })
  await repo.flush()
  return result
}

/** What a browser that opens the workspace now is shown. */
async function shown(storage: StorageAdapterInterface, rootUrl: DocHandle<unknown>['url']) {
  const repo = open(storage)
  const root = await repo.find<{ modelMetaUrl: DocHandle<Meta>['url'] }>(rootUrl)
  const meta = (await repo.find<Meta>(root.doc().modelMetaUrl)).doc()
  const names: Record<string, unknown> = {}
  for (const url of modelShardReadOrder(meta, 'objects')) {
    const shard = await repo.find<Shard>(url as DocHandle<Shard>['url'], { signal: AbortSignal.timeout(2_000) })
    for (const [id, entity] of Object.entries(shard.doc().objects)) names[id] = entity.name
  }
  for (const id of meta.deletedObjectIds ?? []) delete names[id]
  const waiting: string[] = [...meta.deletedObjectIds ?? []]
  for (const url of readMetaUrls(meta, 'editsObjectShardUrls') ?? []) {
    waiting.push(...Object.keys((await repo.find<Shard>(url as DocHandle<Shard>['url'])).doc().objects))
  }
  return { names, waiting, head: readMetaUrl(meta, 'editsObjectShardUrl') }
}

const EXPECTED = {
  b1: 'Edited by the user', b3: 'Other', b4: 'Room', n1: 'Created', n2: 'Created', n3: 'Created', n4: 'Created',
}

afterEach(() => { vi.restoreAllMocks() })

describe('a document leaves the memory during a compaction', () => {
  it('control: nothing leaves, the pass folds everything', async () => {
    const run = await play({ at: 0, unload: () => [] })
    expect(run.result).toMatchObject({ objectsFolded: 5, objectsDeleted: 1 })
    expect(run.result.skippedReason).toBeUndefined()
    const after = await shown(run.storage, run.root.url)
    expect(after).toMatchObject({ names: EXPECTED, waiting: [] })
    expect(after.head).not.toBe(run.headUrl)
    expect(run.settled).toHaveLength(2)
  })

  it.each(Object.keys(UNLOADED))('%s, at every moment: nothing is lost, nothing comes back, and the next pass finishes', async (which) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { moments } = await play({ at: 0, unload: () => [] })
    expect(moments).toBeGreaterThan(20)
    const answers = new Map<string, number>()
    const wrong: unknown[] = []
    for (let at = 1; at <= moments; at += 1) {
      errors.mockClear()
      const run = await play({ at, unload: UNLOADED[which]! })
      const reason = run.result.skippedReason ?? 'done'
      answers.set(reason, (answers.get(reason) ?? 0) + 1)
      const after = await shown(run.storage, run.root.url)
      const next = await nextPass(run.storage, run.root.url)
      const last = await shown(run.storage, run.root.url)
      const good = JSON.stringify(Object.entries(EXPECTED))
      const sorted = (names: Record<string, unknown>) => JSON.stringify(Object.entries(names).sort(([a], [b]) => a.localeCompare(b)))
      const said = errors.mock.calls.some(([line]) => String(line).includes('compaction.write_not_confirmed'))
      if (sorted(after.names) !== good || sorted(last.names) !== good || last.waiting.length || next.skippedReason
        || (reason === 'done' && after.waiting.length) || said !== (reason === 'write_not_confirmed')) {
        wrong.push({ at, reason, said, after, next: next.skippedReason, last })
      }
    }
    expect(wrong).toEqual([])
    expect([...answers.keys()].filter((reason) => reason !== 'done' && reason !== 'write_not_confirmed')).toEqual([])
  }, 60_000)

  // Stored changes must remain sufficient after a stop.
  it('the process stops at any moment: nothing is lost, nothing comes back, and the next pass finishes', async () => {
    const { moments } = await play({ at: 0, unload: () => [] })
    const wrong: unknown[] = []
    for (let at = 1; at <= moments; at += 1) {
      let rows = new Map<string, Uint8Array>()
      const run = await play({ at, unload: () => [], stop: (stored) => { rows = stored } })
      const storage = new SteppedStorage(async () => {})
      for (const [key, data] of rows) storage.rows.set(key, data)
      const after = await shown(storage, run.root.url)
      const next = await nextPass(storage, run.root.url)
      const last = await shown(storage, run.root.url)
      try {
        expect({ ...after.names }).toEqual(EXPECTED)
        expect({ names: last.names, waiting: last.waiting, skipped: next.skippedReason }).toEqual({ names: EXPECTED, waiting: [], skipped: undefined })
      } catch (error) { wrong.push({ at, after, last, error: String(error).slice(0, 80) }) }
    }
    expect(wrong).toEqual([])
  }, 60_000)

  it('a late offline edit written back, then unloaded before it is stored: the scan does not move past it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const storage = new SteppedStorage(async () => {})
    const seed = open(storage)
    const segment = seed.create<Shard>({ objects: { o1: { id: 'o1', type: 'system', name: 'First' } }, writeHeadVersion: 2 })
    const full = seed.create<Shard>({ objects: { b1: { id: 'b1', type: 'system', name: 'Base' } } })
    const meta = seed.create<Meta>({
      objectShardUrls: [full.url, segment.url], editsObjectShardUrls: [segment.url], editsObjectShardUrl: segment.url, connectionShardUrls: [], deletedObjectIds: [],
    })
    const root = seed.create({ modelUrl: '', modelMetaUrl: meta.url, shardUrls: [] as string[] })
    await seed.flush()
    const hers = A.change(A.clone(segment.doc() as A.Doc<Shard>), (doc) => { doc.objects.o1!.name = 'Hers, offline' })

    const rows = new Map<string, { heads: readonly string[] }>()
    const scans: NonNullable<CompactionOptions['clearScans']> = {
      load: async (collection) => new Map(collection === 'object' ? rows : []),
      save: async (collection, saves, options) => {
        for (const { documentId, heads } of saves) if (collection === 'object' && !(options?.onlyNew && rows.has(documentId))) rows.set(documentId, { heads })
      },
    }
    const pass = (repo: Repo, unload?: () => Promise<void>) => compactOverlay(repo, root.url, {
      mode: 'apply', shardSize: 3, clearScans: scans,
      // Asked just before the write back: the document it goes to is unloaded.
      stillSafeToWrite: async () => { await unload?.(); return true },
    })
    await pass(seed)
    segment.update((doc) => A.merge(doc, hers))
    await seed.flush()
    const before = rows.get(segment.documentId)

    const repo = open(storage)
    const home = readMetaUrls((await repo.find<Meta>(meta.url)).doc(), 'objectShardUrls')![0]!.slice('automerge:'.length) as DocumentId
    const residency = new AutomergeResidencyLeases(repo)
    let once = true
    const second = await pass(repo, async () => {
      if (!once) return
      once = false
      expect(await residency.evict(home)).toBe(true)
    })
    expect(second.rematerializeFailed).toEqual([expect.stringContaining('could not be confirmed')])
    expect(rows.get(segment.documentId), 'the scan has not moved').toEqual(before)
    await repo.flush()

    const third = open(storage)
    await pass(third)
    await third.flush()
    expect((await shown(storage, root.url)).names.o1).toBe('Hers, offline')
  })

  /** One base shard, one empty head, and what the caller adds. */
  async function small(storage: SteppedStorage, meta: Meta, connections?: Record<string, Entity>) {
    const repo = open(storage)
    // The delayed save reports its refusal here; the pass has its own answer.
    repo.on('storage-error' as never, (() => {}) as never)
    const base = repo.create<Shard>({ objects: Object.fromEntries(['b1', 'b2'].map((id) => [id, { id, type: 'system', name: 'Base' }])) })
    const head = repo.create<Shard>({ objects: {}, writeHeadVersion: 2 })
    const edited = connections && repo.create({ connections, writeHeadVersion: 2 })
    const metaHandle = repo.create<Meta>({
      objectShardUrls: [base.url, head.url], editsObjectShardUrls: [head.url], editsObjectShardUrl: head.url, connectionShardUrls: [], deletedObjectIds: [],
      ...(edited ? { connectionShardUrls: [edited.url], editsConnectionShardUrls: [edited.url], editsConnectionShardUrl: edited.url, deletedConnectionIds: [] } : {}),
      ...meta,
    })
    const root = repo.create({ modelUrl: '', modelMetaUrl: metaHandle.url, shardUrls: [] as string[] })
    await repo.flush()
    return { repo, base, head, meta: metaHandle, root }
  }
  const attempt = async (run: () => Promise<CompactionResult>) => {
    try { return await run() } catch (error) { return String(error) }
  }

  it.each(['still refused', 'accepted again'])('a deletion whose save was refused, storage %s: the next pass of the same process keeps its mark until it is stored', async (then) => {
    const storage = new SteppedStorage(async () => {})
    const { repo, base, root } = await small(storage, { deletedObjectIds: ['b2'] })
    const pass = () => attempt(() => compactOverlay(repo, root.url, { mode: 'apply', shardSize: 10 }))
    storage.refused = base.documentId
    // Storage said no: the job fails with ITS error.
    expect(await pass()).toBe('Error: storage refused the save')
    expect(base.doc().objects.b2, 'gone from the memory only').toBeUndefined()
    if (then === 'accepted again') storage.refused = null
    const second = await pass()
    if (then === 'still refused') expect(second).toBe('Error: storage refused the save')
    else expect(second).toMatchObject({ objectsDeleted: 1 })
    // The process is killed here: only what is stored remains.
    storage.refused = null
    const after = await shown(storage, root.url)
    expect(after.names).toEqual({ b1: 'Base' })
    expect(after.waiting).toEqual(then === 'still refused' ? ['b2'] : [])
  })

  it('ModelMeta refused by two passes of the same process: the objects of the new shard it does not name in storage stay in the overlay', async () => {
    const storage = new SteppedStorage(async () => {})
    const { repo, head, meta, root } = await small(storage, {})
    head.change((doc) => { doc.objects.n1 = { id: 'n1', type: 'system', name: 'Created' } })
    await repo.flush()
    storage.refused = meta.documentId
    // No room in the base shard: n1 goes to a new one.
    for (const _ of [1, 2]) {
      expect(await attempt(() => compactOverlay(repo, root.url, { mode: 'apply', shardSize: 2 }))).toBe('Error: storage refused the save')
    }
    storage.refused = null
    const after = await shown(storage, root.url)
    expect(after.names).toEqual({ b1: 'Base', b2: 'Base', n1: 'Created' })
    expect(after.waiting).toEqual(['n1'])
  })

  it('a late offline edit whose write back was refused: the next pass of the same process does not move the scan past it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const storage = new SteppedStorage(async () => {})
    const { repo, base, head, root } = await small(storage, {})
    head.change((doc) => { doc.objects.b1 = { id: 'b1', type: 'system', name: 'First' } })
    await repo.flush()
    const hers = A.change(A.clone(head.doc() as A.Doc<Shard>), (doc) => { doc.objects.b1!.name = 'Hers, offline' })
    const rows = new Map<string, { heads: readonly string[] }>()
    const clearScans: NonNullable<CompactionOptions['clearScans']> = {
      load: async (collection) => new Map(collection === 'object' ? rows : []),
      save: async (collection, saves, options) => {
        for (const { documentId, heads } of saves) if (collection === 'object' && !(options?.onlyNew && rows.has(documentId))) rows.set(documentId, { heads })
      },
    }
    const pass = (on: Repo) => attempt(() => compactOverlay(on, root.url, { mode: 'apply', shardSize: 10, clearScans }))
    await pass(repo)
    head.update((doc) => A.merge(doc, hers))
    await repo.flush()
    const before = rows.get(head.documentId)
    storage.refused = base.documentId
    for (const _ of [1, 2]) {
      await pass(repo)
      expect(base.doc().objects.b1!.name, 'in memory').toBe('Hers, offline')
      expect(rows.get(head.documentId), 'the scan has not moved').toEqual(before)
    }
    // Killed, and a new process: the scan still finds her edit.
    storage.refused = null
    const cold = open(storage)
    await pass(cold)
    await cold.flush()
    expect((await shown(storage, root.url)).names.b1).toBe('Hers, offline')
  })

  it('only deletions, and a browser edit during the pass: the row still names heads storage has', async () => {
    const storage = new SteppedStorage(async () => {})
    const { repo, head, root } = await small(storage, { deletedObjectIds: ['b2'] })
    let checks = 0
    const settled: string[] = []
    const result = await compactOverlay(repo, root.url, {
      mode: 'apply', shardSize: 10,
      stillSafeToWrite: async () => {
        checks += 1
        // The last check before the erasures.
        if (checks === 2) head.change((doc) => { doc.objects.x = { id: 'x', type: 'system', name: 'Meanwhile' } })
        return true
      },
      settleRewrittenSegments: async (_collection, segments) => {
        for (const { documentId, heads } of segments) {
          const cold = await open(storage).find<Shard>(`automerge:${documentId}` as DocHandle<Shard>['url'])
          expect(A.hasHeads(cold.doc() as A.Doc<Shard>, [...heads])).toBe(true)
          expect(cold.doc().objects.x, 'the edit is before those heads').toBeDefined()
          settled.push(documentId)
        }
      },
    })
    expect(result).toMatchObject({ objectsDeleted: 1 })
    expect(settled).toEqual([head.documentId])
  })

  it('ModelMeta leaves just before it is pointed at the fresh head: it is pointed again, and the connections go on', async () => {
    const storage = new SteppedStorage(async () => {})
    const { repo, meta, head, root } = await small(storage, { deletedObjectIds: ['b2'] }, { c1: { id: 'c1', fromId: 'b1', toId: 'b1' } })
    const residency = new AutomergeResidencyLeases(repo)
    const settled: string[] = []
    const result = await compactOverlay(repo, root.url, {
      mode: 'apply', shardSize: 10,
      settleRewrittenSegments: async (collection) => {
        settled.push(collection)
        if (collection === 'object') expect(await residency.evict(meta.documentId)).toBe(true)
      },
    })
    expect(result.skippedReason).toBeUndefined()
    expect(result).toMatchObject({ objectsDeleted: 1, connectionsFolded: 1 })
    expect(settled).toEqual(['object', 'connection'])
    const stored = (await open(storage).find<Meta>(meta.url)).doc()
    expect(readMetaUrl(stored, 'editsObjectShardUrl')).not.toBe(head.url)
    expect(readMetaUrls(stored, 'editsObjectShardUrls')).toHaveLength(2)
  })

  it('ModelMeta leaves every time it is pointed: the pass stops after three tries and says so', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const storage = new SteppedStorage(async () => {})
    const { repo, meta, root } = await small(storage, { deletedObjectIds: ['b2'] })
    const residency = new AutomergeResidencyLeases(repo)
    let settled = false
    let tries = 0
    const result = await compactOverlay(repo, root.url, {
      mode: 'apply', shardSize: 10,
      settleRewrittenSegments: async () => { settled = true; await residency.evict(meta.documentId) },
      onDocumentRead: (handle) => {
        if (!settled || handle.documentId !== meta.documentId) return
        tries += 1
        void residency.evict(meta.documentId)
      },
    })
    // The counts say what is stored: the deletion is.
    expect(result).toMatchObject({ skippedReason: 'write_not_confirmed', objectsDeleted: 1 })
    expect(tries).toBe(2)
    expect(errors.mock.calls.filter(([line]) => String(line).includes('compaction.write_not_confirmed'))).toHaveLength(1)
  })
})
