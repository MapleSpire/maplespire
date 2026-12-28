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
 * what THIS session changed in the diagrams slice, so the
 * registry write pass expresses those changes and nothing else.
 *
 * The pass used to reconcile the registry shards FROM the store: an id the
 * store lacked was removed, and every entry was rewritten with the store's
 * values. That is only sound while the store is a live projection of the
 * shards. Under boot-from-server it is not: a remote change does not
 * re-project the store (`projectAll` schedules a server refresh, which waits
 * for 2.5 s without a local edit), so a diagram a colleague had just placed
 * was absent and got removed, and a colleague's rename of a diagram the store
 * held under its older name got written back over. Measured on the stack,
 * two concurrent writers: 24-31 of 40 creations lost.
 *
 * Fed by `onStoreChange` with LOCAL changes only (never a projection, which
 * runs under `withRemote`):
 *  - an id that leaves the slice, or that `deleteDiagram` names, is a local
 *    REMOVAL — the only absence the pass may turn into a registry removal;
 *  - an id that enters the slice is a local creation: every field is owed;
 *  - an id whose entry changed owes the registry fields that differ.
 *
 * The pass writes an owed field from the store and keeps the shard's value for
 * every other one, then reports what it expressed (`expressed`,
 * `removalExpressed`). Pure: no Automerge, no store.
 */

import type { Diagram } from '../../types'
import { diffMembers, MEMBERSHIP_FIELDS, type MemberMark } from './localDocEdits'

/** The registry meta fields the store carries (`buildMeta`). `docUrl` is the
 * bridge's own bookkeeping, never a store field. */
export const DIAGRAM_META_STORE_FIELDS = [
  'name', 'type', 'parentObjectId', 'objectIds', 'connectionIds', 'groupIds', 'objectScopes',
] as const
export type DiagramMetaStoreField = typeof DIAGRAM_META_STORE_FIELDS[number]

export class LocalDiagramEdits {
  /** id → the fields a local edit changed and no registry write has expressed. */
  private readonly owed = new Map<string, Set<DiagramMetaStoreField>>()
  /** Ids removed from the slice (or explicitly deleted) by this session. */
  private readonly removed = new Set<string>()
  /** id → the shards (by url) this session already removed it from, while the
   * removal is still owed elsewhere. */
  private readonly removedIn = new Map<string, Set<string>>()
  /** the DiagramDoc field-level writes (case 2): for an owed composition list, the members
   * this session added or removed; for an owed scope map, the keys it
   * changed — so the pass writes those onto the entry's current value
   * instead of the store's whole list (a colleague's concurrent addition
   * survives). Absent for a field owed whole (a creation). */
  private readonly elements = new Map<string, Map<DiagramMetaStoreField, Map<string, MemberMark>>>()

  /** One LOCAL store change of the diagrams slice and of the explicit deletes. */
  note(
    previous: readonly Diagram[],
    next: readonly Diagram[],
    previousDeleted: readonly string[] = [],
    nextDeleted: readonly string[] = [],
  ): void {
    if (previous !== next && sameIdsInOrder(previous, next)) {
      // The common tick (an edit of one diagram, a drag): the same ids in the
      // same order, so only the entries whose ref moved are compared — no map
      // of the whole slice (2.6 ms per tick at 30 000 diagrams).
      for (let index = 0; index < next.length; index += 1) {
        const old = previous[index]
        const diagram = next[index]
        if (old === diagram) continue
        for (const field of DIAGRAM_META_STORE_FIELDS) {
          if (!sameField(old[field], diagram[field])) this.owe(diagram.id, field, old[field], diagram[field])
        }
      }
    } else if (previous !== next) {
      const before = new Map<string, Diagram>()
      for (const diagram of previous) if (!before.has(diagram.id)) before.set(diagram.id, diagram)
      const after = new Set<string>()
      for (const diagram of next) {
        if (after.has(diagram.id)) continue
        after.add(diagram.id)
        const old = before.get(diagram.id)
        if (!old) {
          // Created (or re-created: an undo of a delete) — every field is owed,
          // and it is no longer a removal.
          this.removed.delete(diagram.id)
          this.removedIn.delete(diagram.id)
          this.elements.delete(diagram.id)
          this.owed.set(diagram.id, new Set(DIAGRAM_META_STORE_FIELDS))
          continue
        }
        if (old === diagram) continue
        for (const field of DIAGRAM_META_STORE_FIELDS) {
          if (!sameField(old[field], diagram[field])) this.owe(diagram.id, field, old[field], diagram[field])
        }
      }
      for (const id of before.keys()) {
        if (after.has(id)) continue
        this.removed.add(id)
        this.removedIn.delete(id)
        this.owed.delete(id)
        this.elements.delete(id)
      }
    }
    if (previousDeleted !== nextDeleted) {
      const already = new Set(previousDeleted)
      for (const id of nextDeleted) {
        if (already.has(id)) continue
        this.removed.add(id)
        this.removedIn.delete(id)
        this.owed.delete(id)
        this.elements.delete(id)
      }
    }
  }

  /** for an owed composition list, the members this
   * session added (true) or removed (false); for an owed `objectScopes`, the
   * keys it changed (each `present` marks the key as touched). Undefined:
   * the field is owed whole, or not at all. */
  elementsOwed(id: string, field: DiagramMetaStoreField): ReadonlyMap<string, MemberMark> | undefined {
    return this.fieldOwed(id, field) ? this.elements.get(id)?.get(field) : undefined
  }

