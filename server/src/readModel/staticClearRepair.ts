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

import { getHeads } from '@automerge/automerge'
import type { Doc, Heads } from '@automerge/automerge'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'
import { foldValueInPlace } from './compaction.js'
import {
  OVERLAY_REMATERIALIZE_MESSAGE, clearedEntryEditsYielding, declinedOverrideWrites, overlayClearScanStore,
  declineVerdict, rematerializedEntity, usersOfActors, writersToResolve,
  type ClearScanSave, type ClearedEntryEdit, type DeclinedWrite,
} from './overlayClearRematerialize.js'

/**
 * the static-plane ageing work, exit (2) — the clear-scan rule and the dismissal rule on the STATIC plane, for a workspace
 * PROMOTED from the ordinary plane (correctness lens B1, reproduced by
 * `promotedClearRematerialize.integration.test.ts`).
 *
 * Before the promotion, the ordinary compaction may have CLEARED an overlay
 * entry (`compaction.ts`, `maplespire:overlay-compaction-clear`). An edit made
 * offline inside that entry and received later is a write inside a deleted
 * map: no document view shows it. On the ordinary plane its pass repairs it
 * (`rematerializeClearedEdits`, from the segment's row in
 * `read_model_overlay_clear_scans`). Once the workspace is static that pass
 * steps aside (`workspaceCompaction.ts`, `summary_workspace`), and the static
 * plane forwards the retired head with `forwardRetiredHead`, whose `A.diff`
 * plan has no patch for such a write: the plan is empty and `forwarded_heads`
 * advances past it. Measured: the edit was never served, in both variants
 * (it arrives after the promotion; the ordinary pass had seen it and held it
 * under its grace when the promotion happened).
 *
 * This is the same repair, run by the static projector on a retired ordinary
 * head that carries a scan row — the rows the ordinary pass left — right
 * after its forward:
 *
 *  - Read: the head's changes since its row (`clearedEntryEditsYielding`, the
 *    ordinary scan, unchanged); an edit whose changes are all `done` is not
 *    looked at again.
 *  - a head with NO row is not scanned. Its starting point was never
 *    recorded, so only what the ordinary pass already promised to repair is
 *    repaired; the static plane never clears, so it owes no new first sighting.
 *  - a write she declined (an override row `dismissed`, at that path
 *    with that value) is never written back; a row still `pending` holds the
 *    whole edit and keeps the head's row where it is (`done` excepted).
 *  - Never resurrect: a tombstoned id, or one nothing serves, is left alone.
 *  - Owed fields only (`rematerializedEntity`): where her value differs from
 *    what the clear saw AND what is served still holds what the clear saw — a
 *    later write (hers, a colleague's) wins. What is served is the static
 *    write head's copy when it holds the entity, else `servedValue`.
 *  - Written into the static WRITE HEAD, the whole entity (what a browser's
 *    edit writes), change message `maplespire:overlay-clear-rematerialize`,
 *    with no await between the ownership check and the change; flushed; only
 *    THEN is the row moved (`saveScan`, which the caller fences).
 *
 * No grace period: the ordinary pass waits a day so that her browser's own
 * rescue goes first; this pass runs when the static plane SEES the head (at
 * the attach the promotion enrols it for, and at every late write), and has
 * no later tick to come back on. Writing at once is argued, NOT measured:
 * by the field rule a rescue that lands first leaves nothing owed, and one
 * that lands after writes her same value. It does not cover a NEWER offline
 * write of the same field arriving concurrently with this write-back — the
 * loss the ordinary grace was measured against (pass 9). The window is
 * smaller here (the write-back runs when her change arrives, not a day
 * later) but not zero; recorded in an internal measurement record (correctness lens
 * N3).
 */

export interface StaticClearRepairTarget {
  documentId: string
  doc: () => unknown
  change: (callback: (doc: Record<string, unknown>) => void, message: string) => void
}

