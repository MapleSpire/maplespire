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

import { advanceBaseOver, deepEqualPlain, mergeChangedFields } from './entityIntents'

/**
 * An entity this tab is editing (dirty, not yet written) must not
 * carry a colleague's change to ANOTHER field back over it. Measured on
 * develop a19f0636a:
 * the colleague's value was undone in 37 of 40 browser trials, objects,
 * connections and groups, canvas and off-canvas pages. Two causes, two
 * functions:
 *
 *  - on ARRIVAL, the remote value was skipped for a dirty id, so the store
 *    and the pending edit kept the old value of the colleague's field
 *    (`rebaseDirtyOverRemote`);
 *  - at the WRITE, the whole entity was re-expressed from the pending edit,
 *    so any field it still held stale went over the document
 *    (`planFieldScopedWrite`).
 *
 * "Changed by this tab" is a three-way test against `base`, the latest value
 * the tab knew the server held (`knownServerObj` in the bridge): a field equal
 * to it is not this tab's, whatever the document holds now. The journal's
 * `typed` list is NOT the test: it keeps a field typed and already written,
 * which would then go over a colleague who wrote after it.
 *
 * Field granularity is top-level, the contract of `mergeChangedFields` (the
 * crash replay). The same field changed on both sides keeps this tab's value:
 * last writer wins there, as before.
 */

/**
 * The pending edit `local`, rebased on the remote value `remote`: the fields
 * `local` changed from `base` keep `local`'s value, every other field takes
 * `remote`'s. Returns `local` itself (same reference) when nothing changes, so
 * a caller can tell by identity whether to touch the store. No `base` (an
 * entity this tab created and has not written): nothing is known to be
 * unchanged, `local` stays.
 */
export function rebaseDirtyOverRemote<T extends object>(
  local: T,
  base: T | undefined,
  remote: T,
): T {
  if (base === undefined) return local
  const merged = mergeChangedFields(
    local as unknown as Record<string, unknown>,
    base as unknown as Record<string, unknown>,
    remote as unknown as Record<string, unknown>,
  ) as unknown as T
  return deepEqualPlain(merged, local) ? local : merged
}

/**
 * The base a pending edit `local` is measured from once it has been rebased
 * on `remote`: `remote` for every field `local` did not change from `base`,
 * `base`'s own value (or absence) for every field it did. So the set of
 * fields "changed by this tab" is the same before and after the rebase.
 *
 * Moving the base to `remote` whole would lose that set wherever the edit
 * holds what `remote` holds: a group set back (Ctrl+Z) to the value of a
 * render older than this tab's own write would then read as untouched and the
 * write would drop it.
 */
export function advanceEditBase<T extends object>(local: T, base: T, remote: T): T {
  return advanceBaseOver(
    local as unknown as Record<string, unknown>,
    base as unknown as Record<string, unknown>,
    remote as unknown as Record<string, unknown>,
  ) as unknown as T
}

const elementKey = (element: unknown): string => (typeof element === 'string' ? element : JSON.stringify(element))

/**
 * a list of elements that stand on their own (ids, links, events), or a
 * record keyed by id, changed on both sides: what `local` added, removed or
 * changed since `base`, applied to `remote`. An absent one is an empty
 * one. `local` as it is when the three are not all lists, or all records. A local reordering is kept only when
 * `local` neither added nor removed anything.
 */
export function mergeCollection(local: unknown, base: unknown, remote: unknown): unknown {
  if ([local, base, remote].includes(undefined)) {
    const kind = local ?? remote ?? base
    if (typeof kind !== 'object' || kind === null) return local
    const filled = (value: unknown) => value ?? (Array.isArray(kind) ? [] : {})
    const joined = mergeCollection(filled(local), filled(base), filled(remote))
    return local === undefined && Object.keys(joined as object).length === 0 ? undefined : joined
  }
  if (Array.isArray(local) && Array.isArray(base) && Array.isArray(remote)) {
    const [had, mine, theirs] = [base, local, remote].map((list: unknown[]) => new Set(list.map(elementKey)))
    const added = local.filter((element) => !had.has(elementKey(element)))
    const removed = base.some((element) => !mine.has(elementKey(element)))
    if (added.length === 0 && !removed) {
      return [
        ...local.filter((element) => theirs.has(elementKey(element))),
        ...remote.filter((element) => !mine.has(elementKey(element))),
      ]
    }
    return [
      ...remote.filter((element) => !had.has(elementKey(element)) || mine.has(elementKey(element))),
      ...added.filter((element) => !theirs.has(elementKey(element))),
    ]
  }
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
  if (!isRecord(local) || !isRecord(base) || !isRecord(remote)) return local
  return mergeChangedFields(local, base, remote)
}

