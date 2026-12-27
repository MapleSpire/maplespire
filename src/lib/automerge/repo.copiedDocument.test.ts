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
 * a DiagramDoc a complete offline copy downloaded is put in
 * this browser's Automerge store as ONE MORE CHUNK. The property that makes it
 * safe: a later `repo.find` MERGES it with whatever the store already held —
 * an edit this browser made offline is never replaced by the server's copy.
 */
import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import {
  Repo,
  generateAutomergeUrl,
  parseAutomergeUrl,
  type Chunk,
  type StorageAdapterInterface,
  type StorageKey,
} from '@automerge/automerge-repo'
import { storeDocumentChunkIn } from './repo'
import { LocalDocumentStorage } from './localDocumentStorage'

class MemoryStorageAdapter implements StorageAdapterInterface {
  readonly saved = new Map<string, Uint8Array>()
  private key(k: StorageKey): string {
    return k.join('/')
  }
  async load(key: StorageKey): Promise<Uint8Array | undefined> {
    return this.saved.get(this.key(key))
  }
  async save(key: StorageKey, data: Uint8Array): Promise<void> {
    this.saved.set(this.key(key), data)
  }
  async remove(key: StorageKey): Promise<void> {
    this.saved.delete(this.key(key))
  }
  async loadRange(prefix: StorageKey): Promise<Chunk[]> {
    const p = this.key(prefix)
    return [...this.saved.entries()]
      .filter(([k]) => k === p || k.startsWith(`${p}/`))
      .map(([k, data]) => ({ key: k.split('/'), data }))
  }
  async removeRange(prefix: StorageKey): Promise<void> {
    const p = this.key(prefix)
    for (const k of [...this.saved.keys()]) if (k === p || k.startsWith(`${p}/`)) this.saved.delete(k)
  }
}

type Layouts = { layouts: Record<string, number> }

