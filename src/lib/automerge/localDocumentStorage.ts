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
 * The chunk a complete offline copy keeps per diagram, across a server
 * that went BACK (a restored backup).
 *
 * That chunk is one key, overwritten by each copy, which loses nothing while
 * each copy extends the previous one. After a restore it does not, so:
 *
 * - a replaced chunk whose history the new one lacks is SET ASIDE. An edit made
 *   offline on top of it is an increment whose dependencies would be gone, and
 *   Automerge would never show it again. It is loaded only when a local
 *   increment needs it: loaded always, it would bring back in every diagram
 *   what the restore undid.
 * - the documents of a copy that replaces another one are STAGED under keys
 *   no document load reads, until that copy is complete.
 *
 * Both hold for the tabs that run this code. A tab of an older build reads every
 * chunk of a document, set aside or not, and overwrites without setting aside.
 */

import { getHeads, getMissingDeps, hasHeads, init, load, loadIncremental, type Doc } from '@automerge/automerge'
import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import { IndexedDBStorageAdapter } from '@automerge/automerge-repo-storage-indexeddb'

/** The key segment of the copy's chunk (`[documentId, 'incremental', this]`). */
export const COPIED_DOCUMENT_CHUNK = 'offline-copy'
/** Followed by the heads of the history set aside: compaction deletes chunks by
 * the key it loaded them from, so this key never changes its content. The key
 * above does, which is why `remove` checks it. */
export const PREVIOUS_COPIED_DOCUMENT_CHUNK = 'offline-copy-previous-'
/** `[this, workspaceKey, stage, documentId]`: outside every document's range. */
const STAGED_DOCUMENTS = 'offline-copy-staged'

type Chunk = Awaited<ReturnType<StorageAdapterInterface['loadRange']>>[number]
type StoredChunk = { key: string[]; binary: Uint8Array }

/** The heads `next` does not hold of the chunk it is about to overwrite. */
function historyLost(documentId: string, current: Uint8Array, next: Uint8Array): string[] | null {
  let doc: Doc<unknown>
  try {
    doc = load(current)
  } catch (error) {
    // Nothing can be read from it, here or by a later open.
    console.error('[offline copy] a stored copy chunk does not decode; it is replaced', documentId, error)
    return null
  }
  const heads = getHeads(doc)
  return hasHeads(load(next), heads) ? null : heads
}

/** Do these chunks hold a change whose dependencies none of them holds? */
function lacksHistory(chunks: readonly Chunk[]): boolean {
  let doc = init<unknown>()
  for (const { data } of chunks) if (data) doc = loadIncremental(doc, data)
  return getMissingDeps(doc, []).length > 0
}

/** FNV-1a, with the length: tells two versions of one chunk apart. */
function digest(bytes: Uint8Array): string {
  let hash = 0x811c9dc5
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193)
  return `${bytes.byteLength}:${hash >>> 0}`
}

const isCopyChunk = (key: readonly string[]) => key[1] === 'incremental' && key[2] === COPIED_DOCUMENT_CHUNK

/** The browser's Automerge store. */
export class LocalDocumentStorage extends IndexedDBStorageAdapter {
  /** Per document, the copy chunk this tab has loaded. */
  private readonly loadedCopies = new Map<string, string>()

  /** Compaction removes the chunks it has loaded. A copy's chunk may have been
   * overwritten since by another copy, which no snapshot holds: it stays. */
  async remove(key: string[]): Promise<void> {
    const loaded = isCopyChunk(key) ? this.loadedCopies.get(key[0]) : undefined
    if (loaded === undefined) return super.remove(key)
    await this.inTransaction((store) => {
      const current = store.get(key) as IDBRequest<StoredChunk | undefined>
      current.onsuccess = () => {
        if (current.result && digest(current.result.binary) === loaded) store.delete(key)
      }
    })
  }

