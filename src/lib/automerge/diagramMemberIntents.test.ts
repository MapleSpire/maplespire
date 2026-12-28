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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __setWorkspaceKvBaseForTest, createMemoryKvStore } from '../modelQuery/kvStore'
import { TAB_ALIVE_LOCK_PREFIX } from './entityIntents'
import {
  DIAGRAM_MEMBER_JOURNAL_LAYOUT,
  DiagramMemberIntents,
  diagramMemberIntents,
  hydrateDiagramMemberIntents,
  lastGestures,
  memberKey,
  memberStage,
  noteLastGestures,
  persistDiagramMemberIntents,
  type DiagramMemberIntent,
  type MemberGesture,
} from './diagramMemberIntents'

const WS = 'default/current'
const V1 = 'default/V1'
const V2 = 'default/V2'
const put = (id: string, present = true, more: Partial<MemberGesture> = {}): MemberGesture =>
  ({ diagramId: 'D', diagramName: 'Shared', list: 'objectIds', id, entityName: id, present, writtenInWorkspace: V1, ...more })
const sent = (heads = ['h1'], workspace: string | null = V1) => ({ workspace, carriers: [{ documentId: 'doc', heads }] })
const stages = (journal: DiagramMemberIntents) =>
  Object.fromEntries(journal.serialize(WS).map((record) => [record.id, memberStage(record)]))