describe('storeDocumentChunkIn — the copied DiagramDoc beside the local chunks', () => {
  it('merges with a local offline edit instead of replacing it', async () => {
    const storage = new MemoryStorageAdapter()
    const { documentId } = parseAutomergeUrl(generateAutomergeUrl())
    // The document as the server held it when both sides diverged.
    const base = A.from<Layouts>({ layouts: { a: 1 } })
    // This browser edited it offline; its chunk is already in the store.
    const local = A.change(A.clone(base), (doc) => { doc.layouts.b = 2 })
    await storage.save([documentId, 'snapshot', 'local'], A.save(local))
    // The copy brings the server's version, which moved on its own side.
    const server = A.change(A.clone(base), (doc) => { doc.layouts.c = 3 })

    expect(await storeDocumentChunkIn(storage, documentId, A.save(server))).toBe(true)

    const repo = new Repo({ network: [], storage })
    const handle = await repo.find<Layouts>(`automerge:${documentId}` as never)
    expect(handle.doc()?.layouts).toEqual({ a: 1, b: 2, c: 3 })
    await repo.shutdown()
  })

  it('makes a never-visited document openable from the store alone', async () => {
    const storage = new MemoryStorageAdapter()
    const { documentId } = parseAutomergeUrl(generateAutomergeUrl())
    const server = A.from<Layouts>({ layouts: { only: 7 } })
    // What the server sends: its stored snapshot and incrementals, concatenated.
    const incremental = A.change(A.clone(server), (doc) => { doc.layouts.later = 8 })
    const bytes = new Uint8Array([...A.save(server), ...A.saveSince(incremental, A.getHeads(server))])
    expect(await storeDocumentChunkIn(storage, documentId, bytes)).toBe(true)
    const repo = new Repo({ network: [], storage })
    const handle = await repo.find<Layouts>(`automerge:${documentId}` as never)
    expect(handle.doc()?.layouts).toEqual({ only: 7, later: 8 })
    await repo.shutdown()
  })

  it('refuses bytes that do not decode — they would make the document unloadable for good', async () => {
    const storage = new MemoryStorageAdapter()
    const { documentId } = parseAutomergeUrl(generateAutomergeUrl())
    expect(await storeDocumentChunkIn(storage, documentId, new Uint8Array([1, 2, 3, 4]))).toBe(false)
    expect(await storeDocumentChunkIn(storage, documentId, new Uint8Array())).toBe(false)
    expect(storage.saved.size).toBe(0)
  })

  it('a later copy REPLACES the previous copy chunk (bounded growth, review B5) and still merges with the local chunks', async () => {
    const storage = new MemoryStorageAdapter()
    const { documentId } = parseAutomergeUrl(generateAutomergeUrl())
    const base = A.from<Layouts>({ layouts: { a: 1 } })
    const local = A.change(A.clone(base), (doc) => { doc.layouts.mine = 1 })
    await storage.save([documentId, 'incremental', 'local-edit'], A.saveSince(local, A.getHeads(base)))
    await storage.save([documentId, 'snapshot', 'local'], A.save(base))
    const first = A.change(A.clone(base), (doc) => { doc.layouts.v1 = 1 })
    const second = A.change(A.clone(first), (doc) => { doc.layouts.v2 = 2 })
    await storeDocumentChunkIn(storage, documentId, A.save(first))
    await storeDocumentChunkIn(storage, documentId, A.save(second))
    expect([...storage.saved.keys()].filter((key) => key.startsWith(`${documentId}/incremental/offline-copy`))).toEqual([
      `${documentId}/incremental/offline-copy`,
    ])
    expect(storage.saved.size).toBe(3)
    const repo = new Repo({ network: [], storage })
    const handle = await repo.find<Layouts>(`automerge:${documentId}` as never)
    expect(handle.doc()?.layouts).toEqual({ a: 1, mine: 1, v1: 1, v2: 2 })
    await repo.shutdown()
  })

  it('a write that never settles (an IndexedDB transaction aborted at commit) REJECTS at the ceiling, as a quota failure', async () => {
    vi.useFakeTimers()
    try {
      const stalled = { save: () => new Promise<void>(() => {}) }
      const { documentId } = parseAutomergeUrl(generateAutomergeUrl())
      const write = storeDocumentChunkIn(stalled, documentId, A.save(A.from<Layouts>({ layouts: {} })))
      const verdict = write.then(() => 'settled', (error: Error) => error.name)
      await vi.advanceTimersByTimeAsync(29_000)
      await vi.advanceTimersByTimeAsync(1_001)
      expect(await verdict).toBe('QuotaExceededError')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the copy chunk replaced by one from a restored server', () => {
  let databases = 0
  /** The browser's real store; 500 is the backup, 900 what the restore undid. */
  async function browser() {
    const storage = new LocalDocumentStorage(`rc40-${databases += 1}`)
    const { documentId } = parseAutomergeUrl(generateAutomergeUrl())
    const at500 = A.from<Layouts>({ layouts: { a: 500 } })
    const at900 = A.change(A.clone(at500), (doc) => { doc.layouts.undone = 900 })
    await storeDocumentChunkIn(storage, documentId, A.save(at900))
    const open = async () => {
      const repo = new Repo({ network: [], storage })
      const handle = await repo.find<Layouts>(`automerge:${documentId}` as never)
      return { repo, handle, layouts: () => ({ ...handle.doc()!.layouts }) }
    }
    const keys = async () => (await storage.loadRange([documentId])).map(({ key }) => key.slice(1).join('/'))
    return { storage, documentId, at500, at900, open, keys }
  }

  it('without a local edit, the diagram opens as the restored server has it', async () => {
    const { storage, documentId, at500, open, keys } = await browser()
    await storeDocumentChunkIn(storage, documentId, A.save(at500))
    const tab = await open()
    expect(tab.layouts()).toEqual({ a: 500 })
    expect(await keys()).toEqual(['incremental/offline-copy'])
    await tab.repo.shutdown()
  })

  it('an unsent offline edit made on the old chunk is still there', async () => {
    const { storage, documentId, at500, open } = await browser()
    const before = await open()
    before.handle.change((doc) => { doc.layouts.unsent = 1 })
    await before.repo.flush()
    await before.repo.shutdown()
    const own = async () => (await storage.loadRange([documentId]))
      .filter(({ key }) => !key[2]!.startsWith('offline-copy')).map(({ key, data }) => [key, [...data!]])
    const stored = await own()
    expect(stored).toHaveLength(1)

    await storeDocumentChunkIn(storage, documentId, A.save(at500))
    // Byte for byte, and readable.
    expect(await own()).toEqual(stored)
    const after = await open()
    expect(after.layouts()).toMatchObject({ a: 500, unsent: 1 })
    await after.repo.shutdown()
  })

  it('so is one made AFTER the replacement, by a tab that had opened the old chunk', async () => {
    const { storage, documentId, at500, open } = await browser()
    const early = await open()
    await storeDocumentChunkIn(storage, documentId, A.save(at500))
    early.handle.change((doc) => { doc.layouts.unsent = 1 })
    await early.repo.flush()
    await early.repo.shutdown()
    const after = await open()
    expect(after.layouts()).toMatchObject({ a: 500, unsent: 1 })
    await after.repo.shutdown()
  })

  it('an edit made on the NEW chunk does not bring the undone work back', async () => {
    const { storage, documentId, at500, open } = await browser()
    await storeDocumentChunkIn(storage, documentId, A.save(at500))
    const tab = await open()
    tab.handle.change((doc) => { doc.layouts.fresh = 1 })
    await tab.repo.flush()
    await tab.repo.shutdown()
    const after = await open()
    expect(after.layouts()).toEqual({ a: 500, fresh: 1 })
    await after.repo.shutdown()
  })

  it('an edit with a large document and several chunks of its own still finds its history', async () => {
    const { storage, documentId, at500, at900, open } = await browser()
    // Beyond 1 KB the snapshot is not rewritten at each edit: increments stay.
    const big = A.change(A.clone(at900), (doc) => { for (let i = 0; i < 400; i += 1) doc.layouts[`n${i}`] = i })
    await storeDocumentChunkIn(storage, documentId, A.save(big))
    const mine = A.change(A.clone(big), (doc) => { doc.layouts.unsent = 1 })
    await storage.save([documentId, 'incremental', '0-local'], A.saveSince(mine, A.getHeads(big)))
    await storeDocumentChunkIn(storage, documentId, A.save(at500))
    const after = await open()
    expect(after.layouts()).toMatchObject({ a: 500, unsent: 1, n399: 399 })
    await after.repo.shutdown()
  })

  it('a history set aside later is not removed by a tab that had loaded an earlier one', async () => {
    const { storage, documentId, at500, at900 } = await browser()
    await storeDocumentChunkIn(storage, documentId, A.save(at500))
    const onFirst = A.change(A.clone(at900), (doc) => { doc.layouts.one = 1 })
    await storage.save([documentId, 'incremental', '0-one'], A.saveSince(onFirst, A.getHeads(at900)))
    const loaded = (await storage.loadRange([documentId])).map(({ key }) => key)
    // Meanwhile: the server moves to 700, an edit on it, then a second restore.
    const at700 = A.change(A.clone(at500), (doc) => { doc.layouts.other = 700 })
    await storeDocumentChunkIn(storage, documentId, A.save(at700))
    const onSecond = A.change(A.clone(at700), (doc) => { doc.layouts.two = 2 })
    await storage.save([documentId, 'incremental', '0-two'], A.saveSince(onSecond, A.getHeads(at700)))
    await storeDocumentChunkIn(storage, documentId, A.save(at500))
    // What a compaction by the first tab deletes: the keys it had loaded.
    await storage.save([documentId, 'snapshot', 'first-tab'], A.save(onFirst))
    for (const key of loaded) await storage.remove(key)
    const after = (await storage.loadRange([documentId]))
      .reduce((doc, { data }) => A.loadIncremental(doc, data!), A.init<Layouts>())
    expect({ ...after.layouts }).toMatchObject({ a: 500, one: 1, two: 2 })
  })

  it('a compaction does not remove a copy chunk written since the tab loaded the document', async () => {
    const { storage, documentId, at500, open } = await browser()
    const early = await open()
    // What an edit on the NEW chunk needs is in that chunk alone.
    const at600 = A.change(A.clone(at500), (doc) => { doc.layouts.newer = 600 })
    await storeDocumentChunkIn(storage, documentId, A.save(at600))
    const mine = A.change(A.clone(at600), (doc) => { doc.layouts.unsent = 1 })
    await storage.save([documentId, 'incremental', '0-other-tab'], A.saveSince(mine, A.getHeads(at600)))
    early.handle.change((doc) => { doc.layouts.early = 1 })
    await early.repo.flush()
    await early.repo.shutdown()
    // Control: the early tab did compact.
    expect((await storage.loadRange([documentId, 'snapshot']))).toHaveLength(1)
    const after = await open()
    expect(after.layouts()).toMatchObject({ a: 500, newer: 600, unsent: 1, early: 1 })
    await after.repo.shutdown()
  })

  it('keeps the history of two restores in a row', async () => {
    const { storage, documentId, at500, open } = await browser()
    const early = await open()
    await storeDocumentChunkIn(storage, documentId, A.save(at500))
    const other = A.change(A.clone(at500), (doc) => { doc.layouts.other = 700 })
    await storeDocumentChunkIn(storage, documentId, A.save(other))
    await storeDocumentChunkIn(storage, documentId, A.save(at500))
    early.handle.change((doc) => { doc.layouts.unsent = 1 })
    await early.repo.flush()
    await early.repo.shutdown()
    const after = await open()
    expect(after.layouts()).toMatchObject({ a: 500, unsent: 1, undone: 900 })
    await after.repo.shutdown()
  })
})
