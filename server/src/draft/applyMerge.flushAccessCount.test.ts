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

import { describe, it, expect } from 'vitest'
import {
  Repo,
  type Chunk,
  type DocumentId,
  type StorageAdapterInterface,
  type StorageKey,
} from '@automerge/automerge-repo'
import { changeNoted, withWriteLedger } from '../durableWrites.js'

/**
 * The confirmation of a merge must not read `repo.handles`.
 *
 * `Repo.get handles()` is NOT a table: it allocates a fresh `Record` and copies
 * every entry of `#queries` on EACH access (~0.2 ms at n=1000, ~3.4 ms at
 * n=10000). Reading it once per touched document makes a merge of m documents
 * on a repo of n resident documents O(n*m) — a cost, not a wrong answer.
 *
 * A test observing only the RESULT (documents are durable) would pass the
 * O(n*m) version too, so the assertion is on the NUMBER OF ACCESSES — never on
 * a duration. A document dropped before its save: `mergeConfirmed.test.ts`.
 */

/** In-memory `StorageAdapterInterface`, same shape as `automergeServer.test.ts`. */
class MemoryStorage implements StorageAdapterInterface {
  private readonly entries = new Map<string, { key: StorageKey; data: Uint8Array }>()

  private keyText(key: StorageKey): string {
    return key.join('/')
  }

  async load(key: StorageKey): Promise<Uint8Array | undefined> {
    return this.entries.get(this.keyText(key))?.data.slice()
  }

  async save(key: StorageKey, data: Uint8Array): Promise<void> {
    this.entries.set(this.keyText(key), { key: [...key], data: data.slice() })
  }

  async remove(key: StorageKey): Promise<void> {
    this.entries.delete(this.keyText(key))
  }

  async loadRange(keyPrefix: StorageKey): Promise<Chunk[]> {
    return [...this.entries.values()]
      .filter(({ key }) => keyPrefix.every((part, index) => key[index] === part))
      .map(({ key, data }) => ({ key: [...key], data: data.slice() }))
  }

  async removeRange(keyPrefix: StorageKey): Promise<void> {
    for (const [text, { key }] of this.entries) {
      if (keyPrefix.every((part, index) => key[index] === part)) this.entries.delete(text)
    }
  }
}

/**
 * Counts reads of `repo.handles`. Deliberately duplicated from
 * `automergeServer.residentHeads.test.ts`: a `*.test.ts` must not import
 * another, and server code must never be able to import a shared test folder.
 */
function countHandlesReads(repo: Repo): () => number {
  let handlesReads = 0
  const original = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(repo), 'handles')
  expect(original?.get, 'repo.handles must still be a getter').toBeTypeOf('function')
  Object.defineProperty(repo, 'handles', {
    configurable: true,
    get() { handlesReads += 1; return original!.get!.call(repo) },
  })
  return () => handlesReads
}

/**
 * Records each `repo.flush` call as its flattened id list (`'a|b'`). A global
 * flush with no argument records as `''`.
 */
function recordFlushCalls(repo: Repo): string[] {
  const calls: string[] = []
  const original = repo.flush.bind(repo)
  Object.defineProperty(repo, 'flush', {
    configurable: true,
    value: async (documents?: DocumentId[]): Promise<void> => {
      calls.push((documents ?? []).join('|'))
      await original(documents)
    },
  })
  return calls
}

describe('T11.3bis site C — la confirmation ne touche jamais repo.handles', () => {
  it('confirme 50 documents résidents avec ZÉRO lecture de repo.handles', async () => {
    const repo = new Repo({ storage: new MemoryStorage(), network: [], saveDebounceRate: 60_000 })
    const handles = Array.from({ length: 50 }, (_, index) => repo.create<{ marker: string }>({ marker: `initial-${index}` }))
    const ids = handles.map((handle) => handle.documentId)
    await repo.flush(ids)

    // Guard (before instrumenting): the 50 documents are REALLY resident.
    // Without it, a loop that did nothing at all would pass.
    expect(Object.keys(repo.handles).sort(), 'les 50 documents doivent être résidents').toEqual([...ids].sort())

    const flushed = recordFlushCalls(repo)
    const reads = countHandlesReads(repo)
    await withWriteLedger(repo, async (confirm) => {
      handles.forEach((handle, index) => changeNoted(handle, (doc) => { doc.marker = `merged-${index}` }))
      await confirm()
    })

    expect(flushed.sort(), 'un flush scopé par document touché').toEqual([...ids].sort())
    // Not "small": ZERO.
    expect(reads(), 'la confirmation ne doit pas lire repo.handles').toBe(0)
  })
})
