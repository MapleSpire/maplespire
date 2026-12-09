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
 * the server-owned registry — the server-only FOLD of a client's registry inbox into the
 * workspace's registry head chain.
 *
 * This module is the PURE half: given what an inbox holds, what this inbox
 * contributed at its last fold (`read_model_registry_fold_sources`), what the
 * ledger says (`read_model_registry_folds`: one head per diagram id) and what
 * the heads hold, it decides what to write. The projector owns every effect.
 *
 * EDGE-TRIGGERED, the shape of a push queue (Replicache's `lastMutationID`):
 * an inbox entry is forwarded only when it CHANGED since this inbox's last
 * fold, and a deletion only when this inbox had contributed the id. An
 * unchanged inbox therefore never reverts a later writer of the head (an
 * operator repair, another inbox of the same browser), and an inbox still
 * listing an id another inbox deleted cannot resurrect it (the ledger row is
 * kept, `deleted`).
 *
 * EDIT RECENCY, FIELD BY FIELD. Two inboxes CAN name
 * one id written by two people (a stub patch makes another user's diagram
 * session-local, so Paul's offline rename of Marie's diagram lands in Paul's
 * inbox). Each inbox carries `editedAt[id][field]` (the client's clock, ms;
 * `src/lib/automerge/inboxStamps.ts`), and the ledger row keeps, per field, the
 * (stamp, source) of the value the head holds. A changed field is written only
 * when its (stamp, source) is greater, so the result does not depend on which
 * inbox arrives first, an unchanged copied field (unstamped: 0) never
 * overwrites a newer edit, and a pass retried after its acknowledgement failed
 * cannot revert a newer fold made meanwhile. The head entry is merged FIELD BY
 * FIELD, never replaced: an older build's concurrent op on the same map stays.
 * A deletion carries `editedAt[id]['$deleted']` and wins over every field
 * stamp it is not older than; an edit newer than a forwarded deletion
 * re-creates the entry (an undo).
 *
 * Two phases, because the ledger INSERT is the cross-cell arbiter:
 *  - claims: a CHANGED id with no ledger row gets one — in the head that
 *    already lists it (adoption), else the current head while it has room;
 *    `rotationNeeded` says the rest did not fit. INSERT ... ON CONFLICT DO
 *    NOTHING, then re-read.
 *  - apply: from the committed ledger.
 */
import { envNumber } from '../envNumber.js'

/** Same default as the client's `SHARD_SIZE` (`src/lib/automerge/shardSizes.ts`)
 * and the server's `AM_SHARD_SIZE`: the head is bounded like any other
 * registry shard. Read at call time so a test or an operator can change it. */
export function registryHeadCeiling(): number {
  const shardSize = envNumber('AM_SHARD_SIZE', { fallback: 200, minimum: 1, maximum: 100_000, integer: true })
  return envNumber('AM_REGISTRY_HEAD_CEILING', { fallback: shardSize, minimum: 1, maximum: 100_000, integer: true })
}

export type RegistryMeta = Record<string, unknown>

/** The stamp key of an entry's deletion (the client's `INBOX_DELETED_STAMP`). */
export const DELETED_STAMP = '$deleted'

/** An inbox's stamps for one entry: field → the client's edit time (ms). */
export type EntryStamps = Record<string, number>
/** The ledger's stamp of a field: [edit time, source document id]. */
export type FieldStamp = [number, string]
export type FieldStamps = Record<string, FieldStamp>

export interface FoldLedgerRow {
  diagramId: string
  headDocumentId: string
  deleted: boolean
  /** Per field, the (stamp, source) of the value the head holds; plus
   * {@link DELETED_STAMP} for the last forwarded deletion. */
  stamps?: FieldStamps
}

/** Lexicographic (stamp, source); an absent stamp is below every present one. */
export function compareFieldStamps(left: FieldStamp | undefined, right: FieldStamp | undefined): number {
  if (!left) return right ? -1 : 0
  if (!right) return 1
  if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1
  return left[1] === right[1] ? 0 : left[1] < right[1] ? -1 : 1
}

/** The `editedAt` map of an inbox, validated: finite, non-negative numbers only. */
export function registryStamps(doc: { editedAt?: unknown } | undefined): Map<string, EntryStamps> {
  const stamps = new Map<string, EntryStamps>()
  const raw = doc?.editedAt
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return stamps
  for (const [id, fields] of Object.entries(raw as Record<string, unknown>)) {
    if (!id || !fields || typeof fields !== 'object' || Array.isArray(fields)) continue
    const entry: EntryStamps = {}
    for (const [field, at] of Object.entries(fields as Record<string, unknown>)) {
      if (typeof at === 'number' && Number.isFinite(at) && at >= 0) entry[field] = at
    }
    stamps.set(id, entry)
  }
  return stamps
}

/** What a contribution is compared on: the entry AND its stamps. */
export function contributionFingerprint(meta: RegistryMeta, stamps: EntryStamps | undefined): string {
  return metaFingerprint({ meta, stamps: stamps ?? {} })
}

/** A ledger row's stamps as read from SQL (jsonb), validated. */
export function parseFieldStamps(value: unknown): FieldStamps {
  const out: FieldStamps = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [field, stamp] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(stamp) && typeof stamp[0] === 'number' && typeof stamp[1] === 'string') out[field] = [stamp[0], stamp[1]]
  }
  return out
}

