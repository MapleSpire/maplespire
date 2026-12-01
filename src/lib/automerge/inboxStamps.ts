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
 * T-SUM-1 milestone C: the EDIT-RECENCY stamps a
 * client writes into its registry inbox, so the server's fold resolves two
 * writers of one diagram id field by field, by when each field was edited —
 * not by which inbox happened to arrive last, and without a retry reverting a
 * newer fold.
 *
 * The contract the server folds against (`server/src/readModel/registryFold.ts`):
 * an inbox is `{ diagrams, registryInbox: 1, editedAt?: { [id]: { [field]: ms } } }`.
 * A field is stamped when THIS client changes its value relative to what it
 * wrote there before — or, for the first placement of an id whose meta it
 * found in another registry document (the head witness, a stub patch of
 * someone else's diagram), relative to THAT meta, so a copied, unchanged
 * field stays unstamped (0) and cannot overwrite a newer edit made elsewhere.
 * A brand-new id stamps every field; a removed field is stamped too; a
 * deletion stamps {@link INBOX_DELETED_STAMP} and keeps the map.
 */

/** The stamp key of an entry's deletion from the inbox. */
export const INBOX_DELETED_STAMP = '$deleted'

/** Key-order-independent rendering of a value (the server's `metaFingerprint`
 * rule): two metas that differ only in Automerge's map order are equal. */
export function stampFingerprint(value: unknown): string {
  const normalise = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalise)
    if (input && typeof input === 'object') {
      return Object.fromEntries(Object.keys(input as Record<string, unknown>).sort()
        .map((key) => [key, normalise((input as Record<string, unknown>)[key])]))
    }
    return input
  }
  return JSON.stringify(normalise(value === undefined ? null : value)) ?? 'null'
}

/** The fields whose value differs between `base` (absent: a brand-new id,
 * every field of `next`) and `next`, a field present on one side only
 * included. Sorted. */
export function changedMetaFields(
  base: Record<string, unknown> | undefined,
  next: Record<string, unknown>,
): string[] {
  if (!base) return Object.keys(next).filter((key) => next[key] !== undefined).sort()
  const keys = new Set([...Object.keys(base), ...Object.keys(next)])
  return [...keys]
    .filter((key) => {
      const before = base[key]
      const after = next[key]
      if (before === undefined && after === undefined) return false
      return stampFingerprint(before) !== stampFingerprint(after)
    })
    .sort()
}

/**
 * The fields a write of `next` into the inbox stamps: the ones THIS write
 * edits. A field is stamped only when it differs from the inbox's own previous
 * value (this client changed it now, not earlier) AND from the meta found in
 * another registry document (`foundElsewhere`, the head witness: a value
 * merely ADOPTED from another writer is not this client's edit). With neither
 * base, every field (a brand-new id).
 *
 * Found in milestone C: measuring against the inbox's copy alone
 * stamped a field another user had changed since — Paul's stale inbox `name`
 * vs the newer one his store learned — so his next edit of ANOTHER field
 * re-sent the adopted name with a fresh stamp and reverted Marie's newer one.
 */
export function inboxWriteStampFields(
  previousInboxEntry: Record<string, unknown> | undefined,
  foundElsewhere: Record<string, unknown> | undefined,
  next: Record<string, unknown>,
): string[] {
  if (!previousInboxEntry && !foundElsewhere) return changedMetaFields(undefined, next)
  const own = previousInboxEntry ? new Set(changedMetaFields(previousInboxEntry, next)) : null
  const remote = foundElsewhere ? new Set(changedMetaFields(foundElsewhere, next)) : null
  const candidates = own ?? remote!
  return [...candidates].filter((field) => !remote || remote.has(field)).sort()
}

/** A strictly increasing millisecond clock for one client session: two edits
 * in the same millisecond still order. */
export function createInboxStampClock(now: () => number = Date.now): () => number {
  let last = 0
  return () => {
    last = Math.max(now(), last + 1)
    return last
  }
}

type StampedInbox = { editedAt?: Record<string, Record<string, number>> }

/** Write `fields` of entry `id` with stamp `at` — call INSIDE the inbox's
 * Automerge `change`. Nothing is written for an empty field list. */
export function stampInboxFields(inbox: StampedInbox, id: string, fields: readonly string[], at: number): void {
  if (!fields.length) return
  if (!inbox.editedAt) inbox.editedAt = {}
  if (!inbox.editedAt[id]) inbox.editedAt[id] = {}
  const stamps = inbox.editedAt[id]
  for (const field of fields) stamps[field] = at
}
