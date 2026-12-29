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

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KvStore } from '../modelQuery/kvStore'
import {
  DiagramMemberIntents,
  diagramMemberIntents,
  hydrateDiagramMemberIntents,
  noteLastGestures,
  persistDiagramMemberIntents,
  withCopiedGestures,
} from './diagramMemberIntents'
import { TAB_COPY_MAX_CHARS, dropTabCopy, readTabCopies, writeTabCopy } from './memberJournalCopy'

const kv = new Map<string, unknown>()
let beforeWrite: () => void | Promise<unknown> = () => {}
const store = {
  get: async (key: string) => kv.get(key),
  set: async (key: string, value: unknown) => { await beforeWrite(); kv.set(key, value) },
  del: async (key: string) => { await beforeWrite(); kv.delete(key) },
  update: async (key: string, fn: (value: unknown) => unknown) => { await beforeWrite(); kv.set(key, fn(kv.get(key))) },
} as unknown as KvStore
vi.mock('../modelQuery/kvStore', () => ({ workspaceKvStore: () => store }))

const KEY = 'land/version'
const JOURNAL = 'member-journal'
const gesture = (id: string) => ({ diagramId: 'd', diagramName: 'd', list: 'objectIds' as const, id, entityName: id, present: true })
const dead = () => { throw new Error('database closed') }
const copies = () => [...readTabCopies<unknown[]>(JOURNAL, KEY)!.values()]
const pendingIds = () => diagramMemberIntents.pending(KEY, 'd').map(({ id }) => id).sort()