  /** True when this session removed the id and the removal is not expressed yet. */
  removalOwed(id: string): boolean {
    return this.removed.has(id)
  }

  /** True when the store's value of `field` must be written for `id`. */
  fieldOwed(id: string, field: DiagramMetaStoreField): boolean {
    return this.owed.get(id)?.has(field) ?? false
  }

  /** The registry entry now holds the store's value of every owed field. */
  expressed(id: string): void {
    this.owed.delete(id)
    this.elements.delete(id)
  }

  /** Every owed field of `id` is expressed except `held` (still owed). */
  expressedExcept(id: string, held: readonly DiagramMetaStoreField[]): void {
    const fields = this.owed.get(id)
    if (!fields) return
    const elements = this.elements.get(id)
    for (const field of [...fields]) {
      if (held.includes(field)) continue
      fields.delete(field)
      elements?.delete(field)
    }
    if (fields.size === 0) {
      this.owed.delete(id)
      this.elements.delete(id)
    }
  }

  /** These member gestures are written by the member replay, not by the
   * registry pass. A list owed whole (a creation) stays owed. */
  leaveMembers(id: string, gestures: ReadonlyArray<{ readonly list: DiagramMetaStoreField; readonly id: string; readonly present: boolean }>): void {
    const elements = this.elements.get(id)
    for (const gesture of gestures) {
      const marks = elements?.get(gesture.list)
      if (marks?.get(gesture.id)?.present !== gesture.present) continue
      const rest = new Map(marks)
      rest.delete(gesture.id)
      if (rest.size > 0) elements!.set(gesture.list, rest)
      else {
        elements!.delete(gesture.list)
        this.owed.get(id)?.delete(gesture.list)
      }
    }
    if (this.owed.get(id)?.size === 0) this.expressed(id)
  }

  /** The registry no longer lists the id: the removal is done (it was
   * removed here, or a COMPLETE registry does not hold it). */
  removalExpressed(id: string): void {
    this.removed.delete(id)
    this.removedIn.delete(id)
  }

  /** The pass removed the id from this shard; the removal may still be owed
   * to another (unresolved) one. */
  removedFrom(id: string, shard: string): void {
    let shards = this.removedIn.get(id)
    if (!shards) {
      shards = new Set()
      this.removedIn.set(id, shards)
    }
    shards.add(shard)
  }

  /** A shard this session already removed the id from lists it AGAIN: a
   * colleague re-created it after the removal — a newer edit, which re-creates
   * a deleted diagram (owner rule, the server-owned registry milestone C). The removal is over. */
  recreatedIn(id: string, shard: string): boolean {
    return this.removed.has(id) && (this.removedIn.get(id)?.has(shard) ?? false)
  }

  /** The ids whose removal is still owed (a write pass settles them). */
  pendingRemovals(): string[] {
    return [...this.removed]
  }

  get size(): number {
    return this.owed.size + this.removed.size
  }

  reset(): void {
    this.owed.clear()
    this.removed.clear()
    this.removedIn.clear()
    this.elements.clear()
  }

  private owe(id: string, field: DiagramMetaStoreField, before: unknown, after: unknown): void {
    let fields = this.owed.get(id)
    const wasOwedWhole = fields?.has(field) === true && this.elements.get(id)?.get(field) === undefined
    if (!fields) {
      fields = new Set()
      this.owed.set(id, fields)
    }
    // Owed whole already (a creation): stays whole.
    if (!wasOwedWhole) {
      const change = field === 'objectScopes'
        ? scopeKeysChanged(before, after)
        : MEMBERSHIP_FIELDS.has(field) && Array.isArray(before) && Array.isArray(after)
          ? diffMembers(before, after)
          : undefined
      if (change) {
        let byField = this.elements.get(id)
        if (!byField) {
          byField = new Map()
          this.elements.set(id, byField)
        }
        const merged = new Map(byField.get(field))
        for (const [key, mark] of change) merged.set(key, mark)
        byField.set(field, merged)
      }
    }
    fields.add(field)
  }
}

/** The scope-map keys whose value differs (each marked touched). */
function scopeKeysChanged(before: unknown, after: unknown): Map<string, MemberMark> {
  const a = isRecord(before) ? before : {}
  const b = isRecord(after) ? after : {}
  const keys = new Map<string, MemberMark>()
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[key] !== b[key]) keys.set(key, { present: b[key] !== undefined })
  }
  return keys
}

/** Value equality for a meta field: scalars by value, arrays element-wise,
 * the scope map key by key (immer gives an edited diagram new refs for
 * untouched nested values only when they were copied, so a ref check alone
 * would over-report). */
function sameField(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => value === right[index])
  }
  if (isRecord(left) && isRecord(right)) {
    const keys = Object.keys(left)
    if (keys.length !== Object.keys(right).length) return false
    return keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key])
  }
  return false
}

/** Same length and the same id at every index. (A repeated id is compared at
 * each of its indexes here and once in the slow path: at most it owes more
 * fields, which writes the store's value as the pass did before this rule.) */
function sameIdsInOrder(previous: readonly Diagram[], next: readonly Diagram[]): boolean {
  if (previous.length !== next.length) return false
  for (let index = 0; index < next.length; index += 1) {
    if (previous[index].id !== next[index].id) return false
  }
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