export interface FoldClaim {
  diagramId: string
  headDocumentId: string
}

export interface FoldClaimPlan {
  claims: FoldClaim[]
  /** Changed ids that need a ledger row and found no room in the current head. */
  unplaced: string[]
  rotationNeeded: boolean
}

/** One head write. `create`: the entry is absent (or deleted) and is written
 * whole as `meta`; otherwise `set`/`unset` are merged into the EXISTING map,
 * field by field. */
export interface FoldWrite {
  headDocumentId: string
  diagramId: string
  create: boolean
  meta: RegistryMeta
  set: RegistryMeta
  unset: string[]
}

export interface FoldApplyPlan {
  writes: FoldWrite[]
  deletes: Array<{ headDocumentId: string; diagramId: string }>
  /** (id, fingerprint) this inbox has now contributed — recorded after the flush. */
  records: Array<{ diagramId: string; fingerprint: string }>
  /** The ledger rows' new field stamps — recorded after the flush, with `records`. */
  stampUpdates: Array<{ diagramId: string; stamps: FieldStamps }>
  /** Ids this inbox no longer holds: its contribution row is dropped. */
  forgets: string[]
  /** Ledger rows to mark `deleted` (a forwarded deletion). */
  markDeleted: string[]
  /** Ledger rows to clear `deleted` (the id came back: an undo). */
  undeletes: string[]
  /** A head named by the ledger did not resolve: the pass stays owed. */
  unresolved: boolean
}

/** Stable, key-order-independent rendering: two metas that differ only in
 * Automerge's map order must not produce a write. */
export function metaFingerprint(value: unknown): string {
  const normalise = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalise)
    if (input && typeof input === 'object') {
      return Object.fromEntries(Object.keys(input as Record<string, unknown>).sort()
        .map((key) => [key, normalise((input as Record<string, unknown>)[key])]))
    }
    return input
  }
  return JSON.stringify(normalise(value ?? null))
}

/** The live entries of a registry-shaped document, keyed by the MAP KEY (the
 * identity the bridge deletes by), skipping malformed values. */
export function registryEntries(doc: { diagrams?: Record<string, unknown> } | undefined): Map<string, RegistryMeta> {
  const entries = new Map<string, RegistryMeta>()
  for (const [id, meta] of Object.entries(doc?.diagrams ?? {})) {
    if (!id || !meta || typeof meta !== 'object') continue
    entries.set(id, { ...(meta as RegistryMeta), id })
  }
  return entries
}

/** The ids whose entry (or its stamps) this inbox changed since its last fold. */
export function changedEntryIds(
  entries: ReadonlyMap<string, RegistryMeta>,
  contributed: ReadonlyMap<string, string>,
  stamps: ReadonlyMap<string, EntryStamps> = new Map(),
): string[] {
  return [...entries.entries()]
    .filter(([id, meta]) => contributed.get(id) !== contributionFingerprint(meta, stamps.get(id)))
    .map(([id]) => id)
    .sort()
}