export interface StaticClearRepairArgs {
  db: Queryable
  key: WorkspaceKey
  collection: 'object' | 'connection'
  /** The retired ordinary head, as the static plane holds it now. */
  retired: { documentId: string; doc: () => unknown }
  /** The static write head. */
  current: () => Promise<StaticClearRepairTarget>
  /** What the static plane serves for map keys the write head lacks. */
  servedValue: (ids: readonly string[], innerIds: ReadonlyMap<string, string>) => Promise<Map<string, Record<string, unknown>>>
  tombstones: () => ReadonlySet<string>
  /** Told, before the change, what is served for each entity about to be copied
   * into a write head that lacks it: the merge base of that copy, should the
   * head retire before its own pass (`recordEpochForwardEntityBases`). False:
   * not committed, nothing is written. */
  recordBases?: (served: Record<string, unknown>) => Promise<boolean>
  /** Synchronous: re-read right before the write head's change. */
  mayWrite: () => boolean
  flush: (documentIds: string[]) => Promise<void>
  /** Moves the head's row; resolves false when the fenced write did not commit.
   * `heldIds`, on a parked save: the entities whose pending decision held an
   * edit. The save must re-read those decisions in ITS transaction and owe the
   * head a pass if none is still pending (correctness lens, extended fix, B2:
   * a decision taken between the read above and this save saw no parked edit
   * yet, so it queued nothing). */
  saveScan: (scan: ClearScanSave, heldIds?: readonly string[]) => Promise<boolean>
  /** the owner decision's declined writes (default: the override rows, `declinedOverrideWrites`). */
  declinedEdits?: (ids: readonly string[]) => Promise<Map<string, ReadonlyArray<DeclinedWrite>>>
  /** the owner decision's author check: the users of each actor (default: `usersOfActors`). */
  actorUsers?: (actors: readonly string[]) => Promise<ReadonlyMap<string, readonly string[]>>
  yieldNow?: () => Promise<void>
  now?: () => number
  log?: (line: string) => void
}

export type StaticClearRepairOutcome =
  /** No scan row for this head: nothing was promised for it. */
  | { kind: 'no-row' }
  /** Ownership went, or the row's save did not commit: owed again. */
  | { kind: 'not-owner' }
  | { kind: 'scanned'; written: number; held: number }