describe('diagram member journal', () => {
  it('the last gesture wins, starts afresh, and keeps the base of its series', () => {
    const journal = new DiagramMemberIntents('t1')
    const first = journal.record(WS, put('a', false), 1)
    journal.noteExpressed(WS, [first], { id: 'doc', heads: ['h'] })
    const second = journal.record(WS, put('a', true), 2)
    expect(second.base).toBe(true)
    expect(journal.serialize(WS)).toEqual([expect.objectContaining({ present: true, base: true, revision: 2 })])
    expect(journal.serialize(WS)[0]).not.toHaveProperty('expressedIn')
  })

  it('keeps where the member was before the series, until a write', () => {
    const at = (x: number) => ({ layout: { position: { x, y: 0 }, size: { width: 3, height: 4 } } })
    const journal = new DiagramMemberIntents('t1')
    journal.record(WS, put('a', false, { leftAt: at(1) }))
    expect(journal.record(WS, put('a', true, at(2))).leftAt).toEqual(at(1))
    expect(journal.record(WS, put('a', false, { leftAt: at(2) })).leftAt).toEqual(at(1))
    const back = journal.record(WS, put('a', true, at(3)))
    expect(back.leftAt).toEqual(at(1))
    journal.noteExpressed(WS, [back], { id: 'doc', heads: ['h'] })
    const off = journal.record(WS, put('a', false, { leftAt: at(4) }))
    expect(off.leftAt, 'written since: where it is now').toEqual(at(4))
    journal.markSent(WS, [off], sent())
    expect(journal.record(WS, put('a', true, at(5)))).not.toHaveProperty('leftAt')
  })

  it('a mark for a gesture replaced since touches nothing', () => {
    const journal = new DiagramMemberIntents('t1')
    const old = journal.record(WS, put('a'))
    journal.record(WS, put('a', false))
    journal.noteExpressed(WS, [old], { id: 'doc', heads: ['h'] })
    journal.markSent(WS, [old], sent())
    expect(journal.settle(WS, [old])).toBe(0)
    expect(journal.pending(WS)).toEqual([expect.objectContaining({ present: false })])
    expect(journal.pending(WS)[0]).not.toHaveProperty('expressedIn')
  })

  it('deleting the entity forgets what put it on, and keeps what took it off', () => {
    const journal = new DiagramMemberIntents('t1')
    journal.record(WS, put('a'))
    journal.record(WS, put('b', false))
    expect(journal.forgetPresent(WS, 'objectIds', new Set(['a', 'b']))).toBe(1)
    expect(journal.pending(WS).map((record) => record.id)).toEqual(['b'])
  })

  it('notes the place of what was put on, only when it moved', () => {
    const journal = new DiagramMemberIntents('t1')
    journal.record(WS, put('a'))
    const layout = { position: { x: 1, y: 2 }, size: { width: 3, height: 4 } }
    expect(journal.notePlace(WS, 'D', () => ({ layout }))).toBe(true)
    expect(journal.notePlace(WS, 'D', () => ({ layout: structuredClone(layout) }))).toBe(false)
    expect(journal.pending(WS)[0].layout).toEqual(layout)
  })

  it('released on the confirmation of every carrier, of this version, marked before the round', () => {
    const journal = new DiagramMemberIntents('t1')
    journal.markSent(WS, [journal.record(WS, put('a'))], sent(['h1']))
    const round = journal.sentSequenceNow
    journal.markSent(WS, [journal.record(WS, put('b'))], sent(['h2']))
    expect(journal.sentCarriers(WS, V1)).toEqual([{ documentId: 'doc', heads: ['h2'] }])
    expect(journal.releaseSent(WS, V2, () => true)).toBe(0)
    expect(journal.releaseSent(WS, V1, () => false)).toBe(0)
    expect(journal.releaseSent(WS, V1, () => true, round)).toBe(1)
    expect(stages(journal)).toEqual({ b: 'sent' })
  })

  describe('the default is elsewhere (hold)', () => {
    it('keeps what the old version confirms, marked before or after the hold, for the next one', () => {
      const journal = new DiagramMemberIntents('t1')
      journal.markSent(WS, [journal.record(WS, put('before'))], sent())
      expect(journal.holdReleasesIn(WS, V1)).toBe(1)
      expect(journal.holdReleasesIn(WS, V1)).toBe(0)
      journal.markSent(WS, [journal.record(WS, put('after'))], sent())
      journal.releaseSent(WS, V1, () => true)
      expect(stages(journal)).toEqual({ before: 'held', after: 'held' })
      expect([journal.pendingCount(WS), journal.keptFor(WS, V1)]).toEqual([0, 2])
      expect(journal.requeueSent(WS, V2)).toEqual(['D'])
      expect(journal.pending(WS)).toEqual([expect.objectContaining({ carried: true }), expect.objectContaining({ carried: true })])
    })

    it('back on the version that was held: nothing is kept, nothing is carried', () => {
      const journal = new DiagramMemberIntents('t1')
      journal.markSent(WS, [journal.record(WS, put('held'))], sent())
      journal.holdReleasesIn(WS, V1)
      journal.releaseSent(WS, V1, () => true)
      journal.markSent(WS, [journal.record(WS, put('sent'))], sent())
      journal.forgetHeldIn(WS, V1)
      expect(journal.requeueSent(WS, V1)).toEqual([])
      expect(stages(journal)).toEqual({ sent: 'sent' })
      journal.releaseSent(WS, V1, () => true)
      expect(stages(journal)).toEqual({})
    })
  })

  it('a move carries the unsent and the sent of the version left, once, and drops nothing for being at its base', () => {
    const journal = new DiagramMemberIntents('t1')
    journal.record(WS, put('undone', false))
    journal.record(WS, put('undone', true))
    journal.markSent(WS, [journal.record(WS, put('sent'))], sent())
    journal.record(WS, put('untagged', true, { writtenInWorkspace: undefined }))
    journal.record(WS, put('new', true, { writtenInWorkspace: V2 }))
    journal.requeueSent(WS, V2, V1)
    const carried = () => journal.pending(WS).filter((record) => record.carried).map((record) => record.id).sort()
    expect(carried()).toEqual(['sent', 'undone', 'untagged'])
    const before = journal.serialize(WS)
    expect(journal.requeueSent(WS, V2, V1)).toEqual([])
    expect(journal.serialize(WS)).toEqual(before)
  })

  describe('two tabs', () => {
    const merged = (one: DiagramMemberIntent[], two: DiagramMemberIntent[]) => {
      const journal = new DiagramMemberIntents('t3')
      journal.hydrate(WS, one)
      journal.hydrate(WS, two)
      return journal.serialize(WS)
    }
    const tab = (id: string, present: boolean, at: number) => {
      const journal = new DiagramMemberIntents(id)
      journal.record(WS, put('a', present), at)
      return journal.serialize(WS)
    }

    it.each([[true, false], [false, true]])('the later gesture wins, read in any order (%s then %s)', (first, last) => {
      const [early, late] = [tab('t1', first, 10), tab('t2', last, 20)]
      for (const read of [merged(early, late), merged(late, early)]) {
        expect(read).toEqual([expect.objectContaining({ present: last })])
        expect(read[0]).not.toHaveProperty('contested')
      }
    })

    it('opposite gestures at an unknown order: kept, and marked for confirmation', () => {
      const [on, off] = [tab('t1', true, 10), tab('t2', false, 10)]
      for (const read of [merged(on, off), merged(off, on)]) {
        expect(read).toEqual([expect.objectContaining({ present: true, contested: true })])
      }
    })
  })
})

