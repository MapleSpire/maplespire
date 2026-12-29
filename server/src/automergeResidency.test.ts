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

import { Repo } from '@automerge/automerge-repo'
import type { Chunk, StorageAdapterInterface, StorageKey } from '@automerge/automerge-repo'
import { describe, expect, it, vi } from 'vitest'
import {
  AutomergeResidencyLeases,
  classifyAutomergeDocument,
  collectAutomergeGarbage,
  REPO_BASELINE_CHANGE_LISTENERS,
} from './automergeResidency.js'

/** Storage is what makes an evicted document RELOADABLE, which is the only way
 * to get a handle through `repo.find()` — the path every real eviction candidate
 * arrives on, and a different construction path from `repo.create()`. */
class MemoryStorage implements StorageAdapterInterface {
  private readonly entries = new Map<string, { key: StorageKey; data: Uint8Array }>()
  private keyText(key: StorageKey): string { return key.join('/') }
  async load(key: StorageKey): Promise<Uint8Array | undefined> {
    return this.entries.get(this.keyText(key))?.data.slice()
  }
  async save(key: StorageKey, data: Uint8Array): Promise<void> {
    this.entries.set(this.keyText(key), { key: [...key], data: data.slice() })
  }
  async remove(key: StorageKey): Promise<void> { this.entries.delete(this.keyText(key)) }
  async loadRange(keyPrefix: StorageKey): Promise<Chunk[]> {
    const head = this.keyText(keyPrefix)
    return [...this.entries.values()]
      .filter(({ key }) => this.keyText(key).startsWith(head))
      .map(({ key, data }) => ({ key, data: data.slice() }))
  }
  async removeRange(keyPrefix: StorageKey): Promise<void> {
    const head = this.keyText(keyPrefix)
    for (const [text] of this.entries) if (text.startsWith(head)) this.entries.delete(text)
  }
}