export function planFoldClaims(input: {
  entries: ReadonlyMap<string, RegistryMeta>
  contributed: ReadonlyMap<string, string>
  stamps?: ReadonlyMap<string, EntryStamps>
  ledger: ReadonlyMap<string, FoldLedgerRow>
  /** id → a WRITABLE head that lists it (adoption). */
  listedIn: ReadonlyMap<string, string>
  currentHeadDocumentId: string | null
  /** Entries the current head holds or the ledger already assigns to it. */
  currentHeadLoad: number
  ceiling: number
}): FoldClaimPlan {
  const claims: FoldClaim[] = []
  const unplaced: string[] = []
  let load = input.currentHeadLoad
  for (const id of changedEntryIds(input.entries, input.contributed, input.stamps)) {
    if (input.ledger.has(id)) continue
    const listed = input.listedIn.get(id)
    if (listed) {
      claims.push({ diagramId: id, headDocumentId: listed })
      continue
    }
    if (input.currentHeadDocumentId && load < input.ceiling) {
      claims.push({ diagramId: id, headDocumentId: input.currentHeadDocumentId })
      load += 1
      continue
    }
    unplaced.push(id)
  }
  return { claims, unplaced, rotationNeeded: unplaced.length > 0 }
}

/** The newest field stamp of a ledger row, its deletion stamp excluded. */
function newestFieldStamp(stamps: FieldStamps): FieldStamp | undefined {
  let newest: FieldStamp | undefined
  for (const [field, stamp] of Object.entries(stamps)) {
    if (field === DELETED_STAMP) continue
    if (compareFieldStamps(stamp, newest) > 0) newest = stamp
  }
  return newest
}