describe('diagram member journal on the disk', () => {
  const foreign = (owner: string): DiagramMemberIntent[] => {
    const journal = new DiagramMemberIntents(owner)
    journal.record(WS, put('a'))
    return journal.serialize(WS)
  }
  const seed = async (owner: string) => {
    const store = createMemoryKvStore()
    await store.set(DIAGRAM_MEMBER_JOURNAL_LAYOUT.keyOfTab(owner), foreign(owner))
    await store.set(DIAGRAM_MEMBER_JOURNAL_LAYOUT.registryKey, [owner])
    return store
  }
  const read = (store: ReturnType<typeof createMemoryKvStore>, owner: string) =>
    store.get<DiagramMemberIntent[]>(DIAGRAM_MEMBER_JOURNAL_LAYOUT.keyOfTab(owner))

  afterEach(() => {
    diagramMemberIntents.__forgetInMemoryForTest(WS)
    vi.unstubAllGlobals()
  })

  it('adopts what a closed tab left, under this tab’s key', async () => {
    const store = await seed('closed')
    await hydrateDiagramMemberIntents(store, WS)
    expect(diagramMemberIntents.pendingCount(WS)).toBe(1)
    expect(await read(store, 'closed') ?? []).toEqual([])
    const tabs = await store.get<string[]>(DIAGRAM_MEMBER_JOURNAL_LAYOUT.registryKey)
    expect(tabs).toHaveLength(1)
    expect(await read(store, tabs![0])).toHaveLength(1)
  })

  it('leaves to a tab still open what it holds', async () => {
    vi.stubGlobal('navigator', { locks: { query: async () => ({ held: [{ name: `${TAB_ALIVE_LOCK_PREFIX}open` }] }) } })
    const store = await seed('open')
    await hydrateDiagramMemberIntents(store, WS)
    expect(diagramMemberIntents.pendingCount(WS)).toBe(0)
    expect(await read(store, 'open')).toHaveLength(1)
  })

  it('an empty journal leaves neither key nor registry entry', async () => {
    const store = createMemoryKvStore()
    const record = diagramMemberIntents.record(WS, put('a'))
    await persistDiagramMemberIntents(store, WS)
    diagramMemberIntents.settle(WS, [record])
    await persistDiagramMemberIntents(store, WS)
    expect(await store.get(DIAGRAM_MEMBER_JOURNAL_LAYOUT.registryKey)).toEqual([])
  })
})

describe('open tabs, through the last gesture they share', () => {
  const KEY = 'land/current'
  const gesture = (present: boolean) => ({ diagramId: 'd', diagramName: 'D', list: 'objectIds' as const, id: 'x', entityName: 'X', present })
  const told = (record: DiagramMemberIntent) => ({ [memberKey(record)]: { present: record.present, recordedAt: record.recordedAt, by: record.by } })
  const all = () => true

  it('an older opposite gesture gives way, whichever it is', () => {
    for (const present of [true, false]) {
      const [mine, other] = [new DiagramMemberIntents('a'), new DiagramMemberIntents('b')]
      mine.record(KEY, gesture(present), 1_000)
      expect(mine.arbitrate(KEY, told(other.record(KEY, gesture(!present), 1_001)), all)).toHaveLength(1)
      expect(mine.pendingCount(KEY)).toBe(0)
    }
  })

  it('a later gesture, the same one, or the tab’s own changes nothing', () => {
    const [mine, other] = [new DiagramMemberIntents('a'), new DiagramMemberIntents('b')]
    const record = mine.record(KEY, gesture(false), 1_000)
    const later = { recordedAt: 2_000, by: 'b' }
    expect(mine.arbitrate(KEY, told(other.record(KEY, gesture(true), 999)), all)).toEqual([])
    expect(mine.arbitrate(KEY, { [memberKey(record)]: { ...later, present: false } }, all)).toEqual([])
    expect(mine.arbitrate(KEY, { [memberKey(record)]: { ...later, by: 'a', present: true } }, all)).toEqual([])
    expect(mine.arbitrate(KEY, { [memberKey(record)]: { ...later, present: true } }, () => false)).toEqual([])
    expect(mine.pending(KEY)).toEqual([record])
  })

  it('put on again by both: the later one gives the place; taken off by both, mine is remembered', () => {
    const leftAt = { layout: { position: { x: 1, y: 2 }, size: { width: 3, height: 4 } } }
    for (const [present, at, kept] of [[true, 2_000, false], [true, 999, true], [true, 1_000, true], [false, 2_000, true]] as const) {
      const mine = new DiagramMemberIntents('a')
      const record = mine.record(KEY, { ...gesture(present), leftAt }, 1_000)
      expect(mine.arbitrate(KEY, { [memberKey(record)]: { present, recordedAt: at, by: 'b' } }, all)).toEqual([])
      expect(mine.pending(KEY)[0].leftAt, `${present} ${at}`).toEqual(kept ? leftAt : undefined)
    }
  })

  it('no order: the member is kept and its removal offered, once', () => {
    const [mine, other] = [new DiagramMemberIntents('a'), new DiagramMemberIntents('b')]
    mine.record(KEY, gesture(false), 1_000)
    const last = told(other.record(KEY, gesture(true), 1_000))
    expect(mine.arbitrate(KEY, last, all)).toHaveLength(1)
    expect(mine.pending(KEY)).toMatchObject([{ present: true, contested: true }])
    expect(mine.arbitrate(KEY, last, all)).toEqual([])
  })
})