describe('AutomergeResidencyLeases', () => {
  it('keeps overlapping projector leases and evicts after the last owner leaves', async () => {
    const repo = new Repo({ network: [] })
    const handle = repo.create({ objects: { a: { id: 'a' } } })
    const residency = new AutomergeResidencyLeases(repo)
    residency.acquire(handle, 'projector-a', 'landscape-a/v1')
    residency.acquire(handle, 'projector-b', 'landscape-b/v1')

    residency.releaseOwner('projector-a')
    await residency.drain()
    expect(repo.handles[handle.documentId]).toBe(handle)
    residency.releaseOwner('projector-b')
    await residency.drain()
    expect(repo.handles[handle.documentId]).toBeUndefined()
  })

  // What the unload of a stopped projector must never do: take away a
  // document that somebody else has been given.
  it.each([
    { who: 'a new projector about to lease it', projector: true },
    { who: 'a writer that leases nothing', projector: false },
  ])('unloadFound: $who, whose lookup begins at ANY moment of it, keeps the document', async ({ projector }) => {
    const storage = new MemoryStorage()
    const seed = new Repo({ network: [], storage })
    const { url, documentId } = seed.create({ objects: { a: { id: 'a' } } })
    await seed.flush()
    const taken: string[] = []
    let before = 0
    for (const wait of ['microtasks into its save', 'turns']) {
      for (let n = 0; n <= 24; n += 1) {
        const repo = new Repo({ network: [], storage })
        const residency = new AutomergeResidencyLeases(repo)
        const old = await residency.lookingUp('old-projector', () => repo.find(url))
        const flush = repo.flush.bind(repo)
        const saving = new Promise<void>((resolve) => {
          vi.spyOn(repo, 'flush').mockImplementation((ids) => { resolve(); return flush(ids) })
        })
        residency.unloadFound(old, 'old-projector')
        if (wait !== 'turns') await saving
        for (let i = 0; i < n; i += 1) await (wait === 'turns' ? new Promise<void>((resolve) => { setImmediate(resolve) }) : null)
        const found = await (projector ? residency.lookingUp('new-projector', () => repo.find(url)) : repo.find(url))
        // What a projector's lookup still awaits before its lease.
        for (let i = 0; i < 5; i += 1) await null
        if (projector) {
          residency.keepFound(found, 'new-projector')
          residency.acquire(found, 'new-projector', 'landscape-a/v1')
        }
        await residency.drain()
        if (found === old) before += 1
        if (repo.handles[documentId] !== found) taken.push(`${n} ${wait}`)
      }
    }
    expect(before, 'control: some lookups came before the unload').toBeGreaterThan(0)
    expect(before, 'control: some came after it').toBeLessThan(50)
    expect(taken).toEqual([])
  })

  it('unloadFound: a second lookup by the stopped projector, begun at ANY moment of the unload, leaves nothing in memory', async () => {
    const storage = new MemoryStorage()
    const seed = new Repo({ network: [], storage })
    const { url, documentId } = seed.create({ objects: { a: { id: 'a' } } })
    await seed.flush()
    const left: number[] = []
    let shared = 0
    for (let n = 0; n <= 24; n += 1) {
      const repo = new Repo({ network: [], storage })
      const residency = new AutomergeResidencyLeases(repo)
      const lookUp = () => residency.lookingUp('stopped', () => repo.find(url))
      const first = await lookUp()
      residency.unloadFound(first, 'stopped')
      for (let i = 0; i < n; i += 1) await null
      const second = await lookUp()
      if (second === first) shared += 1
      residency.unloadFound(second, 'stopped')
      await residency.drain()
      if (documentId in repo.handles) left.push(n)
    }
    expect(shared, 'control: some began while it was still there').toBeGreaterThan(0)
    expect(left).toEqual([])
  })

  it('unloadFound: leaves alone a document its projector never asked for (a lookup cancelled before it began)', async () => {
    const repo = new Repo({ network: [], storage: new MemoryStorage() })
    const residency = new AutomergeResidencyLeases(repo)
    const created = repo.create({ objects: {} })
    residency.unloadFound(created, 'stopped')
    await residency.drain()
    expect(repo.handles[created.documentId]).toBe(created)
    // Its own unnamed creation, on the contrary, goes.
    residency.unloadCreated(created)
    await residency.drain()
    expect(created.documentId in repo.handles).toBe(false)
  })

  it('unloadFound: a read that ends after its document left the cache does nothing to the one that came back', async () => {
    const storage = new MemoryStorage()
    const seed = new Repo({ network: [], storage })
    const { url, documentId } = seed.create({ objects: { a: { id: 'a' } } })
    await seed.flush()
    const repo = new Repo({ network: [], storage })
    const residency = new AutomergeResidencyLeases(repo)
    let open!: () => void
    const opened = new Promise<void>((resolve) => { open = resolve })
    const loadRange = storage.loadRange.bind(storage)
    const slow = vi.spyOn(storage, 'loadRange').mockImplementation(async (key) => { await opened; return loadRange(key) })
    void residency.lookingUp('stopped', () => repo.find(url)).catch(() => {})
    const dropped = repo.handles[documentId]!
    residency.unloadFound(dropped, 'stopped')
    // A failover drops it, somebody looks it up again and a pass holds it.
    await repo.removeFromCache(documentId)
    slow.mockRestore()
    const back = await repo.find(url)
    residency.acquireTransient(back, 'a-pass', 'landscape-a/v1')
    open()
    for (let i = 0; i < 20 && !dropped.heads().length; i += 1) await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
    expect(dropped.heads().length, 'control: the late read ended').toBeGreaterThan(0)
    await residency.drain()
    residency.relinquish(documentId, 'a-pass')
    await residency.drain()
    expect(repo.handles[documentId], 'the pass asked for no unload').toBe(back)
  })

  it('unloadFound: leaves a document that was here before any lookup to whoever created it', async () => {
    const repo = new Repo({ network: [], storage: new MemoryStorage() })
    const residency = new AutomergeResidencyLeases(repo)
    // `repo.create` is no lookup: nothing notes its caller.
    const created = repo.create({ objects: {} })
    const found = await residency.lookingUp('stopped', () => repo.find(created.url))
    residency.unloadFound(found, 'stopped')
    await residency.drain()
    expect(repo.handles[created.documentId]).toBe(created)
  })

  it('unloadFound: of the lookups that shared one read, the last STOPPED projector unloads, unless somebody else asked', async () => {
    const storage = new MemoryStorage()
    const seed = new Repo({ network: [], storage })
    const { url, documentId } = seed.create({ objects: { a: { id: 'a' } } })
    await seed.flush()
    const open = async (...who: Array<string | null>) => {
      const repo = new Repo({ network: [], storage })
      const residency = new AutomergeResidencyLeases(repo)
      const [handle] = await Promise.all(who.map((owner) => owner ? residency.lookingUp(owner, () => repo.find(url)) : repo.find(url)))
      const stopped = async (owner: string) => {
        residency.unloadFound(handle!, owner)
        await residency.drain()
        return documentId in repo.handles
      }
      return { residency, handle: handle!, stopped }
    }
    const alone = await open('a')
    expect(await alone.stopped('a'), 'alone: gone').toBe(false)

    const two = await open('a', 'b')
    expect(await two.stopped('a'), 'the other one is still at it').toBe(true)
    expect(await two.stopped('b'), 'the last one: gone').toBe(false)

    const reversed = await open('a', 'b')
    expect(await reversed.stopped('b'), 'the first one is still at it').toBe(true)
    expect(await reversed.stopped('a'), 'the last one: gone').toBe(false)

    const running = await open('a', 'b')
    running.residency.keepFound(running.handle, 'b')
    expect(await running.stopped('a'), 'a projector that runs was given it').toBe(true)

    const writer = await open('a', null)
    expect(await writer.stopped('a'), 'a writer was given it').toBe(true)
    // Not for ever: nothing leases it, so the idle sweep may take it.
    expect(await writer.residency.evict(documentId)).toBe(true)
  })

  it('releases ONE document of an owner and keeps its other leases and other owners', async () => {
    const repo = new Repo({ network: [] })
    const folded = repo.create({ objects: { a: { id: 'a' } } })
    const kept = repo.create({ objects: { b: { id: 'b' } } })
    const shared = repo.create({ objects: { c: { id: 'c' } } })
    const residency = new AutomergeResidencyLeases(repo)
    residency.acquire(folded, 'projector-a', 'landscape-a/v1')
    residency.acquire(kept, 'projector-a', 'landscape-a/v1')
    residency.acquire(shared, 'projector-a', 'landscape-a/v1')
    residency.acquire(shared, 'projector-b', 'landscape-b/v1')

    expect(residency.release(folded.documentId, 'projector-a')).toBe(true)
    expect(residency.release(shared.documentId, 'projector-a')).toBe(true)
    await residency.drain()
    expect(repo.handles[folded.documentId]).toBeUndefined()
    expect(residency.isLeased(folded.documentId)).toBe(false)
    expect(repo.handles[kept.documentId]).toBe(kept)
    expect(residency.isLeased(kept.documentId)).toBe(true)
    // Another owner still holds it: not evicted, still leased.
    expect(repo.handles[shared.documentId]).toBe(shared)
    expect(residency.isLeased(shared.documentId)).toBe(true)
    // Not held (any more) by this owner: nothing happens.
    expect(residency.release(folded.documentId, 'projector-a')).toBe(false)
    expect(residency.release(kept.documentId, 'projector-b')).toBe(false)
    await residency.drain()
    expect(repo.handles[kept.documentId]).toBe(kept)
  })

  // the eviction intent of a releasing
  // owner survives an owner that only relinquishes — whatever the order.
  describe('relinquish and the eviction intent', () => {
    it('a lone relinquish leaves the document resident and unleased', async () => {
      const repo = new Repo({ network: [] })
      const handle = repo.create({ objects: { a: { id: 'a' } } })
      const residency = new AutomergeResidencyLeases(repo)
      residency.acquireTransient(handle, 'recovery', 'ls/v1')
      expect(residency.relinquish(handle.documentId, 'recovery')).toBe(true)
      await residency.drain()
      expect(residency.isLeased(handle.documentId)).toBe(false)
      expect(repo.handles[handle.documentId], 'still resident: nobody asked for its eviction').toBe(handle)
      expect(residency.relinquish(handle.documentId, 'recovery'), 'not held any more').toBe(false)
    })

    it('a release while a transient owner holds it is REMEMBERED: the last relinquish evicts', async () => {
      const repo = new Repo({ network: [] })
      const handle = repo.create({ objects: { a: { id: 'a' } } })
      const residency = new AutomergeResidencyLeases(repo)
      residency.acquireTransient(handle, 'recovery', 'ls/v1')
      residency.acquire(handle, 'retiring', 'ls/v1')
      expect(residency.release(handle.documentId, 'retiring')).toBe(true)
      await residency.drain()
      expect(repo.handles[handle.documentId], 'control: the transient owner still holds it').toBe(handle)
      residency.relinquish(handle.documentId, 'recovery')
      await residency.drain()
      expect(repo.handles[handle.documentId], 'the remembered eviction is carried out').toBeUndefined()
    })

    it('the same through releaseOwner and replaceOwner', async () => {
      const repo = new Repo({ network: [] })
      const a = repo.create({ objects: { a: { id: 'a' } } })
      const b = repo.create({ objects: { b: { id: 'b' } } })
      const residency = new AutomergeResidencyLeases(repo)
      residency.acquireTransient(a, 'recovery-a', 'ls/v1')
      residency.acquire(a, 'write-head', 'ls/v1')
      residency.releaseOwner('write-head')
      residency.acquireTransient(b, 'recovery-b', 'ls/v1')
      residency.acquire(b, 'slot', 'ls/v1')
      residency.replaceOwner(a, 'slot', 'ls/v1')
      residency.relinquish(a.documentId, 'recovery-a')
      residency.relinquish(b.documentId, 'recovery-b')
      await residency.drain()
      expect(repo.handles[b.documentId], 'replaceOwner moved the slot away: b goes').toBeUndefined()
      // `a` was re-acquired by `slot` (an owner that keeps it): the intent of
      // `write-head` is cleared, and `slot` still holds it.
      expect(repo.handles[a.documentId]).toBe(a)
      expect(residency.isLeased(a.documentId)).toBe(true)
    })

    it('an owner that wants it KEPT clears the intent; a transient one does not', async () => {
      const repo = new Repo({ network: [] })
      const kept = repo.create({ objects: { a: { id: 'a' } } })
      const gone = repo.create({ objects: { b: { id: 'b' } } })
      const residency = new AutomergeResidencyLeases(repo)
      for (const handle of [kept, gone]) {
        residency.acquireTransient(handle, 'recovery', 'ls/v1')
        residency.acquire(handle, 'retiring', 'ls/v1')
        residency.release(handle.documentId, 'retiring')
      }
      residency.acquire(kept, 'editor', 'ls/v1')
      residency.acquireTransient(gone, 'sweep', 'ls/v1')
      residency.relinquish(kept.documentId, 'recovery')
      residency.relinquish(gone.documentId, 'recovery')
      residency.relinquish(gone.documentId, 'sweep')
      await residency.drain()
      expect(repo.handles[kept.documentId], 'cleared by the keeping owner, which still holds it').toBe(kept)
      expect(residency.isLeased(kept.documentId)).toBe(true)
      expect(repo.handles[gone.documentId], 'kept by the transient owners, carried out by the last').toBeUndefined()
      // The keeping owner leaving last by `release` evicts, as always.
      residency.release(kept.documentId, 'editor')
      await residency.drain()
      expect(repo.handles[kept.documentId]).toBeUndefined()
    })

    it('the pairing is enforced: an owner taken by acquire that relinquishes leaves as by release', async () => {
      const repo = new Repo({ network: [] })
      const alone = repo.create({ objects: { a: { id: 'a' } } })
      const shared = repo.create({ objects: { b: { id: 'b' } } })
      const residency = new AutomergeResidencyLeases(repo)
      residency.acquire(alone, 'keeper', 'ls/v1')
      residency.acquire(shared, 'keeper', 'ls/v1')
      residency.acquireTransient(shared, 'recovery', 'ls/v1')
      residency.relinquish(alone.documentId, 'keeper')
      residency.relinquish(shared.documentId, 'keeper')
      await residency.drain()
      expect(repo.handles[alone.documentId], 'evicted, as a release would').toBeUndefined()
      expect(repo.handles[shared.documentId], 'control: the transient owner still holds it').toBe(shared)
      residency.relinquish(shared.documentId, 'recovery')
      await residency.drain()
      expect(repo.handles[shared.documentId], 'the keeper\'s leaving was remembered as an eviction').toBeUndefined()
    })
  })

  it('never evicts the protected process root', async () => {
    const repo = new Repo({ network: [] })
    const root = repo.create({ modelUrl: '', shardUrls: [] as string[] })
    const residency = new AutomergeResidencyLeases(repo)
    residency.protect(root)
    residency.acquire(root, 'default-projector', 'default/current')
    residency.releaseOwner('default-projector')
    await residency.drain()
    expect(repo.handles[root.documentId]).toBe(root)
  })

  it('refreshes an exclusive root lease without evicting the same handle', async () => {
    const repo = new Repo({ network: [] })
    const root = repo.create({ modelUrl: 'automerge:model', shardUrls: ['automerge:registry'] })
    const residency = new AutomergeResidencyLeases(repo)
    const remove = vi.spyOn(repo, 'removeFromCache')

    residency.replaceOwner(root, 'static:workspace:root', 'workspace/version', 'root')
    residency.replaceOwner(root, 'static:workspace:root', 'workspace/version', 'root')
    await residency.drain()

    expect(remove).not.toHaveBeenCalled()
    expect(residency.isLeased(root.documentId)).toBe(true)
    expect(repo.handles[root.documentId]).toBe(root)
  })

  it('leases a replacement before evicting the retired exclusive document', async () => {
    const repo = new Repo({ network: [] })
    const first = repo.create({ modelUrl: 'automerge:model-a', shardUrls: ['automerge:registry-a'] })
    const next = repo.create({ modelUrl: 'automerge:model-b', shardUrls: ['automerge:registry-b'] })
    const residency = new AutomergeResidencyLeases(repo)
    residency.replaceOwner(first, 'static:workspace:root', 'workspace/version', 'root')
    const remove = vi.spyOn(repo, 'removeFromCache').mockImplementation(async (documentId) => {
      expect(residency.isLeased(next.documentId)).toBe(true)
      delete repo.handles[documentId]
    })

    residency.replaceOwner(next, 'static:workspace:root', 'workspace/version', 'root')
    await residency.drain()

    expect(remove).toHaveBeenCalledWith(first.documentId)
    expect(residency.isLeased(first.documentId)).toBe(false)
    expect(residency.isLeased(next.documentId)).toBe(true)
  })

  it('notifies strong-reference owners before removing an idle handle', async () => {
    const repo = new Repo({ network: [] })
    const handle = repo.create({ layouts: {}, comments: {}, flows: {} })
    const residency = new AutomergeResidencyLeases(repo)
    const retained = new Map([[handle.documentId, handle]])
    residency.onBeforeEvict((documentId) => retained.delete(documentId as typeof handle.documentId))

    await expect(residency.evict(handle.documentId)).resolves.toBe(true)
    expect(retained.size).toBe(0)
    expect(repo.handles[handle.documentId]).toBeUndefined()
  })

  it('survives 1,000 opens and 100 reconnect-style owner rotations without retaining handles', async () => {
    const repo = new Repo({ network: [] })
    const residency = new AutomergeResidencyLeases(repo)
    for (let reconnect = 0; reconnect < 100; reconnect += 1) {
      const owner = `client-${reconnect}`
      for (let open = 0; open < 10; open += 1) {
        const handle = repo.create({ layouts: {}, comments: {}, flows: {}, open })
        residency.acquire(handle, owner, 'perf/v1')
      }
      residency.releaseOwner(owner)
      await residency.drain()
    }
    expect(Object.keys(repo.handles)).toHaveLength(0)
    expect((await residency.snapshot()).evictedDocuments).toBe(1_000)
  }, 20_000)

  it('reports storage-level bytes and workspace/type diagnostics without reading a live document', async () => {
    const repo = new Repo({ network: [] })
    const objectShard = repo.create({ objects: { a: { id: 'a', name: 'A' } } })
    const residency = new AutomergeResidencyLeases(repo, {
      snapshot: (documentIds) => ({
        trackedDocuments: documentIds.length,
        trackedChunkBytes: documentIds.length * 321,
      }),
      forget: () => undefined,
    })
    residency.acquire(objectShard, 'projector', 'landscape/version')
    const liveDocRead = vi.spyOn(objectShard, 'doc').mockImplementation(() => {
      throw new Error('snapshot must not materialize a live Automerge document')
    })
    const snapshot = await residency.snapshot()
    expect(snapshot).toMatchObject({
      handles: 1,
      leasedDocuments: 1,
      byType: { 'object-shard': 1 },
      leasedByWorkspace: { 'landscape/version': 1 },
      durableChunkBytesByWorkspace: { 'landscape/version': 321 },
      durableChunkBytesByType: { 'object-shard': 321 },
      residentDurableBytesTrackedDocuments: 1,
      residentDurableChunkBytes: 321,
    })
    expect(liveDocRead).not.toHaveBeenCalled()
  })

  it('aggregates materialized runtime cost without exposing document or peer identifiers', () => {
    const repo = new Repo({ network: [] })
    const objectShard = repo.create({ objects: { a: { id: 'a', name: 'A' } } })
    repo.create({ layouts: { a: { x: 1, y: 2 } }, comments: {}, flows: {} })
    const residency = new AutomergeResidencyLeases(repo, {
      snapshot: (documentIds) => ({
        trackedDocuments: documentIds.length,
        trackedChunkBytes: documentIds.includes(objectShard.documentId) ? 400 : 50,
      }),
      forget: () => undefined,
    })

    const snapshot = residency.runtimeSnapshot()

    expect(snapshot.handles).toBe(2)
    expect(snapshot.byType['object-shard']).toMatchObject({
      handles: 1,
      durableChunkBytes: 400,
      activePeerDocuments: 0,
    })
    expect(snapshot.byType.diagram).toMatchObject({ handles: 1, durableChunkBytes: 50 })
    expect(snapshot.byType['object-shard'].numOps).toBeGreaterThan(0)
    expect(JSON.stringify(snapshot)).not.toContain(objectShard.documentId)
  })
})

