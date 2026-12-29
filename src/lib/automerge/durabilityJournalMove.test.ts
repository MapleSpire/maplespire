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
 * moving the durability journals from one namespace to the
 * concrete one a session resolved to. Real namespaced stores over one
 * in-memory base — the shape IndexedDB has in production.
 */

import { generateAutomergeUrl } from '@automerge/automerge-repo'
import { beforeEach, describe, expect, it } from 'vitest'
import { createMemoryKvStore, namespacedKvStore, type KvStore } from '../modelQuery/kvStore'
import {
  DURABLE_HEAD_LEDGER_KEY,
  FENCED_REGISTRY_DECISIONS_KEY,
  OVERLAY_RESCUES_KEY,
  OWED_DIAGRAM_DOC_EDITS_KEY,
  moveDurabilityJournals,
} from './durabilityJournalMove'
import {
  ENTITY_INTENT_JOURNAL_LAYOUTS,
  entityIntentTabId,
  hydrateEntityIntents,
  pendingEntityIntents,
  persistEntityIntents,
  type SerializedEntityIntent,
} from './entityIntents'
import { __resetDurabilityNamespacesForTest, bindAliasDurabilityNamespace } from './durabilityNamespace'
import { OVERLAY_BATCH_JOURNAL_KEY, persistOverlayBatchJournal } from './overlayBatchJournal'
import { PLACEMENT_INTENT_JOURNAL_LAYOUT, PLACEMENT_INTENT_LEGACY_KEY, persistPlacementIntents } from './placementIntents'
import { currentWorkspaceRef, setActiveWorkspaceRef } from './workspace'

const HEAD = 'a'.repeat(64)
const HEAD2 = 'b'.repeat(64)
const docId = () => generateAutomergeUrl().slice('automerge:'.length)

let base: KvStore
const stores = new Map<string, KvStore>()
const storeFor = (namespace: string): KvStore => {
  let store = stores.get(namespace)
  if (!store) {
    store = namespacedKvStore(base, namespace)
    stores.set(namespace, store)
  }
  return store
}

const ENTITY = ENTITY_INTENT_JOURNAL_LAYOUTS[0]!

beforeEach(() => {
  base = createMemoryKvStore()
  stores.clear()
})

function move(fromNamespace: string, toNamespace: string) {
  return moveDurabilityJournals({
    from: storeFor(fromNamespace), to: storeFor(toNamespace), fromNamespace, toNamespace, storeFor,
  })
}

const ids = (value: unknown) => (Array.isArray(value) ? value.map((entry) => (entry as { documentId: string }).documentId).sort() : value)