describe('the second copy of the members\' journal', () => {
  beforeEach(() => {
    beforeWrite = () => {}
    kv.clear()
    localStorage.clear()
    diagramMemberIntents.__forgetInMemoryForTest(KEY)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => vi.restoreAllMocks())

  it('goes once the database has the journal, and stays when it does not take it', async () => {
    diagramMemberIntents.record(KEY, gesture('a'))
    await persistDiagramMemberIntents(store, KEY)
    expect(copies()).toEqual([])
    beforeWrite = dead
    await expect(persistDiagramMemberIntents(store, KEY)).rejects.toThrow('database closed')
    expect(copies()).toEqual([[expect.objectContaining({ id: 'a' })]])
  })

  it('an earlier write that ends late does not take away the copy of a later one', async () => {
    let end = () => {}
    beforeWrite = () => new Promise<void>((resolve) => { end = resolve })
    diagramMemberIntents.record(KEY, gesture('a'))
    const first = persistDiagramMemberIntents(store, KEY)
    await Promise.resolve()
    const endFirst = end
    beforeWrite = dead
    diagramMemberIntents.record(KEY, gesture('b'))
    await persistDiagramMemberIntents(store, KEY).catch(() => undefined)
    beforeWrite = () => {}
    endFirst()
    await first
    expect(copies()).toEqual([[expect.objectContaining({ id: 'a' }), expect.objectContaining({ id: 'b' })]])
  })

  it('is adopted from a closed tab instead of what the database has of that tab, an empty one included', async () => {
    const closed = new DiagramMemberIntents('closed-tab')
    closed.record(KEY, gesture('new'))
    kv.set('pending-diagram-member-intents:v1:tabs', ['closed-tab'])
    writeTabCopy(JOURNAL, KEY, 'closed-tab', closed.serialize(KEY))
    const older = new DiagramMemberIntents('closed-tab')
    older.record(KEY, gesture('older'))
    kv.set('pending-diagram-member-intents:v1:tab:closed-tab', older.serialize(KEY))
    await hydrateDiagramMemberIntents(store, KEY)
    expect(pendingIds()).toEqual(['new'])
    expect(copies(), 'the database has it now').toEqual([])
  })

  it('a database that still fails leaves an adopted copy under this tab\'s name', async () => {
    const closed = new DiagramMemberIntents('closed-tab')
    closed.record(KEY, gesture('new'))
    writeTabCopy(JOURNAL, KEY, 'closed-tab', closed.serialize(KEY))
    beforeWrite = dead
    await hydrateDiagramMemberIntents(store, KEY).catch(() => undefined)
    expect(pendingIds()).toEqual(['new'])
    expect(copies().filter((entries) => entries.length > 0)).toEqual([[expect.objectContaining({ id: 'new' })]])
    expect(readTabCopies(JOURNAL, KEY)!.get('closed-tab'), 'taken over').toEqual([])
  })

  it('what a closed tab\'s copy settled is not made again from the database, when its adoption fails', async () => {
    const closed = new DiagramMemberIntents('closed-tab')
    closed.record(KEY, gesture('settled-since'))
    kv.set('pending-diagram-member-intents:v1:tabs', ['closed-tab'])
    kv.set('pending-diagram-member-intents:v1:tab:closed-tab', closed.serialize(KEY))
    writeTabCopy(JOURNAL, KEY, 'closed-tab', [])
    beforeWrite = dead
    await hydrateDiagramMemberIntents(store, KEY).catch(() => undefined)
    beforeWrite = () => {}
    diagramMemberIntents.__forgetInMemoryForTest(KEY)
    await hydrateDiagramMemberIntents(store, KEY)
    expect(pendingIds()).toEqual([])
    expect(readTabCopies(JOURNAL, KEY)!.size, 'and nothing is left behind').toBe(0)
  })

  it('keeps no older value when the new one does not fit', () => {
    expect(writeTabCopy('k', 's', 't', 'old')).toBe(true)
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    expect(writeTabCopy('k', 's', 't', 'new')).toBe(false)
    full.mockRestore()
    expect(readTabCopies('k', 's')!.size).toBe(0)
  })

  it('leaves the storage to the rest of the app when it is too long', () => {
    expect(writeTabCopy('k', 's', 't', 'x'.repeat(TAB_COPY_MAX_CHARS - 2))).toBe(true)
    expect(writeTabCopy('k', 's', 't', 'x'.repeat(TAB_COPY_MAX_CHARS - 1))).toBe(false)
    expect(readTabCopies('k', 's')!.size, 'and keeps no older value').toBe(0)
  })

  it('reads its own workspace only, and leaves out what is not readable', () => {
    writeTabCopy('k', 'land', 't', 1)
    writeTabCopy('k', 'land:t', 'u', 2)
    writeTabCopy('k', 'land', 'broken', 3)
    const key = Object.keys(localStorage).find((name) => name.endsWith(':broken'))!
    localStorage.setItem(key, '{')
    expect([...readTabCopies('k', 'land')!]).toEqual([['t', 1]])
    dropTabCopy('k', 'land', 't')
    expect([...readTabCopies('k', 'land:t')!]).toEqual([['u', 2]])
  })

  it('the last gestures kept there are bounded, per tab and in tabs, the latest first', async () => {
    beforeWrite = dead
    const now = Date.now()
    for (let tab = 0; tab < 35; tab += 1) {
      const journal = new DiagramMemberIntents(`tab-${tab}`)
      await noteLastGestures(KEY, [journal.record(KEY, gesture(`of-${tab}`), now - 10_000 + tab)]).catch(() => undefined)
    }
    const many = new DiagramMemberIntents('many')
    await noteLastGestures(KEY, Array.from({ length: 250 }, (_, i) => many.record(KEY, gesture(`m-${i}`), now - 5_000 + i))).catch(() => undefined)
    const kept = Object.values(withCopiedGestures(KEY, null)!)
    expect(kept.filter(({ by }) => by === 'many')).toHaveLength(200)
    expect(new Set(kept.map(({ by }) => by)).size).toBe(31)
    expect(kept.some(({ by }) => by === 'tab-34')).toBe(true)
    expect(kept.some(({ by }) => by === 'tab-0')).toBe(false)
    expect(Math.min(...kept.filter(({ by }) => by === 'many').map(({ recordedAt }) => recordedAt))).toBe(now - 5_000 + 50)
  })
})