describe('classifyAutomergeDocument', () => {
  it('recognizes core document shapes', () => {
    expect(classifyAutomergeDocument({ modelUrl: '', shardUrls: [] })).toBe('root')
    expect(classifyAutomergeDocument({ objectShardUrls: [], connectionShardUrls: [] })).toBe('model-meta')
    expect(classifyAutomergeDocument({ diagrams: {} })).toBe('registry-shard')
    expect(classifyAutomergeDocument({ layouts: {}, comments: {} })).toBe('diagram')
  })
})

describe('collectAutomergeGarbage', () => {
  it('runs two collections around one event-loop turn when GC is exposed', async () => {
    let collections = 0
    await expect(collectAutomergeGarbage(() => { collections += 1 })).resolves.toBe(true)
    expect(collections).toBe(2)
  })

  it('reports an unavailable collector without pretending to collect', async () => {
    await expect(collectAutomergeGarbage(null)).resolves.toBe(false)
  })

  /**
   * The evict-time listener census.
   *
   * The read-model health signal structurally cannot detect the orphaned-watcher
   * class: `observed_generation` is incremented only from inside the watcher, so
   * orphaning it freezes the counter and the workspace evaluates to `healthy`.
   *
   * This census sits at the one place every orphan must pass through. A ready
   * handle carries a known number of `'change'` listeners; anything beyond that
   * plus what is declared ambient is a component watching a document nobody
   * leased — a listener that is about to stop firing forever.
   */
  describe('evict-time listener census', () => {
    it('the repo uses heads notifications and leaves no baseline change listener on a ready handle', async () => {
      // The census threshold is derived from this number. Measured rather than
      // assumed, so an upstream change fails HERE instead of quietly turning the
      // census into noise — or, far worse, into silence.
      const repo = new Repo({ network: [] })
      const handle = repo.create({ objects: {} })
      await handle.whenReady()
      expect(handle.listenerCount('change')).toBe(REPO_BASELINE_CHANGE_LISTENERS)
      expect(handle.listenerCount('change')).toBe(0)
    })

    it('the baseline is the same for a handle loaded from storage, not just a created one', async () => {
      // The measurement above covers `repo.create()`. Every handle the sweep
      // ever evicts arrived through `repo.find()` instead — a storage load or a
      // peer sync — and the two paths build the handle differently.
      //
      // The census counts DOCUMENTS with at least one unaccounted listener, not
      // listeners, so a baseline one too high would make the common
      // SINGLE-orphan case invisible while two-orphan cases still register.
      const storage = new MemoryStorage()
      const writer = new Repo({ network: [], storage })
      const created = writer.create({ objects: { a: { id: 'a' } } })
      await created.whenReady()
      await writer.flush()

      const reader = new Repo({ network: [], storage })
      const loaded = await reader.find(created.url)
      await loaded.whenReady()

      expect(loaded).not.toBe(created)
      expect(loaded.listenerCount('change')).toBe(REPO_BASELINE_CHANGE_LISTENERS)
      expect(loaded.listenerCount('change')).toBe(0)
    })

    it('forgetAmbientListener drops the marker the failover path leaves behind', async () => {
      // The public method, not `evict()`'s internal delete. `repoFreshness`
      // drops handles without running the census and calls this instead; its own
      // test asserts only that the call HAPPENS, against a fake, so the method's
      // effect is pinned here.
      const repo = new Repo({ network: [] })
      const handle = repo.create({ objects: {} })
      await handle.whenReady()
      const documentId = String(handle.documentId)
      const residency = new AutomergeResidencyLeases(repo)

      handle.on('change', () => {})
      residency.noteAmbientListener(documentId)
      residency.forgetAmbientListener(documentId)

      // With the marker gone, that one listener is unaccounted for again.
      await expect(residency.evict(documentId)).resolves.toBe(true)
      expect((await residency.snapshot()).orphanedListenerEvictions).toBe(1)
    })

    it('forgets the ambient marker, so the NEXT eviction of that id still reports', async () => {
      // A document can be evicted, come back, and be evicted again — the second
      // time through a path that never re-marked it ambient. A marker left over
      // from the first round would silently absorb one real orphan, which is the
      // same failure `forgetAmbientListener` exists to prevent on the failover
      // path.
      const storage = new MemoryStorage()
      const repo = new Repo({ network: [], storage })
      const handle = repo.create({ objects: {} })
      await handle.whenReady()
      await repo.flush()
      const documentId = String(handle.documentId)
      const residency = new AutomergeResidencyLeases(repo)

      handle.on('change', () => {})
      residency.noteAmbientListener(documentId)
      await expect(residency.evict(documentId)).resolves.toBe(true)
      expect((await residency.snapshot()).orphanedListenerEvictions).toBe(0)

      // Same document id, new handle, a real unaccounted watcher, and no sweep
      // has passed over it yet.
      const reopened = await repo.find(handle.url)
      await reopened.whenReady()
      expect(String(reopened.documentId)).toBe(documentId)
      reopened.on('change', () => {})

      await expect(residency.evict(documentId)).resolves.toBe(true)
      expect((await residency.snapshot()).orphanedListenerEvictions).toBe(1)
    })

    it('counts a document evicted while something unaccounted-for was watching it', async () => {
      const repo = new Repo({ network: [] })
      const handle = repo.create({ objects: { a: { id: 'a' } } })
      await handle.whenReady()
      const residency = new AutomergeResidencyLeases(repo)

      // A projector attaches a watcher and nobody leases the document — exactly
      // the shape of the bug this exists to surface.
      handle.on('change', () => {})

      await expect(residency.evict(String(handle.documentId))).resolves.toBe(true)

      const snapshot = await residency.snapshot()
      expect(snapshot.orphanedListenerEvictions).toBe(1)
      expect(snapshot.orphanedListenersByType).toEqual({ 'object-shard': 1 })
    })

    it('stays silent for a document nobody was watching', async () => {
      const repo = new Repo({ network: [] })
      const handle = repo.create({ objects: {} })
      await handle.whenReady()
      const residency = new AutomergeResidencyLeases(repo)

      await expect(residency.evict(String(handle.documentId))).resolves.toBe(true)

      expect((await residency.snapshot()).orphanedListenerEvictions).toBe(0)
    })

    it('does not count the idle sweep ambient tracker on a lease release', async () => {
      // The sweep attaches its 'change' tracker to every READY handle it
      // iterates — before the lease check — so a leased, projector-held document
      // acquires it within one sweep. `releaseOwner`/`replaceOwner` then evict
      // without declaring any owned listeners, because they have no idea the
      // sweep exists. Counting that tracker would make the census non-zero at
      // steady state on any READ_MODEL=on deployment — a detector that always
      // fires reports nothing.
      const repo = new Repo({ network: [] })
      const handle = repo.create({ objects: {} })
      await handle.whenReady()
      const residency = new AutomergeResidencyLeases(repo)
      residency.acquire(handle, 'projector-a', 'landscape/v1')

      // ...one sweep passes over it while it is still leased.
      handle.on('change', () => {})
      residency.noteAmbientListener(String(handle.documentId))

      residency.releaseOwner('projector-a')
      await residency.drain()

      expect(repo.handles[handle.documentId]).toBeUndefined()
      expect((await residency.snapshot()).orphanedListenerEvictions).toBe(0)
    })

    it('still counts a real watcher on a swept document', async () => {
      // The ambient tracker is worth exactly one listener. A projector watching
      // the same document without a lease must still be reported.
      const repo = new Repo({ network: [] })
      const handle = repo.create({ objects: {} })
      await handle.whenReady()
      const residency = new AutomergeResidencyLeases(repo)
      handle.on('change', () => {})
      residency.noteAmbientListener(String(handle.documentId))
      handle.on('change', () => {})

      await expect(residency.evict(String(handle.documentId))).resolves.toBe(true)

      expect((await residency.snapshot()).orphanedListenerEvictions).toBe(1)
    })

    it('does not count a watcher that detaches on the eviction hook', async () => {
      // An orphan is a listener still attached AFTER everyone who knows about
      // eviction has cleaned up. A component that subscribes to onBeforeEvict
      // and detaches there is doing exactly what it should — the read-model
      // projector watches diagram documents this way, deliberately unleased —
      // and must not be reported.
      const repo = new Repo({ network: [] })
      const handle = repo.create({ objects: {} })
      await handle.whenReady()
      const residency = new AutomergeResidencyLeases(repo)
      const onChange = () => {}
      handle.on('change', onChange)
      residency.onBeforeEvict(() => { handle.off('change', onChange) })

      await expect(residency.evict(String(handle.documentId))).resolves.toBe(true)

      expect((await residency.snapshot()).orphanedListenerEvictions).toBe(0)
    })
  })
})
