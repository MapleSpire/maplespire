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
