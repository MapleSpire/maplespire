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

// The browser side of server/patch-automerge-chunk-coverage.mjs: the same
// automerge-repo runs here over IndexedDB, where a chunk it deletes may be an
// offline edit no server has yet. The real Repo and the real IndexedDB adapter
// over fake-indexeddb; the failures and the order are FORCED. Two tabs are two
// Repos on one database.
import 'fake-indexeddb/auto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle, type DocumentId, type StorageKey } from '@automerge/automerge-repo'
import { IndexedDBStorageAdapter } from '@automerge/automerge-repo-storage-indexeddb'

type Doc = Record<string, unknown>

class FailingAdapter extends IndexedDBStorageAdapter {
  failNext = false
  /** Runs once, after the next snapshot range was sampled. */
  afterSnapshots: (() => Promise<void>) | null = null
  override async loadRange(prefix: StorageKey) {
    if (this.failNext) { this.failNext = false; throw new Error('storage read failed') }
    const chunks = await super.loadRange(prefix)
    if (prefix[1] === 'snapshot' && this.afterSnapshots) {
      const run = this.afterSnapshots
      this.afterSnapshots = null
      await run()
    }
    return chunks
  }
}

describe('an offline edit only IndexedDB holds survives a partial read', () => {
  const rejections: string[] = []
  const previous = process.listeners('unhandledRejection')
  const record = (error: unknown) => { rejections.push(String(error)) }
  let databases = 0
  const database = () => `partial-load-${databases++}`
  const tab = (storage: IndexedDBStorageAdapter) => new Repo({ storage, network: [], saveDebounceRate: 5 })
  const cold = async (name: string, url: AutomergeUrl) =>
    (await tab(new IndexedDBStorageAdapter(name)).find<Doc>(url)).doc() as A.Doc<Doc>

  beforeAll(() => {
    process.removeAllListeners('unhandledRejection')
    process.on('unhandledRejection', record)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterAll(() => {
    process.off('unhandledRejection', record)
    for (const listener of previous) process.on('unhandledRejection', listener)
    vi.restoreAllMocks()
  })

  /** The server's copy (`old`), and an offline edit stored here only. */
  async function offlineEdit(name: string) {
    const repo = tab(new IndexedDBStorageAdapter(name))
    const handle = repo.create<Doc>({ a: 1 })
    await repo.flush()
    const old = A.clone(handle.doc() as A.Doc<Doc>)
    handle.change((d) => { d.offline = 'not sent yet' })
    await repo.flush()
    return { old, url: handle.url as AutomergeUrl, id: handle.documentId as DocumentId }
  }

  it('evicted, the re-read fails, the server delivers its older copy, an edit is saved', async () => {
    const name = database()
    const { old, url, id } = await offlineEdit(name)
    const storage = new FailingAdapter(name)
    const repo = tab(storage)
    await repo.find(url)
    await repo.removeFromCache(id)
    const seen = rejections.length
    storage.failNext = true
    repo.findWithProgress(url)
    await vi.waitFor(() => expect(rejections.length).toBe(seen + 1))
    const handle = repo.synchronizer.docSynchronizers[id]!.query.handle as DocHandle<Doc>
    handle.update((d) => A.merge(d, A.clone(old)))
    handle.change((d) => { d.later = 1 })
    await repo.flush([id])
    expect(await cold(name, url)).toEqual({ a: 1, offline: 'not sent yet', later: 1 })
  })

  it('another tab compacts between the two range reads, after the server delivered', async () => {
    const name = database()
    const { old, url, id } = await offlineEdit(name)
    const other = tab(new IndexedDBStorageAdapter(name))
    const theirs = await other.find<Doc>(url)
    const storage = new FailingAdapter(name)
    // The other tab saves twice while this one is between its two reads: a
    // snapshot (which replaces what was just read), then, the document having
    // outgrown the always-compact size, an increment on top of it.
    storage.afterSnapshots = async () => {
      theirs.change((d) => { d.text = Array.from({ length: 400 }, (_, i) => `${i * 7919}`).join('-') })
      await other.flush([id])
      theirs.change((d) => { d.offline2 = 'in the other tab' })
      await other.flush([id])
    }
    const repo = tab(storage)
    const progress = repo.findWithProgress(url)
    const handle = repo.synchronizer.docSynchronizers[id]!.query.handle as DocHandle<Doc>
    handle.update((d) => A.merge(d, A.clone(old))) // the server, before storage
    await vi.waitFor(() => expect((progress as unknown as { peek(): { sources: Record<string, string> } }).peek().sources.storage).toBe('ready'))
    for (let i = 0; i < 3; i += 1) { handle.change((d) => { d[`mine${i}`] = i }); await repo.flush([id]) }
    expect(await cold(name, url)).toMatchObject({ offline: 'not sent yet', offline2: 'in the other tab', mine0: 0, mine2: 2 })
  })
})