describe('the last gestures, on the disk the tabs share', () => {
  const KEY = 'land/current'
  const by = (tab: string, present: boolean, at: number) => new DiagramMemberIntents(tab)
    .record(KEY, { diagramId: 'd', diagramName: 'D', list: 'objectIds', id: 'x', entityName: 'X', present }, at)
  const last = async () => Object.values(await lastGestures(KEY)).map(({ present, by }) => [present, by])
  const now = Date.now()
  beforeEach(() => { __setWorkspaceKvBaseForTest(createMemoryKvStore()) })
  afterEach(() => { __setWorkspaceKvBaseForTest(null) })

  it('keeps the later one, whichever is told last', async () => {
    await noteLastGestures(KEY, [by('b', true, now - 1)])
    await noteLastGestures(KEY, [by('a', false, now - 2)])
    expect(await last()).toEqual([[true, 'b']])
    await noteLastGestures(KEY, [by('a', false, now)])
    expect(await last()).toEqual([[false, 'a']])
  })

  it('at the same instant keeps the one that keeps the member, whichever is told last', async () => {
    for (const order of [[true, false], [false, true]]) {
      __setWorkspaceKvBaseForTest(createMemoryKvStore())
      for (const present of order) await noteLastGestures(KEY, [by(present ? 'b' : 'a', present, now)])
      expect(await last()).toEqual([[true, 'b']])
    }
  })

  it('a date from before the clock was set back orders nothing', async () => {
    const mine = new DiagramMemberIntents('a')
    mine.record(KEY, { diagramId: 'd', diagramName: 'D', list: 'objectIds', id: 'x', entityName: 'X', present: false }, now)
    await noteLastGestures(KEY, [by('b', true, now + 3_600_000)])
    expect(mine.arbitrate(KEY, await lastGestures(KEY), () => true)).toEqual([])
    await noteLastGestures(KEY, [by('a', false, now)])
    expect(await last()).toEqual([[false, 'a']])
  })

  it('forgets a gesture older than a month', async () => {
    await noteLastGestures(KEY, [by('a', false, now - 31 * 24 * 3_600_000)])
    expect(await last()).toEqual([])
  })
})

describe('further cases', () => {
  it('a record marked sent still names the version it was written in', () => {
    const j = new DiagramMemberIntents('t')
    const r = j.record('ws', put('a', true, { writtenInWorkspace: undefined }))
    j.markSent('ws', [r], sent() as never)
    expect(j.serialize('ws')).toMatchObject([{ writtenInWorkspace: V1 }])
  })

  it('one of two carriers confirmed: kept', () => {
    const j = new DiagramMemberIntents('t')
    const r = j.record('ws', { diagramId: 'D', diagramName: '', list: 'objectIds', id: 'a', entityName: '', present: true })
    j.markSent('ws', [r], { workspace: 'l/v1', carriers: [{ documentId: 'doc', heads: ['h'] }, { documentId: 'registry', heads: ['g'] }] } as never)
    expect(j.releaseSent('ws', 'l/v1', (c) => c.documentId === 'doc')).toBe(0)
    expect(j.sentCount('ws')).toBe(1)
  })
  it('marked under the hold, the page reloads, V1 confirms: still owed to V2', () => {
    const a = new DiagramMemberIntents('t')
    a.holdReleasesIn('ws', 'l/v1')
    const r = a.record('ws', { diagramId: 'D', diagramName: '', list: 'objectIds', id: 'a', entityName: '', present: true })
    a.markSent('ws', [r], { workspace: 'l/v1', carriers: [{ documentId: 'doc', heads: ['h'] }] } as never)
    const b = new DiagramMemberIntents('t')
    b.hydrate('ws', a.serialize('ws'))
    b.releaseSent('ws', 'l/v1', () => true)
    expect(b.requeueSent('ws', 'l/v2')).toEqual(['D'])
  })
})
