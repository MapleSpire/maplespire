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
 * The app's journal and replay as a path of the simulator
 * (`entityIntentsProperties.testkit.ts`). Test code only.
 */

import type { C4Object } from '../../types'
import { PendingEntityIntents, type SerializedEntityIntent } from './entityIntents'
import { planLedgerReplay } from './entityLedgerReplay'
import type { Output } from './entityIntentRecords'
import { docHolds, FIELDS, KEY, otherOf, valueOf, workspaceOfVersion, type Doc, type Path, type Tab, type Value } from './entityIntentsProperties.testkit'

const holdsIn = (doc: Doc) => (out: Output): boolean => out.carriers.length > 0 && out.carriers.every(docHolds(doc))
const isLedgerEntry = (entry: SerializedEntityIntent) => entry.kind === 'object' || entry.kind === 'connection'

/** `noteOverlayWritten` and `noteLivesWritten`, `ledgerHoldsNow`: what the
 * bridge tells the journal and what it reads of its own documents. */
const heldNow = (doc: Doc) => (out: Output): boolean => (out.batch !== undefined && doc.batches.has(out.batch)) || holdsIn(doc)(out)

/** What the document still holds under a delete. Kinder than the app: there
 * (`undoView`) it is read only where a colleague wrote the whole entity again
 * since. */
const underOf = (doc: Doc) => valueOf({ ...doc, life: { ...doc.life, alive: true } })

/** The app's boot-from-server path: the REAL journal and the REAL replay
 * (`planLedgerReplay`), told what `bridge.ts` tells them. */
export function serverPath(make: (tabId: string) => PendingEntityIntents = (tabId) => new PendingEntityIntents(tabId)): Path {
  const show = (tab: Tab) => tab.journal.showing(KEY, workspaceOfVersion(tab.version))
  return {
    name: 'the app, boot-from-server',
    journal: make,
    ownersWork: isLedgerEntry,
    booted: (_world, tab) => show(tab),
    // `detectEdits`
    edited: (_world, tab, after, before) => {
      if (!tab.edit) tab.cycleBase = before
      tab.edit = after
      tab.journal.recordTyped(KEY, 'object', 'z', after, before, tab.rendered ?? tab.lastWritten, tab.knownServer)
    },
    // `captureExplicitDeletes`
    deleted: (_world, tab, before) => {
      tab.tombstone = true
      tab.unTomb = false
      tab.edit = tab.cycleBase = tab.lastWritten = undefined
      tab.journal.recordDelete(KEY, 'object', 'z', { seen: before })
    },
    undone: (_world, tab, value) => {
      tab.tombstone = false
      tab.unTomb = true
      tab.lastWritten = tab.cycleBase = undefined
      tab.edit = tab.shown = tab.journal.recordUndo(KEY, 'object', 'z', { ...value }, { current: undefined, under: underOf(tab.doc), holds: heldNow(tab.doc), upToDate: false }) as Value
    },
    written: (world, tab, _revision, batch) => {
      const set = tab.journal.ledgers(KEY)
      const ledger = set.ledger('object', 'z')
      const view = { current: valueOf(tab.doc), holds: heldNow(tab.doc), upToDate: false }
      const at = { carriers: world.carriers(tab, 'objects') }
      if (world.wrote.includes('y')) set.ledger('object', 'y')?.written({ ...view, current: otherOf(tab.doc) }, { ...at, batch }, new Set(tab.doc.other.op === world.seq ? ['name'] : []), 'texts')
      const wrote = new Set(FIELDS.filter((field) => tab.doc.cells[field].op === world.seq))
      if (world.wrote.includes('z')) ledger?.written(view, { ...at, batch }, wrote, 'texts')
      ledger?.written(view, { carriers: tab.doc.life.alive ? world.carriers(tab) : world.carriers(tab, 'meta') }, new Set(), 'life')
      return true
    },
    // `releaseConfirmedSentIntents`
    proving: (_world, tab) => {
      for (const ledger of tab.journal.ledgers(KEY).all()) ledger.absent = !tab.doc.life.alive && tab.doc.life.op > 0
    },
    // `maybeReplayEntityIntents`
    replay: (world, tab) => {
      const set = tab.journal.ledgers(KEY)
      if (set.all().every((ledger) => ledger.empty)) return
      set.setOthers([...world.journals].flatMap(([owner, entries]) => (owner === tab.tabId ? [] : entries)))
      world.saveDocs(tab)
      const { online } = world
      const overlay = valueOf(tab.doc)
      const remote = world.servers[tab.version]
      const server = online ? valueOf(remote) : undefined
      const tombstoned = !tab.doc.life.alive && tab.doc.life.op > 0
      const carriers = world.carriers(tab)
      const known = tombstoned ? undefined : overlay ?? server
      const plan = planLedgerReplay({
        set,
        carriers: () => carriers,
        live: new Set(world.tabs.flatMap((other) => (other ? [other.tabId] : []))),
        documents: (ledger) => {
          if (ledger.id === 'y') {
            const [document, projected] = [otherOf(tab.doc), online ? otherOf(remote) : undefined]
            ledger.absent = false
            return {
              current: projected ? ledger.newest(document, projected) : document, upToDate: online, holds: heldNow(tab.doc), tombstoned: false, absenceProved: false,
              ...(online ? { serverHolds: (out: Output) => out.batch !== undefined && remote.batches.has(out.batch) } : {}),
              ...(tab.otherEdit ? { edit: tab.otherEdit, editBase: tab.otherBase } : {}),
              deleting: false, puttingBack: false,
            }
          }
          const current = tombstoned ? undefined : overlay && server ? ledger.newest(overlay, server) : overlay ?? server
          ledger.absent = tombstoned || (online && !server && !overlay)
          return {
            ...(tombstoned ? { under: underOf(tab.doc) } : {}),
            current, upToDate: online, holds: heldNow(tab.doc), tombstoned, absenceProved: ledger.absent,
            ...(online ? { serverHolds: (out: Output) => out.batch !== undefined && remote.batches.has(out.batch) } : {}),
            ...(tab.edit ? { edit: tab.edit, editBase: tab.cycleBase } : {}),
            deleting: tab.tombstone, puttingBack: tab.unTomb || (current === undefined && tab.edit !== undefined),
          }
        },
        deletes: {
          currentObjects: new Map(known ? [['z', known as unknown as C4Object]] : []), currentConnections: new Map(),
          objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
          deletedObjectIds: new Set(tombstoned ? ['z'] : []), deletedConnectionIds: new Set(),
          inFlightObjectIds: new Set(tab.edit ? ['z'] : []), witnessesReliable: online,
          incidentConnections: new Map(online ? [['z', new Map()]] : []), seenConnections: new Map(),
        },
      })
      world.record(tab, plan.overridden)
      const through = tab.journal.revisionNow
      for (const { ledger, decision } of plan.decisions) {
        ledger.commit(decision)
        set.markSent('object', ledger.id, through, { workspace: workspaceOfVersion(tab.version), carriers }, false, heldNow(tab.doc))
      }
      if (plan.deleteObjectIds.length > 0) {
        tab.tombstone = true
        tab.unTomb = false
        tab.shown = undefined
      }
      for (const { id, value, base, overEdit } of plan.writes) {
        if (id === 'y') {
          tab.otherEdit = tab.otherShown = value as Value
          if (!overEdit) tab.otherBase = base as Value | undefined
          continue
        }
        if (!base && !overEdit) { tab.tombstone = false; tab.unTomb = true }
        tab.edit = tab.shown = value as Value
        if (!overEdit) tab.cycleBase = base as Value | undefined
      }
    },
  }
}