/** How many replaced values are remembered per field: one per write, which
 * slow typing makes one per keystroke. A design value, not measured; past it
 * the oldest is forgotten and a copy that old is taken as before this memory existed. */
const SUPERSEDED_PER_FIELD = 16

function noteReplaced(
  into: Map<string, Map<string, unknown[]>>, id: string, before: object | undefined, after: object, held?: object,
): void {
  const now = after as Record<string, unknown>
  const was = (before ?? after) as Record<string, unknown>
  let fields = into.get(id)
  for (const [field, values] of fields ?? []) {
    fields!.set(field, values.filter((value) => !deepEqualPlain(value, now[field])))
  }
  if (was === now) return
  for (const field of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (deepEqualPlain(was[field], now[field])) continue
    if (!fields) into.set(id, fields = new Map())
    const values = (fields.get(field) ?? []).filter((value) => !deepEqualPlain(value, was[field]))
    values.push(was[field])
    // One came in, so one goes out: the oldest that `held` does not show.
    if (values.length > SUPERSEDED_PER_FIELD) {
      const inUse = held as Record<string, unknown> | undefined
      values.splice(values.findIndex((value) => !inUse || !deepEqualPlain(value, inUse[field])), 1)
    }
    fields.set(field, values)
  }
}

/**
 * Per entity and field, the values this tab has seen REPLACED in
 * the documents, by its own write or by a colleague's value received through
 * the overlay. A server read says nothing about its own age, so its value is
 * the only witness: a copy showing a replaced value is behind the documents.
 * Fed by those two events only, never by a read: two reads have no order.
 *
 * NOT told apart: a colleague setting a replaced value back, unseen by this
 * tab. Seen, it arrives through the overlay and `note` drops it from the
 * replaced ones; the bridge forgets everything when the connection drops or
 * comes back, where a change can be missed. Except what `keep` noted:
 * the version a carried edit comes from is older than the copy it was planned
 * against, connected or not. Held apart, and only until that edit is written:
 * this version's documents never held those values, so one read later is news.
 */
export class SupersededValues {
  private readonly byId = new Map<string, Map<string, unknown[]>>()
  /** The ones `keep` noted, which a lost connection does not put in doubt. */
  private readonly kept = new Map<string, Map<string, unknown[]>>()
  private readonly heldFor: (id: string) => object | undefined

  /** Per entity and field, the values shown in turn, read or received,
   * the last copy in `lastShown`. Two reads have no order between them, so
   * these never correct a copy; a text typed since is later than them all
   * (`replaced`). */
  private readonly before = new Map<string, Map<string, unknown[]>>()
  private readonly lastShown = new Map<string, object>()
  private readonly lastReceived = new Map<string, object>()

  /** `heldFor`: the copy the tab still holds for an id, which `advance` will be
   * given. Its values are never forgotten for want of room. */
  constructor(heldFor: (id: string) => object | undefined = () => undefined) {
    this.heldFor = heldFor
  }

  /** `note`, for a replaced value a lost connection does not put in doubt. */
  keep(id: string, before: object | undefined, after: object): void {
    this.note(id, undefined, after)
    noteReplaced(this.kept, id, before, after)
  }

  /** The carried edit was written: what `keep` noted no longer counts. */
  release(id: string): void {
    this.kept.delete(id)
  }

  /** A change may have been missed: only the values `keep` noted still hold. */
  forget(): void {
    this.byId.clear()
  }

  /** The documents moved from `before` (unknown: undefined) to `after`, whose
   * values are therefore not replaced ones, `before`'s changed or not. */
  note(id: string, before: object | undefined, after: object): void {
    noteReplaced(this.byId, id, before, after, this.heldFor(id))
    this.shown(id, before ?? this.lastShown.get(id), after)
    this.lastReceived.set(id, after)
    // A value back in the documents is no longer behind them.
    if (this.kept.has(id)) noteReplaced(this.kept, id, undefined, after)
  }

  /** The entity as the documents last had it in this session, never a read. */
  received(id: string): object | undefined { return this.lastReceived.get(id) }

  /** A server copy shown, nothing typed over it. */
  read(id: string, copy: object): void { this.shown(id, this.lastShown.get(id), copy) }
  private shown(id: string, before: object | undefined, copy: object): void {
    noteReplaced(this.before, id, before, copy)
    this.lastShown.set(id, copy)
  }