  async loadRange(keyPrefix: string[]): Promise<Chunk[]> {
    const chunks = await super.loadRange(keyPrefix)
    for (const { key, data } of chunks) if (data && isCopyChunk(key)) this.loadedCopies.set(key[0], digest(data))
    const isKept = ({ key }: Chunk) => key[1] === 'incremental' && Boolean(key[2]?.startsWith(PREVIOUS_COPIED_DOCUMENT_CHUNK))
    const others = chunks.filter((chunk) => !isKept(chunk))
    if (others.length === chunks.length) return chunks
    const documentId = chunks[0].key[0]
    try {
      const snapshots = await super.loadRange([documentId, 'snapshot'])
      return lacksHistory([...snapshots, ...others]) ? chunks : others
    } catch (error) {
      // Undecidable (a chunk that does not decode): too much history, never too little.
      console.error('[offline copy] a kept history could not be assessed; it is loaded', documentId, error)
      return chunks
    }
  }

  /** Overwrite a document's copy chunk, setting aside the history it would lose. */
  async saveCopiedDocument(documentId: string, next: Uint8Array): Promise<void> {
    await this.inTransaction((store) => { this.replaceCopyChunk(store, documentId, next) })
  }

  async stageCopiedDocument(workspaceKey: string, stage: string, documentId: string, bytes: Uint8Array): Promise<void> {
    await this.inTransaction((store) => {
      const key = [STAGED_DOCUMENTS, workspaceKey, stage, documentId]
      store.put({ key, binary: bytes } satisfies StoredChunk, key)
    })
  }

  /** Put every document of a stage in its place. One transaction per document:
   * interrupted, or run by two tabs, it is resumed and ends the same. */
  async publishStagedDocuments(workspaceKey: string, stage: string): Promise<void> {
    for (const key of await this.stagedKeys([workspaceKey, stage])) {
      await this.inTransaction((store) => {
        const staged = store.get(key) as IDBRequest<StoredChunk | undefined>
        staged.onsuccess = () => {
          if (!staged.result) return
          this.replaceCopyChunk(store, key[3], staged.result.binary)
          store.delete(key)
        }
      })
    }
  }

  /** Remove what abandoned replacements staged for a workspace. */
  async discardStagedDocuments(workspaceKey: string, abandoned: (stage: string) => boolean): Promise<void> {
    const keys = (await this.stagedKeys([workspaceKey])).filter((key) => abandoned(key[2]))
    if (keys.length) await this.inTransaction((store) => { for (const key of keys) store.delete(key) })
  }

  private replaceCopyChunk(store: IDBObjectStore, documentId: string, next: Uint8Array): void {
    const key = [documentId, 'incremental', COPIED_DOCUMENT_CHUNK]
    const current = store.get(key) as IDBRequest<StoredChunk | undefined>
    current.onsuccess = () => {
      const lost = current.result && historyLost(documentId, current.result.binary, next)
      if (lost) {
        const keptKey = [documentId, 'incremental', `${PREVIOUS_COPIED_DOCUMENT_CHUNK}${lost.join('-')}`]
        store.put({ key: keptKey, binary: current.result!.binary } satisfies StoredChunk, keptKey)
      }
      store.put({ key, binary: next } satisfies StoredChunk, key)
    }
  }

  private async stagedKeys(prefix: string[]): Promise<string[][]> {
    let found: IDBRequest<IDBValidKey[]> | undefined
    await this.inTransaction((store) => {
      const from = [STAGED_DOCUMENTS, ...prefix]
      found = store.getAllKeys(IDBKeyRange.bound(from, [...from, []]))
    }, 'readonly')
    return found!.result as string[][]
  }

  private async inTransaction(work: (store: IDBObjectStore) => void, mode: IDBTransactionMode = 'readwrite'): Promise<void> {
    // The adapter keeps its connection private and offers no transaction.
    const { dbPromise, store } = this as unknown as { dbPromise: Promise<IDBDatabase>; store: string }
    const db = await dbPromise
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(store, mode)
      transaction.oncomplete = () => resolve()
      // A quota failure at commit only aborts.
      transaction.onabort = () => reject(transaction.error ?? new DOMException('The transaction was aborted', 'AbortError'))
      work(transaction.objectStore(store))
    })
  }
}