export async function repairClearedEntriesOfRetiredHead(args: StaticClearRepairArgs): Promise<StaticClearRepairOutcome> {
  const field = args.collection === 'object' ? 'objects' : 'connections'
  const store = overlayClearScanStore(args.db, args.key)
  const row = (await store.load(args.collection)).get(args.retired.documentId)
  if (!row) return { kind: 'no-row' }
  const doc = args.retired.doc() as Doc<unknown> | undefined
  if (!doc) return { kind: 'not-owner' }
  // The heads and the read from the same immutable revision.
  const heads = getHeads(doc)
  const yieldNow = args.yieldNow ?? (() => new Promise<void>((resolve) => setImmediate(resolve)))
  const edits = await clearedEntryEditsYielding(doc, [...row.heads] as Heads, [field], yieldNow)
  const done = new Set(row.done ?? [])
  const seen = new Set<string>()
  const owed: ClearedEntryEdit[] = []
  for (const edit of edits) {
    for (const hash of edit.changes) seen.add(`${edit.id}/${hash}`)
    if (edit.changes.length > 0 && edit.changes.every((hash) => done.has(`${edit.id}/${hash}`))) continue
    owed.push(edit)
  }

  const now = args.now?.() ?? Date.now()
  let parked = false
  const heldIds = new Set<string>()
  const lateSeen: Record<string, number> = {}
  const writes: Array<{ id: string; next: Record<string, unknown> }> = []
  const candidates: Array<{ edit: ClearedEntryEdit; isDeclined?: (path: readonly string[]) => boolean; held: () => boolean }> = []
  let targetId: string | undefined
  if (owed.length > 0) {
    const ids = [...new Set(owed.map((edit) => edit.id))]
    const declined = args.declinedEdits
      ? await args.declinedEdits(ids)
      : await declinedOverrideWrites(args.db, args.key, args.collection, ids)
    const writers = [...new Set(owed.flatMap((edit) => writersToResolve(declined.get(edit.id) ?? [], edit)))]
    const users: ReadonlyMap<string, readonly string[]> = writers.length === 0 ? new Map()
      : args.actorUsers ? await args.actorUsers(writers) : await usersOfActors(args.db, args.key, writers)
    const target = await args.current()
    targetId = target.documentId
    const held = ((target.doc() as Record<string, unknown> | undefined)?.[field] ?? {}) as Record<string, unknown>
    const absent = ids.filter((id) => !isRecord(held[id]))
    // The entity's own `id` where her copy names one that differs from the map
    // key (legacy data): the served rows are keyed by it (correctness lens N4).
    const innerIds = new Map<string, string>()
    for (const edit of owed) {
      const inner = (edit.mine as { id?: unknown } | undefined)?.id
      if (typeof inner === "string" && inner && inner !== edit.id) innerIds.set(edit.id, inner)
    }
    const elsewhere = absent.length ? await args.servedValue(absent, innerIds) : new Map<string, Record<string, unknown>>()
    const tombstones = args.tombstones()
    for (const edit of owed) {
      const handled = () => { for (const hash of edit.changes) done.add(`${edit.id}/${hash}`) }
      if (tombstones.has(edit.id)) { handled(); continue }
      const declinedPaths = declined.get(edit.id) ?? []
      // the owner decision's verdict, shared with the ordinary plane (`declineVerdict`).
      const { isDeclined, heldByPending } = declineVerdict(declinedPaths, edit, (actor) => users.get(actor))
      const current = isRecord(held[edit.id]) ? held[edit.id] as Record<string, unknown> : elsewhere.get(edit.id)
      // Nothing serves it any more (deleted since): never resurrected.
      if (!current) { handled(); continue }
      // Called here for the owner decision's verdict only (`heldByPending`); the entity
      // written is computed again below, from the live write head.
      rematerializedEntity(edit.mine as Record<string, unknown>, edit.seen as Record<string, unknown>, current,
        edit.previous as Record<string, unknown> | undefined, declinedPaths.length ? isDeclined : undefined)
      if (heldByPending()) {
        // Her decision is owed: nothing of this edit is written, and the row
        // stays where it is so the next sighting reads it again.
        parked = true
        heldIds.add(edit.id)
        for (const hash of edit.changes) lateSeen[hash] = row.lateSeen?.[hash] ?? now
        continue
      }
      handled()
      candidates.push({ edit, isDeclined: declinedPaths.length ? isDeclined : undefined, held: heldByPending })
    }
    if (candidates.length > 0) {
      const copied = Object.fromEntries(candidates.filter(({ edit }) => !isRecord(held[edit.id]))
        .map(({ edit }) => [edit.id, elsewhere.get(edit.id)]))
      if (Object.keys(copied).length > 0 && args.recordBases && !(await args.recordBases(copied))) return { kind: 'not-owner' }
      // NO await between this check and the change.
      if (!args.mayWrite()) return { kind: 'not-owner' }
      // The entity is RE-COMPUTED here, from the write head's value read in
      // the SAME synchronous turn as the change: `held` above was read before
      // `servedValue`'s await, and a browser write that landed on the head
      // during it would otherwise be folded back over (correctness and
      // architect lenses, B1 fix review; the rule of `forwardLiveHead`, and of
      // the ordinary repair, which reads its home and changes it with no
      // await between).
      const liveHeld = ((target.doc() as Record<string, unknown> | undefined)?.[field] ?? {}) as Record<string, unknown>
      for (const { edit, isDeclined, held } of candidates) {
        const current = isRecord(liveHeld[edit.id]) ? liveHeld[edit.id] as Record<string, unknown> : elsewhere.get(edit.id)
        if (!current) continue
        const next = rematerializedEntity(edit.mine as Record<string, unknown>, edit.seen as Record<string, unknown>, current,
          edit.previous as Record<string, unknown> | undefined, isDeclined)
        // A pending decision the live value newly reaches holds the WHOLE
        // edit, as above: nothing of it written, parked, not done
        // (correctness lens, extended fix, N2).
        if (held()) {
          parked = true
          heldIds.add(edit.id)
          for (const hash of edit.changes) {
            done.delete(`${edit.id}/${hash}`)
            lateSeen[hash] = row.lateSeen?.[hash] ?? now
          }
          continue
        }
        if (next) writes.push({ id: edit.id, next })
      }
      if (writes.length > 0) {
        target.change((s) => {
          if (!isRecord(s[field])) s[field] = {}
          const coll = s[field] as Record<string, unknown>
          for (const { id, next } of writes) foldValueInPlace(coll, id, next)
        }, OVERLAY_REMATERIALIZE_MESSAGE)
      }
      for (const { id } of writes) {
        args.log?.(JSON.stringify({ event: 'read_model.static_clear_rematerialized', collection: field, id, home: target.documentId }))
      }
    }
  }
  // Durable BEFORE the row moves past what was written.
  await args.flush(targetId && writes.length ? [targetId, args.retired.documentId] : [args.retired.documentId])
  const save: ClearScanSave = parked
    ? { documentId: args.retired.documentId, heads: row.heads, lateSeen, done: [...done].filter((key) => seen.has(key)) }
    : { documentId: args.retired.documentId, heads }
  if (!(await args.saveScan(save, parked ? [...heldIds] : undefined))) return { kind: 'not-owner' }
  return { kind: 'scanned', written: writes.length, held: parked ? 1 : 0 }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