export function planFoldApply(input: {
  entries: ReadonlyMap<string, RegistryMeta>
  contributed: ReadonlyMap<string, string>
  ledger: ReadonlyMap<string, FoldLedgerRow>
  /** headDocumentId → its live entries. A head missing here did not resolve:
   * nothing is planned against it and the pass stays owed. */
  heads: ReadonlyMap<string, ReadonlyMap<string, RegistryMeta>>
  /** This inbox's `editedAt` (absent: every field unstamped, 0). */
  stamps?: ReadonlyMap<string, EntryStamps>
  /** This inbox: the tie-breaker of two equal stamps. */
  sourceDocumentId?: string
  /** The fold's clock (ms), the stamp of an entry its inbox carries NO stamps
   * for at all (a document an older build wrote: no recency to order it by, so
   * it is ordered by arrival, the pre-milestone-C rule). */
  now?: number
}): FoldApplyPlan {
  const plan: FoldApplyPlan = {
    writes: [], deletes: [], records: [], stampUpdates: [], forgets: [], markDeleted: [], undeletes: [], unresolved: false,
  }
  const allStamps = input.stamps ?? new Map<string, EntryStamps>()
  const source = input.sourceDocumentId ?? ''
  const now = input.now ?? Date.now()
  // A STAMPED entry's missing field is 0 (a copied, unchanged field: it never
  // overwrites anyone); an UNSTAMPED entry is stamped with the fold's clock.
  // A client stamp is CLAMPED to the fold's clock: a
  // browser whose clock runs ahead — or a hand-written `editedAt` — must not
  // freeze a field against every later edit. A clock running BEHIND still
  // loses to edits stamped later; that is wall-clock LWW's own limit.
  const stampOf = (id: string, field: string): FieldStamp => {
    const entry = allStamps.get(id)
    return [entry ? Math.min(entry[field] ?? 0, now) : now, source]
  }
  for (const id of changedEntryIds(input.entries, input.contributed, allStamps)) {
    const row = input.ledger.get(id)
    if (!row) continue
    const head = input.heads.get(row.headDocumentId)
    if (!head) {
      plan.unresolved = true
      continue
    }
    const meta = input.entries.get(id)!
    const entryStamps = allStamps.get(id) ?? {}
    const fields = [...new Set([...Object.keys(meta), ...Object.keys(entryStamps)])]
      .filter((field) => field !== DELETED_STAMP && field !== 'id')
      .sort()
    const ledgerStamps: FieldStamps = { ...(row.stamps ?? {}) }
    const next: FieldStamps = { ...ledgerStamps }
    const current = head.get(id)
    if (row.deleted || !current) {
      // Absent from the head: a forwarded deletion, or never written (an
      // intent the crash interrupted, an older build's direct removal). It is
      // (re-)created whole from this inbox — after a forwarded deletion only
      // when this inbox edited it AFTER that deletion (an undo).
      if (row.deleted) {
        const newest = fields.reduce<FieldStamp>((best, field) => (
          compareFieldStamps(stampOf(id, field), best) > 0 ? stampOf(id, field) : best
        ), [0, source])
        if (compareFieldStamps(newest, ledgerStamps[DELETED_STAMP]) <= 0) {
          plan.records.push({ diagramId: id, fingerprint: contributionFingerprint(meta, allStamps.get(id)) })
          continue
        }
        plan.undeletes.push(id)
      }
      for (const field of fields) {
        if (compareFieldStamps(stampOf(id, field), next[field]) > 0) next[field] = stampOf(id, field)
      }
      plan.writes.push({ headDocumentId: row.headDocumentId, diagramId: id, create: true, meta, set: {}, unset: [] })
    } else {
      const set: RegistryMeta = {}
      const unset: string[] = []
      for (const field of fields) {
        const stamp = stampOf(id, field)
        // EQUAL is this inbox's own value, already forwarded (the ledger
        // stamps are recorded only after the head flush, with the
        // acknowledgement): never re-sent, or a head write made outside the
        // ledger — an operator repair, an older build — would be reverted by
        // the inbox's next change to ANOTHER field.
        if (compareFieldStamps(stamp, ledgerStamps[field]) <= 0) continue
        next[field] = stamp
        if (metaFingerprint(meta[field]) === metaFingerprint(current[field])) continue
        if (meta[field] === undefined) unset.push(field)
        else set[field] = meta[field]
      }
      if (Object.keys(set).length || unset.length) {
        plan.writes.push({ headDocumentId: row.headDocumentId, diagramId: id, create: false, meta, set, unset })
      }
    }
    if (metaFingerprint(next) !== metaFingerprint(ledgerStamps)) plan.stampUpdates.push({ diagramId: id, stamps: next })
    plan.records.push({ diagramId: id, fingerprint: contributionFingerprint(meta, allStamps.get(id)) })
  }
  for (const id of [...input.contributed.keys()].sort()) {
    if (input.entries.has(id)) continue
    const row = input.ledger.get(id)
    if (row && !row.deleted) {
      const head = input.heads.get(row.headDocumentId)
      if (!head) {
        plan.unresolved = true
        continue
      }
      // Forwarded only when the deletion is not older than the newest field
      // value the head holds (Marie's later edit outlives Paul's earlier delete).
      // A stamped entry deleted without a `$deleted` stamp was deleted after
      // its own last edit: that edit's time, never 0 (a deletion that could
      // never be forwarded).
      const entry = allStamps.get(id)
      const deletion: FieldStamp = entry && entry[DELETED_STAMP] === undefined
        ? [Math.min(now, Math.max(0, ...Object.values(entry))), source]
        : stampOf(id, DELETED_STAMP)
      const ledgerStamps = row.stamps ?? {}
      if (compareFieldStamps(deletion, newestFieldStamp(ledgerStamps)) >= 0) {
        if (head.has(id)) plan.deletes.push({ headDocumentId: row.headDocumentId, diagramId: id })
        plan.markDeleted.push(id)
        plan.stampUpdates.push({ diagramId: id, stamps: { ...ledgerStamps, [DELETED_STAMP]: deletion } })
      }
    }
    plan.forgets.push(id)
  }
  return plan
}

/**
 * Merge `update` into the Automerge map `target` FIELD BY FIELD, inside a
 * `change`: a plain object recurses (a concurrent put on another
 * key of `objectScopes` survives), anything else is assigned only when it
 * differs. Never replaces `target` itself.
 */
export function mergeFieldsInto(target: Record<string, unknown>, update: RegistryMeta, unset: readonly string[] = []): void {
  for (const [field, value] of Object.entries(update)) {
    if (value === undefined) continue
    const existing = target[field]
    if (isPlainObject(value) && isPlainObject(existing)) {
      const next = value as Record<string, unknown>
      const map = existing as Record<string, unknown>
      for (const key of Object.keys(map)) if (!(key in next)) delete map[key]
      mergeFieldsInto(map, next)
      continue
    }
    if (metaFingerprint(existing) === metaFingerprint(value)) continue
    target[field] = JSON.parse(JSON.stringify(value)) as unknown
  }
  for (const field of unset) if (field in target) delete target[field]
}

function isPlainObject(value: unknown): boolean {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