describe('moveDurabilityJournals', () => {
  it('out of the legacy L/current namespace: own and untagged entries to the target, another version\'s to ITS namespace', async () => {
    const [own, untagged, other] = [docId(), docId(), docId()]
    await storeFor('L/current').set(DURABLE_HEAD_LEDGER_KEY, [
      { documentId: own, heads: [HEAD], workspace: 'L/V2' },
      { documentId: untagged, heads: [HEAD] },
      { documentId: other, heads: [HEAD], workspace: 'L/V1' },
    ])
    const report = await move('L/current', 'L/V2')
    expect(report).toMatchObject({ ledgerMoved: 2, ledgerDistributed: 1, ledgerLeft: 0, distributedTo: ['L/V1'] })
    expect(ids(await storeFor('L/V2').get(DURABLE_HEAD_LEDGER_KEY))).toEqual([own, untagged].sort())
    expect(ids(await storeFor('L/V1').get(DURABLE_HEAD_LEDGER_KEY))).toEqual([other])
    expect(await storeFor('L/current').get(DURABLE_HEAD_LEDGER_KEY)).toBeUndefined()
  })

  it('empties the ledger inside its conditional update, never by a later del a tab\'s mark would lose (F4)', async () => {
    const id = docId()
    const from = storeFor('L/current')
    await from.set(DURABLE_HEAD_LEDGER_KEY, [{ documentId: id, heads: [HEAD] }])
    const noDel: KvStore = { ...from, del: async () => { throw new Error('an unconditional del of the ledger') } }
    await moveDurabilityJournals({ from: noDel, to: storeFor('L/V2'), fromNamespace: 'L/current', toNamespace: 'L/V2', storeFor })
    expect(await from.get(DURABLE_HEAD_LEDGER_KEY)).toBeUndefined()
    expect(ids(await storeFor('L/V2').get(DURABLE_HEAD_LEDGER_KEY))).toEqual([id])
  })

  it('out of a concrete namespace: that version\'s entries STAY — tagged or not (F3) — only the target\'s move', async () => {
    const [untagged, theirs, mine] = [docId(), docId(), docId()]
    await storeFor('L/V1').set(DURABLE_HEAD_LEDGER_KEY, [
      { documentId: untagged, heads: [HEAD] },
      { documentId: theirs, heads: [HEAD], workspace: 'L/V1' },
      { documentId: mine, heads: [HEAD], workspace: 'L/V2' },
    ])
    const report = await move('L/V1', 'L/V2')
    expect(report).toMatchObject({ ledgerMoved: 1, ledgerDistributed: 0, ledgerLeft: 2, distributedTo: [] })
    expect(ids(await storeFor('L/V2').get(DURABLE_HEAD_LEDGER_KEY))).toEqual([mine])
    expect(ids(await storeFor('L/V1').get(DURABLE_HEAD_LEDGER_KEY))).toEqual([untagged, theirs].sort())
  })

  it('with aliasKey: only the current sessions\' records follow; a deep link\'s, and owed edits and rescues, stay', async () => {
    const from = storeFor('L/V1')
    const alias = { id: 'a', workspaceKey: 'L/current' }
    const deep = { id: 'd', workspaceKey: 'L/V1' }
    await from.set(ENTITY.registryKey, ['tab-alias', 'tab-deep', 'tab-mixed'])
    await from.set(ENTITY.keyOfTab('tab-alias'), [alias])
    await from.set(ENTITY.keyOfTab('tab-deep'), [deep])
    await from.set(ENTITY.keyOfTab('tab-mixed'), [alias, deep])
    await from.set(OVERLAY_BATCH_JOURNAL_KEY, [{ batchId: 'b-alias', workspaceKey: 'L/current' }, { batchId: 'b-deep', workspaceKey: 'L/V1' }])
    await from.set(OVERLAY_RESCUES_KEY, [{ collection: 'object', id: 'o1', since: 1 }])
    await moveDurabilityJournals({ from, to: storeFor('L/V2'), fromNamespace: 'L/V1', toNamespace: 'L/V2', storeFor, aliasKey: 'L/current' })
    const to = storeFor('L/V2')
    expect(await to.get(ENTITY.keyOfTab('tab-alias'))).toEqual([alias])
    expect(await to.get(ENTITY.keyOfTab('tab-mixed'))).toEqual([alias])
    expect(await to.get(ENTITY.keyOfTab('tab-deep'))).toBeUndefined()
    expect([...(await to.get<string[]>(ENTITY.registryKey))!].sort()).toEqual(['tab-alias', 'tab-mixed'])
    // The deep link's records stay, its tabs still registered.
    expect(await from.get(ENTITY.keyOfTab('tab-deep'))).toEqual([deep])
    expect(await from.get(ENTITY.keyOfTab('tab-mixed'))).toEqual([deep])
    expect(await from.get(ENTITY.keyOfTab('tab-alias'))).toEqual([])
    expect([...(await from.get<string[]>(ENTITY.registryKey))!].sort()).toEqual(['tab-deep', 'tab-mixed'])
    expect(await to.get(OVERLAY_BATCH_JOURNAL_KEY)).toEqual([{ batchId: 'b-alias', workspaceKey: 'L/current' }])
    expect(await from.get(OVERLAY_BATCH_JOURNAL_KEY)).toEqual([{ batchId: 'b-deep', workspaceKey: 'L/V1' }])
    expect(await to.get(OVERLAY_RESCUES_KEY)).toBeUndefined()
    expect(await from.get(OVERLAY_RESCUES_KEY)).toEqual([{ collection: 'object', id: 'o1', since: 1 }])
  })

  it('with aliasKey: a deep link\'s record a current session adopted (pinned) stays in its version (architect R2-1)', async () => {
    const from = storeFor('L/V2')
    // What a `current` session bound to V2 re-persists after adopting a dead
    // deep-link V2 tab's record: its own key, pinned to V2.
    const adopted = { id: 'p', workspaceKey: 'L/current', pinnedWorkspaceKey: 'L/V2' }
    const own = { id: 'o', workspaceKey: 'L/current' }
    await from.set(ENTITY.registryKey, ['tab-menu'])
    await from.set(ENTITY.keyOfTab('tab-menu'), [adopted, own])
    await from.set(PLACEMENT_INTENT_JOURNAL_LAYOUT.registryKey, ['tab-menu'])
    await from.set(PLACEMENT_INTENT_JOURNAL_LAYOUT.keyOfTab('tab-menu'), [adopted])
    await from.set(OVERLAY_BATCH_JOURNAL_KEY, [{ batchId: 'b-pin', workspaceKey: 'L/current', pinnedWorkspaceKey: 'L/V2' }])
    await moveDurabilityJournals({ from, to: storeFor('L/V3'), fromNamespace: 'L/V2', toNamespace: 'L/V3', storeFor, aliasKey: 'L/current' })
    const to = storeFor('L/V3')
    expect(await to.get(ENTITY.keyOfTab('tab-menu'))).toEqual([own])
    expect(await from.get(ENTITY.keyOfTab('tab-menu'))).toEqual([adopted])
    expect(await from.get<string[]>(ENTITY.registryKey)).toEqual(['tab-menu'])
    expect(await to.get(PLACEMENT_INTENT_JOURNAL_LAYOUT.keyOfTab('tab-menu'))).toBeUndefined()
    expect(await from.get(PLACEMENT_INTENT_JOURNAL_LAYOUT.keyOfTab('tab-menu'))).toEqual([adopted])
    expect(await to.get(OVERLAY_BATCH_JOURNAL_KEY)).toBeUndefined()
    expect(await from.get(OVERLAY_BATCH_JOURNAL_KEY)).toEqual([{ batchId: 'b-pin', workspaceKey: 'L/current', pinnedWorkspaceKey: 'L/V2' }])
  })

  it('end to end: a dead deep-link tab\'s intent adopted by a current session in V2 is not carried to V3', async () => {
    const v2 = storeFor('L/V2')
    const deep: SerializedEntityIntent = {
      workspaceKey: 'L/V2', revision: 7, recordedAt: Date.now(), kind: 'object', op: 'delete', id: 'pinned-o',
    } as SerializedEntityIntent
    await v2.set(ENTITY.keyOfTab('dead-deep-tab'), [deep])
    await v2.set(ENTITY.registryKey, ['dead-deep-tab'])
    // The `current` session bound to V2 adopts it: counted and replayable as its own…
    await hydrateEntityIntents(v2, 'L/current')
    try {
      expect(pendingEntityIntents.pending('L/current').map((intent) => intent.id)).toEqual(['pinned-o'])
      const rehomed = await v2.get<Array<Record<string, unknown>>>(ENTITY.keyOfTab(entityIntentTabId))
      expect(rehomed).toEqual([expect.objectContaining({ id: 'pinned-o', workspaceKey: 'L/current', pinnedWorkspaceKey: 'L/V2' })])
      // …then the default moves on, and the next session moves the pointer namespace.
      await moveDurabilityJournals({ from: v2, to: storeFor('L/V3'), fromNamespace: 'L/V2', toNamespace: 'L/V3', storeFor, aliasKey: 'L/current' })
      expect(await storeFor('L/V3').get(ENTITY.keyOfTab(entityIntentTabId))).toBeUndefined()
      expect(await v2.get(ENTITY.keyOfTab(entityIntentTabId))).toEqual(rehomed)
    } finally {
      pendingEntityIntents.acknowledge('L/current', 'object', ['pinned-o'], pendingEntityIntents.revisionNow)
    }
  })

  it('a persist armed with the old version\'s store after a same-page repoint writes nothing there (architect R3-1)', async () => {
    const before = currentWorkspaceRef()
    const MENU = { landscapeId: 'L', versionId: 'current' }
    setActiveWorkspaceRef(MENU)
    const v2 = storeFor('L/V2')
    const pinned = { id: 'p', workspaceKey: 'L/current', pinnedWorkspaceKey: 'L/V2' }
    const batch = { batchId: 'b', workspaceKey: 'L/current', pinnedWorkspaceKey: 'L/V2' }
    try {
      await v2.set(ENTITY.keyOfTab(entityIntentTabId), [pinned])
      await v2.set(OVERLAY_BATCH_JOURNAL_KEY, [batch])
      // The new session bound the ref to V3 and forgot the pinned records;
      // the old session's timer fires with V2's store and an empty memory.
      bindAliasDurabilityNamespace(MENU, 'L/V3')
      await persistEntityIntents(v2, 'L/current')
      await persistPlacementIntents(v2, 'L/current')
      await persistOverlayBatchJournal(v2, 'L/current')
      expect(await v2.get(ENTITY.keyOfTab(entityIntentTabId))).toEqual([pinned])
      expect(await v2.get(OVERLAY_BATCH_JOURNAL_KEY)).toEqual([batch])
      // Control: bound to V2, the same write is the session's own and lands.
      bindAliasDurabilityNamespace(MENU, 'L/V2')
      await persistEntityIntents(v2, 'L/current')
      expect(await v2.get(ENTITY.keyOfTab(entityIntentTabId)), 'the control wrote nothing: VOID').toBeUndefined()
    } finally {
      __resetDurabilityNamespacesForTest()
      setActiveWorkspaceRef(before)
    }
  })

  it('merges into what the target holds, the source frontier winning per document', async () => {
    const [shared, onlyTarget] = [docId(), docId()]
    await storeFor('L/V2').set(DURABLE_HEAD_LEDGER_KEY, [
      { documentId: shared, heads: [HEAD] },
      { documentId: onlyTarget, heads: [HEAD] },
    ])
    await storeFor('L/current').set(DURABLE_HEAD_LEDGER_KEY, [{ documentId: shared, heads: [HEAD2] }])
    await move('L/current', 'L/V2')
    const target = await storeFor('L/V2').get<Array<{ documentId: string; heads: string[] }>>(DURABLE_HEAD_LEDGER_KEY)
    expect(ids(target)).toEqual([shared, onlyTarget].sort())
    expect(target!.find((entry) => entry.documentId === shared)!.heads).toEqual([HEAD2])
  })

  it('carries every journal, and a second run changes nothing', async () => {
    const from = storeFor('L/current')
    const entityRecord = { id: 'o1', workspaceKey: 'L/current', kind: 'object' }
    const placementRecord = { id: 'p1', workspaceKey: 'L/current' }
    await from.set(ENTITY.registryKey, ['tab-a'])
    await from.set(ENTITY.keyOfTab('tab-a'), [entityRecord])
    await from.set(PLACEMENT_INTENT_JOURNAL_LAYOUT.registryKey, ['tab-a'])
    await from.set(PLACEMENT_INTENT_JOURNAL_LAYOUT.keyOfTab('tab-a'), [placementRecord])
    await from.set(PLACEMENT_INTENT_LEGACY_KEY, [{ id: 'legacy' }])
    await from.set(OVERLAY_BATCH_JOURNAL_KEY, [{ batchId: 'b1' }])
    const report = await move('L/current', 'L/V2')
    const to = storeFor('L/V2')
    expect(await to.get(ENTITY.keyOfTab('tab-a'))).toEqual([entityRecord])
    expect(await to.get(ENTITY.registryKey)).toEqual(['tab-a'])
    expect(await to.get(PLACEMENT_INTENT_JOURNAL_LAYOUT.keyOfTab('tab-a'))).toEqual([placementRecord])
    expect(await to.get(PLACEMENT_INTENT_LEGACY_KEY)).toEqual([{ id: 'legacy' }])
    expect(await to.get(OVERLAY_BATCH_JOURNAL_KEY)).toEqual([{ batchId: 'b1' }])
    expect(report.journalKeysMoved).toEqual(expect.arrayContaining([
      ENTITY.keyOfTab('tab-a'), PLACEMENT_INTENT_JOURNAL_LAYOUT.keyOfTab('tab-a'),
      PLACEMENT_INTENT_LEGACY_KEY, OVERLAY_BATCH_JOURNAL_KEY,
    ]))
    // The source emptied of what was carried, its registry with it.
    expect(await from.get(ENTITY.keyOfTab('tab-a'))).toEqual([])
    expect(await from.get(ENTITY.registryKey)).toEqual([])
    expect(await from.get(OVERLAY_BATCH_JOURNAL_KEY)).toEqual([])

    const snapshot = JSON.stringify(await base.scanPrefix(''))
    const again = await move('L/current', 'L/V2')
    expect(again).toMatchObject({ ledgerMoved: 0, ledgerDistributed: 0, journalKeysMoved: [] })
    expect(JSON.stringify(await base.scanPrefix(''))).toBe(snapshot)
  })

  it('an interrupted move (target written, source not released) reruns without duplicates', async () => {
    const from = storeFor('L/current')
    const record = { id: 'o1', workspaceKey: 'L/current' }
    await from.set(ENTITY.registryKey, ['tab-a'])
    await from.set(ENTITY.keyOfTab('tab-a'), [record])
    // What the first run had written before it stopped.
    await storeFor('L/V2').set(ENTITY.keyOfTab('tab-a'), [record])
    await move('L/current', 'L/V2')
    expect(await storeFor('L/V2').get(ENTITY.keyOfTab('tab-a'))).toEqual([record])
    expect(await from.get(ENTITY.keyOfTab('tab-a'))).toEqual([])
  })

  it('a source a live tab rewrote during the move keeps its newer content', async () => {
    const from = storeFor('L/current')
    await from.set(OVERLAY_BATCH_JOURNAL_KEY, [{ batchId: 'b1' }])
    const racing: KvStore = {
      ...from,
      update: async (key, updater) => {
        // The tab writes between the copy and the release.
        if (key === OVERLAY_BATCH_JOURNAL_KEY) await from.set(key, [{ batchId: 'b1' }, { batchId: 'b2' }])
        return from.update(key, updater)
      },
    }
    await moveDurabilityJournals({ from: racing, to: storeFor('L/V2'), fromNamespace: 'L/current', toNamespace: 'L/V2', storeFor })
    expect(await from.get(OVERLAY_BATCH_JOURNAL_KEY)).toEqual([{ batchId: 'b1' }, { batchId: 'b2' }])
    expect(await storeFor('L/V2').get(OVERLAY_BATCH_JOURNAL_KEY)).toEqual([{ batchId: 'b1' }])
  })

  it('a ledger a tab marked during the move is not shrunk', async () => {
    const [a, b] = [docId(), docId()]
    const from = storeFor('L/current')
    await from.set(DURABLE_HEAD_LEDGER_KEY, [{ documentId: a, heads: [HEAD] }])
    const racing: KvStore = {
      ...from,
      update: async (key, updater) => {
        if (key === DURABLE_HEAD_LEDGER_KEY) {
          await from.set(key, [{ documentId: a, heads: [HEAD] }, { documentId: b, heads: [HEAD] }])
        }
        return from.update(key, updater)
      },
    }
    const report = await moveDurabilityJournals({ from: racing, to: storeFor('L/V2'), fromNamespace: 'L/current', toNamespace: 'L/V2', storeFor })
    expect(report.ledgerMoved).toBe(0)
    expect(ids(await from.get(DURABLE_HEAD_LEDGER_KEY))).toEqual([a, b].sort())
    expect(ids(await storeFor('L/V2').get(DURABLE_HEAD_LEDGER_KEY))).toEqual([a])
  })

  it('moves owed edits and rescues by merge', async () => {
    const from = storeFor('L/current')
    await from.set(OWED_DIAGRAM_DOC_EDITS_KEY, {})
    await from.set(OVERLAY_RESCUES_KEY, [])
    const report = await move('L/current', 'L/V2')
    // Empty journals are not carried.
    expect(report.journalKeysMoved).toEqual([])
    expect(await storeFor('L/V2').get(OWED_DIAGRAM_DOC_EDITS_KEY)).toBeUndefined()
  })

  it('carries non-empty owed edits and rescues out of the legacy namespace, merged with the target\'s', async () => {
    const from = storeFor('L/current')
    const to = storeFor('L/V2')
    await from.set(OWED_DIAGRAM_DOC_EDITS_KEY, { 'diagram-a': { name: { value: 'renamed offline', at: 5 } } })
    await to.set(OWED_DIAGRAM_DOC_EDITS_KEY, { 'diagram-b': { name: { value: 'deep link', at: 3 } } })
    await from.set(OVERLAY_RESCUES_KEY, [{ collection: 'objects', id: 'o1', since: 1 }])
    const report = await move('L/current', 'L/V2')
    expect(report.journalKeysMoved).toEqual(expect.arrayContaining([OWED_DIAGRAM_DOC_EDITS_KEY, OVERLAY_RESCUES_KEY]))
    expect(await to.get(OWED_DIAGRAM_DOC_EDITS_KEY)).toEqual({
      'diagram-a': { name: expect.objectContaining({ value: 'renamed offline', at: 5 }) },
      'diagram-b': { name: expect.objectContaining({ value: 'deep link', at: 3 }) },
    })
    expect(await to.get(OVERLAY_RESCUES_KEY)).toEqual([expect.objectContaining({ collection: 'objects', id: 'o1' })])
    const owedLeft = await from.get(OWED_DIAGRAM_DOC_EDITS_KEY)
    expect(owedLeft === undefined || Object.keys(owedLeft as object).length === 0, 'the source still owes what it handed over').toBe(true)
  })

  it('carries when a name was last given, the later time winning', async () => {
    const [from, to] = [storeFor('L/current'), storeFor('L/V2')]
    await from.set(FENCED_REGISTRY_DECISIONS_KEY, { a: { name: 5, notes: 9 }, b: { name: 1 } })
    await to.set(FENCED_REGISTRY_DECISIONS_KEY, { a: { name: 7 } })
    await move('L/current', 'L/V2')
    expect(await to.get(FENCED_REGISTRY_DECISIONS_KEY)).toEqual({ a: { name: 7, notes: 9 }, b: { name: 1 } })
  })

  it('refuses a move into itself, into the same namespace, or into a non-concrete one', async () => {
    const id = docId()
    await storeFor('L/current').set(DURABLE_HEAD_LEDGER_KEY, [{ documentId: id, heads: [HEAD] }])
    const same = storeFor('L/current')
    expect(await moveDurabilityJournals({ from: same, to: same, fromNamespace: 'L/current', toNamespace: 'L/V2', storeFor }))
      .toMatchObject({ ledgerMoved: 0 })
    expect(await move('L/V2', 'L/V2')).toMatchObject({ ledgerMoved: 0 })
    expect(await move('L/V2', 'L/current')).toMatchObject({ ledgerMoved: 0 })
    expect(ids(await storeFor('L/current').get(DURABLE_HEAD_LEDGER_KEY))).toEqual([id])
  })
})
