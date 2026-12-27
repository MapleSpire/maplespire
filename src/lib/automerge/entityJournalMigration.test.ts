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
 * A browser goes from the v4 journal to the v5 one, on the disk.
 * The old build is its own class, frozen (`entityIntentsV4.testkit.ts`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { C4Object } from '../../types'
import { createMemoryKvStore, type KvStore } from '../modelQuery/kvStore'
import {
  entityIntentTabId, hydrateEntityIntents, pendingEntityIntents, persistEntityIntents, readOtherLedgers, TAB_ALIVE_LOCK_PREFIX,
} from './entityIntents'
import { PendingEntityIntents as EntityIntentsV4 } from './entityIntentsV4.testkit'

const WS = 'landscape-1::version-1'
const HERE = 'landscape-1/V1'
const V4_KEY = 'pending-entity-intents:v4:tab:old-tab'
const V4_TABS = 'pending-entity-intents:v4:tabs'
const V5_KEY = `pending-entity-intents:v5:tab:${entityIntentTabId}`

const drawn = { id: 'z', type: 'system', name: 'drawn', position: { x: 0, y: 0 }, size: { width: 1, height: 1 } } as unknown as C4Object
const named = (name: string) => ({ ...drawn, name })
const at = { carriers: [{ documentId: 'doc', heads: ['h'] }] }
/** The documents of the version shown, up to date. */
const shows = (current: C4Object) => ({
  current: current as unknown as Record<string, unknown>, upToDate: true, holds: () => false, serverHolds: () => false, others: [], live: () => false,
})
const ledger = () => pendingEntityIntents.ledgers(WS).ledger('object', 'z')
const locks = (alive: string[]) => vi.stubGlobal('navigator', {
  ...globalThis.navigator,
  locks: { query: async () => ({ held: alive.map((tab) => ({ name: TAB_ALIVE_LOCK_PREFIX + tab, mode: 'exclusive' })) }), request: async () => undefined },
})

/** A page of the old build: types a name and keeps its journal on the disk. */
function oldPage(store: KvStore) {
  const journal = new EntityIntentsV4()
  let shown = drawn
  return {
    async type(name: string) {
      const before = shown
      shown = named(name)
      journal.recordUpsert(WS, 'object', 'z', shown, drawn)
      journal.noteTyped(WS, 'object', 'z', before)
      await store.set(V4_KEY, journal.serialize(WS))
      await store.update<string[]>(V4_TABS, (tabs) => [...new Set([...(tabs ?? []), 'old-tab'])])
    },
  }
}

describe('from the v4 journal to the v5 one', () => {
  beforeEach(() => {
    pendingEntityIntents.__forgetInMemoryForTest(WS)
    pendingEntityIntents.showing(WS, HERE)
    locks([])
  })
  afterEach(() => {
    pendingEntityIntents.__forgetInMemoryForTest(WS)
    vi.unstubAllGlobals()
  })

  it('the disk refuses the v5 journal: the v4 one is untouched, the work still counts, and the next page takes it', async () => {
    const store = createMemoryKvStore()
    await oldPage(store).type('Marie')
    const before = structuredClone([await store.get(V4_KEY), await store.get(V4_TABS)])
    const full: KvStore = {
      ...store,
      set: async (key, value) => {
        if (key === V5_KEY) throw new DOMException('no space left', 'QuotaExceededError')
        return store.set(key, value)
      },
    }
    await expect(hydrateEntityIntents(full, WS)).rejects.toThrow('no space left')
    expect([await store.get(V4_KEY), await store.get(V4_TABS)]).toEqual(before)
    expect(await store.get(V5_KEY)).toBeUndefined()
    expect(pendingEntityIntents.pendingCount(WS), 'what the badge counts').toBe(1)
    pendingEntityIntents.__forgetInMemoryForTest(WS)
    pendingEntityIntents.showing(WS, HERE)
    await hydrateEntityIntents(store, WS)
    expect(await store.get(V5_KEY)).toHaveLength(1)
    expect(await store.get(V4_KEY)).toEqual([])
    expect(ledger()?.plan(shows(drawn), at).write).toEqual({ name: 'Marie' })
  })

  it('the page dies between the v5 write and the emptying of the v4 key: one record, not two', async () => {
    const store = createMemoryKvStore()
    await oldPage(store).type('Marie')
    const dying: KvStore = {
      ...store,
      update: async (key, updater) => {
        if (key === V4_KEY) throw new Error('the page is gone')
        return store.update(key, updater)
      },
    }
    await expect(hydrateEntityIntents(dying, WS)).rejects.toThrow('the page is gone')
    expect(await store.get(V5_KEY), 'void-run guard: written').toHaveLength(1)
    expect(await store.get(V4_KEY), 'void-run guard: still there').toHaveLength(1)
    pendingEntityIntents.__forgetInMemoryForTest(WS)
    pendingEntityIntents.showing(WS, HERE)
    await hydrateEntityIntents(store, WS)
    expect(ledger()?.records()).toHaveLength(1)
    expect(await store.get(V4_KEY)).toEqual([])
  })

  it('an old page still open keeps its journal: the new page takes nothing from it, and reads it as another tab\'s', async () => {
    const store = createMemoryKvStore()
    await oldPage(store).type('Marie')
    const before = structuredClone(await store.get(V4_KEY))
    locks(['old-tab'])
    await hydrateEntityIntents(store, WS)
    expect(ledger()).toBeUndefined()
    expect(await store.get(V4_KEY)).toEqual(before)
    expect(await store.get(V4_TABS)).toEqual(['old-tab'])
    await readOtherLedgers(store, WS)
    expect(pendingEntityIntents.ledgers(WS).othersOf('object', 'z')).toMatchObject([{ op: 'upsert', texts: { name: { value: 'Marie' } } }])
    // It closes: the next page takes it, once.
    locks([])
    await hydrateEntityIntents(store, WS)
    expect(ledger()?.records()).toHaveLength(1)
    expect(await store.get(V4_KEY)).toEqual([])
  })

  it('no Web Locks, an old page still open writes its journal again: the same text is one record, and its last text wins', async () => {
    vi.stubGlobal('navigator', { ...globalThis.navigator, locks: undefined })
    const store = createMemoryKvStore()
    const old = oldPage(store)
    await old.type('Mar')
    await hydrateEntityIntents(store, WS)
    await old.type('Marie')
    await hydrateEntityIntents(store, WS)
    expect(ledger()?.plan(shows(drawn), at)).toMatchObject({ rows: [], write: { name: 'Marie' } })
  })

  it('the same text taken again after the server confirmed it changes nothing, and never covers what a colleague wrote since', async () => {
    vi.stubGlobal('navigator', { ...globalThis.navigator, locks: undefined })
    const store = createMemoryKvStore()
    const old = oldPage(store)
    await old.type('Marie')
    await hydrateEntityIntents(store, WS)
    ledger()!.written({ ...shows(named('Marie')), holds: () => true }, at, new Set(['name']))
    ledger()!.confirm(() => true)
    await persistEntityIntents(store, WS)
    expect(ledger()?.empty ?? true, 'void-run guard: confirmed').toBe(true)
    // The old page, which never heard of it, writes its journal once more.
    await old.type('Marie')
    await hydrateEntityIntents(store, WS)
    expect(ledger()?.records(), 'void-run guard: taken again').toHaveLength(1)
    const same = ledger()!.plan(shows(named('Marie')), at)
    expect([same.write, same.rows]).toEqual([undefined, []])
    const beside = ledger()!.plan(shows(named('Paul')), at)
    expect(beside.write).toBeUndefined()
    expect(beside.rows).toMatchObject([{ kind: 'field', field: 'name', mine: 'Marie', theirs: 'Paul' }])
  })
})