  /** Per field, the values replaced in this version's documents; and, for a
   * field typed now (`before` to `after`), every value shown before. */
  replaced(id: string, before?: object, after?: object): Record<string, unknown[]> {
    const out: Record<string, unknown[]> = Object.fromEntries(this.byId.get(id) ?? [])
    const [was, now] = [before, after] as Array<Record<string, unknown> | undefined>
    for (const [field, values] of this.before.get(id) ?? []) {
      if (was && now && !deepEqualPlain(was[field], now[field])) out[field] = [...values, ...out[field] ?? []]
    }
    return out
  }

  /** `copy` with every field that shows a replaced value put back to
   * `reference`'s, the newest durable value this tab knows. A field where
   * `copy` has caught up with `reference` forgets its replaced values. Where
   * `reference` itself shows a replaced value (an edit's base, which a new
   * write head does not move), `fallback` serves; where that one does too,
   * nothing known is newer than `copy`, which stays.
   * Returns `copy` itself when nothing changes. */
  correct<T extends object>(id: string, copy: T, reference: T | undefined, fallback?: T): T {
    const replaced = this.byId.get(id)
    const kept = this.kept.get(id)
    if ((!replaced && !kept) || reference === undefined) return copy
    const read = copy as Record<string, unknown>
    let next: Record<string, unknown> | null = null
    for (const field of new Set([...(replaced?.keys() ?? []), ...(kept?.keys() ?? [])])) {
      const values = [...(replaced?.get(field) ?? []), ...(kept?.get(field) ?? [])]
      const isReplaced = (value: unknown) => values.some((old) => deepEqualPlain(old, value))
      const known = (fallback !== undefined && isReplaced((reference as Record<string, unknown>)[field])
        ? fallback
        : reference) as Record<string, unknown>
      if (deepEqualPlain(read[field], known[field])) { replaced?.delete(field); kept?.delete(field); continue }
      if (!isReplaced(read[field]) || isReplaced(known[field])) continue
      next ??= { ...read }
      if (known[field] === undefined) delete next[field]
      else next[field] = known[field]
    }
    return (next ?? copy) as T
  }

  /** `copy` with every field that shows a value replaced in this session moved
   * to the first of `known` that does not. Forgets nothing: `copy` is this
   * tab's own, no server answered. Returns `copy` itself when nothing moves.
   * Same limit as above, and here the next edit WRITES it: a colleague setting
   * a replaced value back, folded before this tab saw it, is taken as old. */
  advance<T extends object>(id: string, copy: T, ...known: Array<T | undefined>): T {
    const held = copy as Record<string, unknown>
    let next: Record<string, unknown> | null = null
    for (const [field, values] of this.byId.get(id) ?? []) {
      const isReplaced = (value: unknown) => values.some((old) => deepEqualPlain(old, value))
      if (!isReplaced(held[field])) continue
      const newer = known.find((one) => one !== undefined && !isReplaced((one as Record<string, unknown>)[field])) as Record<string, unknown> | undefined
      if (!newer) continue
      next ??= { ...held }
      if (newer[field] === undefined) delete next[field]
      else next[field] = newer[field]
    }
    return (next ?? copy) as T
  }

  clear(): void {
    this.byId.clear()
    this.kept.clear()
    this.before.clear()
    this.lastShown.clear()
    this.lastReceived.clear()
  }
}

/**
 * The value to write for a pending edit `snapshot` into a document that holds
 * `inDocument` for the same id: the fields `snapshot` changed from `base` over
 * what the document holds, never a field this tab did not change, even where
 * it differs from the document (a colleague's value not adopted yet).
 *
 * Written WHOLE, as today, when there is nothing to merge into or nothing to
 * merge from: the entry is absent from the document (a creation, an entity
 * that never was in this overlay, or one a colleague deleted meanwhile — a
 * partial entity must never be written, a firm
 * condition of 19/12/2026; resurrecting a deleted entity is a separate question), or there is
 * no `base`.
 */
export function planFieldScopedWrite<T extends object>(
  snapshot: T,
  base: T | undefined,
  inDocument: T | undefined,
): T {
  if (inDocument === undefined || base === undefined) return snapshot
  return mergeChangedFields(
    snapshot as unknown as Record<string, unknown>,
    base as unknown as Record<string, unknown>,
    inDocument as unknown as Record<string, unknown>,
  ) as unknown as T
}
