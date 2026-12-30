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
 * SERVER-SIDE FORWARDING of the change sets
 * the baseline write fence drops.
 *
 * The fence (`isBaselineDocumentKind`, rbac/docScope.ts) refuses every inbound
 * mutation of a summary workspace's frozen baseline: `object-base`,
 * `connection-base` and the frozen `registry` shards. A classic tab — a build
 * without the flags, one left open across the promotion, one that wrote
 * offline before it — writes exactly there, and before this module its write
 * reached nobody: dropped at the wire, never acknowledged, never replayed.
 *
 * The baseline stays frozen. What changes is that the dropped change set is no
 * longer thrown away:
 *
 *  1. RECORD (sync path, `buildFencedChangeForwarder`): the raw Automerge
 *     changes of a dropped message are stored in `read_model_fenced_changes`
 *     (idempotent by change hash, bounded per document) and the document's
 *     `received_revision` advances. Only for a peer the RBAC write check would
 *     have let write, and never awaited by the socket's FIFO.
 *  2. FORWARD (the projector, on the workspace's tail): a SHADOW of the
 *     document — the server's frozen copy plus every stored change, applied to
 *     a clone that is never stored — says what the writer did; that is
 *     re-expressed through the summary write paths the server already owns:
 *     the current object/connection OVERLAY head for `*-base`, the registry
 *     FOLD for `registry`. `forwarded_revision` records the revision done.
 *
 * Why the server and not the client (the alternative named by the exit, the
 * pushed contract switch): the fence exists for clients that predate the
 * flags; a fix that needs their code cannot reach them, a classic session
 * journals no object intent to replay, and a tab left open would have to be
 * reloaded under the user. The writer's own operations are on the wire, and
 * the server holds the overlay and fold machinery.
 *
 * Deletions of BASELINE entities are NOT forwarded (an object or diagram the
 * frozen baseline holds and the writer removed): they are recorded — an
 * overlay conflict `$fenced-deletion` for objects/connections, a structured
 * log line for the registry — by the rule `forwardHistoricalOverlay` already
 * applies to a retired overlay (a vanished key is not a tombstone: it would
 * turn one bad client into permanent deletions for every user, which is
 * exactly what the fence exists to prevent). An entity the writer CREATED,
 * that the server forwarded, and that the writer then deleted is forwarded
 * both ways: by the fold's own deletion forwarding for the registry, as a
 * ModelMeta tombstone for objects/connections when nobody changed it since
 * (else a `$fenced-deletion` conflict).
 *
 * The stored change sets are a CACHE of what the writer holds, not its only
 * copy: the fence never acknowledges them, so the writer keeps them and its
 * next session resends them. That is why a re-marked workspace drops them
 * (`staticWorkspace.ts`), and why a set that could not be recorded makes the
 * writer reconnect (`buildFencedChangeForwarder`).
 */

import * as A from '@automerge/automerge'
import { decodeSyncMessage } from '@automerge/automerge'
import type { Pool } from 'pg'
import type { Queryable } from './types.js'
import type { WorkspaceKey } from './projector.js'
import { threeWayMergeOverlayEntity } from './overlayHistoryProtocol.js'
import type { OverlayConflictInput } from './overlayHistoryStore.js'
import { DELETED_STAMP, metaFingerprint, type EntryStamps, type RegistryMeta } from './registryFold.js'

/** The baseline kinds whose fenced writes have a forwarding target, and the
 * collection each one carries. `decision-record-base` is not here: no client
 * writes it (the inline ModelMeta map is the editable ADR overlay). */
export const FENCED_FORWARD_COLLECTIONS = {
  'object-base': 'objects',
  'connection-base': 'connections',
  // A base document the static baseline compaction replaced. Still a
  // baseline kind (`isBaselineDocumentKind`: it ends in `-base`), so still
  // fenced, and forwarded like the base it was — against the SERVED value.
  'superseded-object-base': 'objects',
  'superseded-connection-base': 'connections',
  registry: 'diagrams',
} as const
export type ForwardableFencedKind = keyof typeof FENCED_FORWARD_COLLECTIONS

export function isForwardableFencedKind(kind: string): kind is ForwardableFencedKind {
  return Object.prototype.hasOwnProperty.call(FENCED_FORWARD_COLLECTIONS, kind)
}

/** Bounds on what one fenced document may accumulate. A stale client that
 * writes past them is refused loudly (`sync.baseline_fence.forward_capacity`)
 * and its writes stay where they were before this module: dropped. */
export const FENCED_CHANGES_PER_DOCUMENT_CAP = 4_096
export const FENCED_CHANGE_BYTES_PER_DOCUMENT_CAP = 8 * 1024 * 1024
/** Ceiling on concurrent RECORD operations of one process. Past it a dropped
 * message is not recorded (logged): the writer re-sends its changes on its
 * next sync session, which starts from the heads the server acknowledged. */
export const FENCED_RECORD_CONCURRENCY = 32
/** Ceiling on each record transaction's statements. */
export const FENCED_RECORD_STATEMENT_TIMEOUT_MS = 5_000

export interface DecodedFencedChange {
  hash: string
  deps: string[]
  /** The writer's clock, ms (Automerge stores seconds). */
  timeMs: number
  bytes: Uint8Array
}

/** Null: not this change as its writer made it. `decodeChange` does not compare
 * the checksum (the first four bytes of the hash): a damaged body can read as
 * ANOTHER change, which must not be stored. */
function decodeOne(bytes: Uint8Array): DecodedFencedChange | null {
  const decoded = A.decodeChange(bytes)
  if (!decoded.hash || Buffer.from(bytes.subarray(4, 8)).toString('hex') !== decoded.hash.slice(0, 8)) return null
  return { hash: decoded.hash, deps: [...decoded.deps], timeMs: Math.max(0, Number(decoded.time ?? 0)) * 1000, bytes }
}

/** Magic number, checksum, type: what precedes a chunk's length. */
const CHUNK_PREFIX_BYTES = 9
const CHUNK_MAGIC = [0x85, 0x6f, 0x4a, 0x83] as const

/** The Automerge chunks an entry holds, end to end; null when the bytes are
 * not exactly that. Only the framing is read: the decoder checks the rest. */
function chunksOf(entry: Uint8Array): Uint8Array[] | null {
  const chunks: Uint8Array[] = []
  let start = 0
  while (start < entry.byteLength) {
    if (CHUNK_MAGIC.some((byte, index) => entry[start + index] !== byte)) return null
    // The body's length, unsigned LEB128.
    let cursor = start + CHUNK_PREFIX_BYTES
    let length = 0
    for (let scale = 1; ; scale *= 128) {
      const byte = entry[cursor]
      if (byte === undefined || scale > 2 ** 42) return null
      cursor += 1
      length += (byte & 0x7f) * scale
      if (byte < 0x80) break
    }
    const end = cursor + length
    if (end > entry.byteLength) return null
    chunks.push(entry.subarray(start, end))
    start = end
  }
  return chunks
}

export interface DecodedFencedEntries {
  changes: DecodedFencedChange[]
  /** Chunks (or whole entries, when not even the framing reads) that could not
   * be decoded: a write this module does NOT hold. Never ignore it. */
  unreadable: number
}

/**
 * Decode the entries of a sync message's `changes` into single changes.
 *
 * An entry is NOT always one change chunk. Measured on Automerge 3.2.6:
 *  - a whole DOCUMENT chunk, with the full history inside, when the writer
 *    sends most of its document (a baseline with little history);
 *  - SEVERAL change chunks end to end, when it sends two changes or more of a
 *    document with more history. Neither `decodeChange` nor `load` reads that,
 *    and it used to be skipped in silence: two edits made together, or resent
 *    by a new session, were recorded nowhere.
 * What cannot be read is counted, never thrown.
 */
export function decodeFencedEntries(entries: readonly Uint8Array[]): DecodedFencedEntries {
  const out = new Map<string, DecodedFencedChange>()
  let unreadable = 0
  for (const entry of entries) {
    const chunks = chunksOf(entry)
    if (!chunks) {
      unreadable += 1
      continue
    }
    for (const chunk of chunks) {
      try {
        const one = decodeOne(chunk)
        if (one) out.set(one.hash, one)
        else unreadable += 1
        continue
      } catch {
        /* not a change chunk: maybe a document chunk */
      }
      try {
        for (const change of A.getAllChanges(A.load(chunk))) {
          const one = decodeOne(change)
          if (one) out.set(one.hash, one)
          else unreadable += 1
        }
      } catch {
        unreadable += 1
      }
    }
  }
  return { changes: [...out.values()], unreadable }
}

/** The changes alone, for bytes this module wrote itself (its own rows). */
export function decodeFencedChanges(entries: readonly Uint8Array[]): DecodedFencedChange[] {
  return decodeFencedEntries(entries).changes
}

/**
 * The sync message that makes a writer resend EVERYTHING after the server's
 * heads that this session has not sent yet.
 *
 * A new session starts with the server's Bloom filter of what it holds, and a
 * change that is a false positive of it (about 1 %) is not sent. Normally the
 * receiver sees the missing dependency and asks for it. Here the fence drops
 * the message, so the Repo never sees the gap; and the baseline is frozen, so
 * the filter, hence the gap, is the same in every later session. This message
 * is the ordinary one of a session whose shared heads are the server's heads:
 * its filter covers nothing, so it has no false positive.
 */
export function resendRequest(doc: A.Doc<unknown>): Uint8Array | null {
  const state = A.decodeSyncState(A.encodeSyncState({ ...A.initSyncState(), sharedHeads: A.getHeads(doc) }))
  return A.generateSyncMessage(doc, state)[1]
}

/** What a dropped sync/request message carries. A message that cannot be read
 * at all counts as one unreadable entry: the fence drops it as a write. */
export function decodeFencedMessage(data: Uint8Array): DecodedFencedEntries & { heads: string[] } {
  let message: { heads: string[]; changes: Uint8Array[] }
  try {
    message = decodeSyncMessage(data)
  } catch {
    return { changes: [], unreadable: 1, heads: [] }
  }
  return { ...decodeFencedEntries(message.changes), heads: [...message.heads] }
}

export interface FencedShadow<T = unknown> {
  /** The frozen copy with every APPLIED stored change; never stored. */
  doc: A.Doc<T>
  /** The stored changes this shadow contains (a change whose dependencies are
   * not stored yet stays queued inside the clone and is NOT listed). */
  applied: DecodedFencedChange[]
  /** True when some stored change waits for a dependency not stored yet. */
  incomplete: boolean
}

/**
 * The document as the fenced writer sees it: the server's copy plus every
 * stored change. Automerge queues a change whose dependencies are missing, so
 * the shadow is always a causally consistent prefix; the rest is ASKED FOR
 * when the gap is recorded ({@link resendRequest}).
 */
export function buildFencedShadow<T>(baseline: A.Doc<T>, stored: readonly DecodedFencedChange[]): FencedShadow<T> {
  let doc = A.clone(baseline)
  if (stored.length) doc = A.applyChanges(doc, stored.map((change) => change.bytes))[0]
  // `hasHeads` answers for any hash in the document's history, not only its
  // current heads; asked of the clone this function returned (never of an
  // outdated reference).
  const applied = stored.filter((change) => A.hasHeads(doc, [change.hash]))
  return { doc, applied, incomplete: applied.length < stored.length }
}

/** `changes` with every change after the ones it depends on (dependencies
 * outside the set are ignored); ties by hash, so the order is deterministic.
 * Iterative (Kahn): a writer's chain can be thousands of changes long. */
export function causalOrder(changes: readonly DecodedFencedChange[]): DecodedFencedChange[] {
  const byHash = new Map(changes.map((change) => [change.hash, change]))
  const pending = new Map<string, number>()
  const children = new Map<string, string[]>()
  for (const change of byHash.values()) {
    const inside = change.deps.filter((dep) => byHash.has(dep))
    pending.set(change.hash, inside.length)
    for (const dep of inside) (children.get(dep) ?? children.set(dep, []).get(dep)!).push(change.hash)
  }
  const ready = [...byHash.keys()].filter((hash) => pending.get(hash) === 0).sort()
  const out: DecodedFencedChange[] = []
  while (ready.length) {
    const hash = ready.shift()!
    out.push(byHash.get(hash)!)
    for (const child of (children.get(hash) ?? []).sort()) {
      const left = pending.get(child)! - 1
      pending.set(child, left)
      if (left === 0) ready.push(child)
    }
  }
  return out
}

const plain = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)) as T)
const same = (left: unknown, right: unknown) => metaFingerprint(left) === metaFingerprint(right)
const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
)

/** What one change wrote in a registry document: an entry (`field: null`:
 * the whole entry, put or deleted) or one field of it. */
interface RegistryTouch { id: string; field: string | null; deleted: boolean }

/**
 * Per-change touches, MEMOISED by change hash (a forward re-diffed
 * every stored change, measured 11.9 s for 4 000 registry changes on the
 * projector's event loop, on every new record). A change's patch against its
 * own dependencies is a function of the change alone (its hash covers its
 * ancestry), so each change is diffed once per process; the memo is bounded
 * (cleared wholesale past its size — it is a cache).
 */
const REGISTRY_TOUCH_MEMO_ENTRIES = 50_000
const registryTouchMemo = new Map<string, RegistryTouch[]>()
function registryTouches(doc: A.Doc<unknown>, change: DecodedFencedChange): RegistryTouch[] {
  const memo = registryTouchMemo.get(change.hash)
  if (memo) return memo
  let patches: A.Patch[]
  try {
    patches = A.diff(doc, change.deps, [change.hash])
  } catch {
    return []
  }
  const touches: RegistryTouch[] = []
  for (const patch of patches) {
    if (patch.path[0] !== 'diagrams' || patch.path.length < 2) continue
    const id = String(patch.path[1])
    if (patch.path.length === 2) touches.push({ id, field: null, deleted: patch.action === 'del' })
    else touches.push({ id, field: String(patch.path[2]), deleted: false })
  }
  if (registryTouchMemo.size >= REGISTRY_TOUCH_MEMO_ENTRIES) registryTouchMemo.clear()
  registryTouchMemo.set(change.hash, touches)
  return touches
}

/**
 * The writer's RE-EDIT, applied over `current`: every field the
 * writer changed since its own last contribution takes the writer's value —
 * it is the latest edit of that field the server knows of — and every other
 * field keeps the published one. Plain objects recurse; arrays and scalars
 * are atomic. Absence on the writer's side is a removed field.
 */
export function mergeWriterDelta(base: unknown, historical: unknown, current: unknown): unknown {
  if (same(base, historical)) return current
  if (!isRecord(base) || !isRecord(historical) || !isRecord(current)) return plain(historical)
  const out: Record<string, unknown> = { ...current }
  for (const key of new Set([...Object.keys(base), ...Object.keys(historical)])) {
    if (same(base[key], historical[key])) continue
    if (!(key in historical)) {
      delete out[key]
      continue
    }
    out[key] = mergeWriterDelta(base[key], historical[key], current[key])
  }
  return out
}

/**
 * Write `after` into `target[entityId]` FIELD BY FIELD against `before` (the
 * value the plan was made from), inside a `change`. Replacing the
 * entity's map orphaned another writer's concurrent op on any of its other
 * fields (measured: Marie's in-flight rename lost); only the fields the
 * forward changes are written, so a concurrent edit of another field
 * survives the merge. An entity absent from the head is written whole.
 */
export function applyEntityDelta(
  target: Record<string, unknown>,
  entityId: string,
  before: unknown,
  after: unknown,
): void {
  const existing = target[entityId]
  if (!isRecord(existing) || !isRecord(after)) {
    target[entityId] = plain(after)
    return
  }
  applyRecordDelta(existing, isRecord(before) ? before : {}, after)
}

function applyRecordDelta(target: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>): void {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    // Not changed by the forward: whatever the head holds now (another
    // writer's concurrent edit included) stays.
    if (same(before[key], after[key])) continue
    if (!(key in after)) {
      if (key in target) delete target[key]
      continue
    }
    if (isRecord(after[key]) && isRecord(target[key]) && isRecord(before[key])) {
      applyRecordDelta(target[key] as Record<string, unknown>, before[key] as Record<string, unknown>, after[key] as Record<string, unknown>)
      continue
    }
    if (!same(target[key], after[key])) target[key] = plain(after[key])
  }
}

/**
 * REGISTRY: the fenced writer's contribution, as a registry INBOX the fold
 * can take (`foldRegistryInboxNow`): `{ diagrams, editedAt }`.
 *
 * Only ids the frozen baseline does NOT hold — the diagrams the writer
 * created. A baseline diagram's rename or composition reaches the server
 * through its DiagramDoc (`diagram` is not fenced), and copying its registry
 * meta into the head would make a second registry entry for it.
 *
 * `editedAt` is exact per field: each applied change's own patch
 * (`A.diff(shadow, change.deps, [change.hash])`) says which entry and field it
 * wrote, stamped with that change's clock. A field the writer never wrote is
 * unstamped (0: it never overwrites anyone — the milestone C rule), and
 * a deletion carries `$deleted`.
 */
export function fencedRegistrySource(
  baseline: A.Doc<{ diagrams?: Record<string, unknown> }>,
  shadow: FencedShadow<{ diagrams?: Record<string, unknown> }>,
): { diagrams: Record<string, RegistryMeta>; editedAt: Record<string, EntryStamps> } {
  const baselineIds = new Set(Object.keys(baseline.diagrams ?? {}))
  const editedAt: Record<string, EntryStamps> = {}
  const stamp = (id: string, field: string, at: number) => {
    if (!editedAt[id]) editedAt[id] = {}
    const entry = editedAt[id]
    entry[field] = Math.max(entry[field] ?? 0, at)
  }
  const finalDiagrams = (shadow.doc.diagrams ?? {}) as Record<string, unknown>
  // Automerge's change clock has SECOND resolution: a creation and its rename
  // in the same second would carry equal stamps, and the fold never re-sends
  // an equal stamp (measured, the sync-loop test: the rename was dropped). So
  // each change is stamped max(its clock, every dependency's stamp + 1) in
  // causal order — strictly increasing along the writer's own history,
  // deterministic for a given change set, and never ahead of the writer's
  // clock by more than its chain length in milliseconds.
  const ordered = causalOrder(shadow.applied)
  const stampOf = new Map<string, number>()
  for (const change of ordered) {
    const floor = Math.max(0, ...change.deps.map((dep) => (stampOf.has(dep) ? stampOf.get(dep)! + 1 : 0)))
    stampOf.set(change.hash, Math.max(change.timeMs, floor))
  }
  for (const change of ordered) {
    const at = stampOf.get(change.hash)!
    for (const touch of registryTouches(shadow.doc, change)) {
      if (baselineIds.has(touch.id)) continue
      if (touch.field === null) {
        if (touch.deleted) {
          stamp(touch.id, DELETED_STAMP, at)
          continue
        }
        // The whole entry was put: every field it holds now was written here
        // (a later change to one field raises that field alone).
        const meta = finalDiagrams[touch.id]
        if (meta && typeof meta === 'object') {
          for (const field of Object.keys(meta as Record<string, unknown>)) if (field !== 'id') stamp(touch.id, field, at)
        }
        continue
      }
      stamp(touch.id, touch.field, at)
    }
  }
  const diagrams: Record<string, RegistryMeta> = {}
  for (const [id, meta] of Object.entries(finalDiagrams)) {
    if (baselineIds.has(id) || !meta || typeof meta !== 'object') continue
    diagrams[id] = plain(meta as RegistryMeta)
  }
  // Stamps only for ids still live or deleted by this writer; an entry the
  // writer created and deleted keeps its `$deleted` (the fold forwards it).
  return { diagrams, editedAt }
}

/** The registry ids a fenced writer removed from the FROZEN baseline: not
 * forwarded (module header), reported. */
export function fencedBaselineDeletions(
  baseline: A.Doc<Record<string, unknown>>,
  shadow: A.Doc<Record<string, unknown>>,
  collection: 'objects' | 'connections' | 'diagrams',
): string[] {
  const before = (baseline[collection] ?? {}) as Record<string, unknown>
  const after = (shadow[collection] ?? {}) as Record<string, unknown>
  return Object.keys(before).filter((id) => !(id in after)).sort()
}

export interface FencedCollectionPlan<V> {
  /** Entity → the value to write into the CURRENT overlay head, and the value
   * the plan was made from (`before`): the head is written field by field
   * against it (`applyEntityDelta`). */
  upserts: Map<string, { value: V; before: V | undefined }>
  /** Entities to TOMBSTONE (ModelMeta): the writer's own creations, forwarded
   * before, that it deleted and nobody changed since. */
  deletions: string[]
  conflicts: OverlayConflictInput[]
  /** What the writer has now contributed per entity (null: its deletion),
   * recorded only after the head is flushed. */
  records: Array<{ entityId: string; value: V | null }>
}

/**
 * OBJECTS / CONNECTIONS: what to write into the current overlay head.
 *
 * EDGE-triggered per entity on `contributed` (what this fenced document last
 * forwarded): an entity is considered only when the writer's value differs
 * from its own last contribution (or, the first time, from the frozen
 * baseline). So a re-offer of the same change set, or a later sync of an
 * unchanged document, never reverts a newer edit.
 *
 * FIRST contact (nothing contributed yet: the writer's edits may be old — made
 * offline before the promotion): three-way — base = the baseline, historical
 * = the writer's value, current = the effective value (the overlay chain,
 * else the baseline) — the `threeWayMergeOverlayEntity` the retired-overlay
 * forwarding uses: a field only the writer changed is forwarded, one another
 * writer changed since is a reported conflict that keeps the published value.
 *
 * A RE-EDIT (contributed before): the writer changed these fields AFTER the
 * server last forwarded it, so its value is the latest the server knows of
 * and is applied (`mergeWriterDelta` — otherwise a classic tab
 * could never win back a field once a summary user had touched it).
 *
 * Never forwarded: a ModelMeta tombstone's id (the deletion stands), and the
 * deletion of a BASELINE entity, or of an entity another writer changed since
 * (reported `$fenced-deletion`, module header). The deletion of the writer's
 * OWN creation, forwarded before and unchanged since, is forwarded as a
 * tombstone (it was resurrected for everyone).
 */
export function planFencedCollectionForward<V>(input: {
  baseline: Readonly<Record<string, V>>
  shadow: Readonly<Record<string, V>>
  contributed: ReadonlyMap<string, V | null>
  current: (entityId: string) => V | undefined
  tombstones: ReadonlySet<string>
}): FencedCollectionPlan<V> {
  const plan: FencedCollectionPlan<V> = { upserts: new Map(), deletions: [], conflicts: [], records: [] }
  const ids = new Set([...Object.keys(input.shadow), ...Object.keys(input.baseline), ...input.contributed.keys()])
  for (const entityId of [...ids].sort()) {
    const reEdit = input.contributed.has(entityId)
    const previous = reEdit
      ? input.contributed.get(entityId) ?? undefined
      : input.baseline[entityId]
    const historical = input.shadow[entityId]
    if (same(previous, historical)) continue
    if (input.tombstones.has(entityId)) {
      plan.records.push({ entityId, value: historical === undefined ? null : plain(historical) })
      continue
    }
    const current = input.current(entityId)
    if (historical === undefined) {
      if (reEdit && previous !== undefined && input.baseline[entityId] === undefined && same(current, previous)) {
        plan.deletions.push(entityId)
        plan.records.push({ entityId, value: null })
        continue
      }
      plan.conflicts.push({
        entityId,
        conflictPaths: ['$fenced-deletion'],
        baseValue: previous,
        historicalValue: undefined,
        currentValue: current,
        forwardedValue: undefined,
      })
      plan.records.push({ entityId, value: null })
      continue
    }
    const merged = reEdit && previous !== undefined
      ? { value: mergeWriterDelta(previous, historical, current) as V, conflicts: [] as string[] }
      : threeWayMergeOverlayEntity<V>(previous, historical, current)
    if (merged.value !== undefined && !same(merged.value, current)) {
      plan.upserts.set(entityId, { value: plain(merged.value), before: current === undefined ? undefined : plain(current) })
    }
    if (merged.conflicts.length) {
      plan.conflicts.push({
        entityId,
        conflictPaths: merged.conflicts,
        baseValue: previous,
        historicalValue: historical,
        currentValue: current,
        forwardedValue: merged.value,
      })
    }
    plan.records.push({ entityId, value: plain(historical) })
  }
  return plan
}

// ── SQL ────────────────────────────────────────────────────────────────────

export interface FencedDocumentRow extends WorkspaceKey {
  documentId: string
  kind: ForwardableFencedKind
  receivedRevision: number
  forwardedRevision: number
}

export type RecordOutcome =
  | { status: 'not-static' }
  // The document was static at the first read and is not any more inside the
  // transaction (reaped, re-marked): nothing recorded, and the caller makes the
  // writer reconnect so its next session is judged afresh (never silent).
  | { status: 'gone'; key: WorkspaceKey }
  | { status: 'ambiguous'; workspaces: number }
  | { status: 'not-forwardable'; key: WorkspaceKey; kind: string }
  | { status: 'capacity'; key: WorkspaceKey; kind: ForwardableFencedKind }
  // `missing`: dependencies of the changes offered that are neither among them
  // nor stored. The baseline's own changes are in it: the caller filters them.
  | { status: 'recorded'; key: WorkspaceKey; kind: ForwardableFencedKind; inserted: number; missing: string[] }

/**
 * Store a dropped message's changes for the static document it targets.
 * One transaction, statement-bounded; the document row is locked so two
 * sockets of one document never both pass the capacity check. Idempotent by
 * change hash: a re-sent change inserts nothing and moves no revision.
 */
export async function recordFencedChanges(
  pool: Pool,
  documentId: string,
  changes: readonly DecodedFencedChange[],
): Promise<RecordOutcome> {
  if (!changes.length) return { status: 'not-static' }
  const { rows } = await pool.query<{ landscape_id: string; version_id: string; kind: string }>(
    `SELECT document.landscape_id, document.version_id, document.kind
       FROM read_model_static_documents document
       JOIN read_model_static_workspaces workspace
         ON workspace.landscape_id = document.landscape_id
        AND workspace.version_id = document.version_id
      WHERE document.document_id = $1`,
    [documentId],
  )
  if (!rows.length) return { status: 'not-static' }
  if (rows.length > 1) return { status: 'ambiguous', workspaces: rows.length }
  const key = { landscapeId: rows[0].landscape_id, versionId: rows[0].version_id }
  const kind = rows[0].kind
  if (!isForwardableFencedKind(kind)) return { status: 'not-forwardable', key, kind }
  const client = await pool.connect()
  let released = false
  try {
    await client.query('BEGIN')
    await client.query(`SET LOCAL statement_timeout = ${FENCED_RECORD_STATEMENT_TIMEOUT_MS}`)
    await client.query(
      `INSERT INTO read_model_fenced_documents (landscape_id, version_id, document_id, kind)
       VALUES ($1, $2, $3, $4) ON CONFLICT (landscape_id, version_id, document_id) DO NOTHING`,
      [key.landscapeId, key.versionId, documentId, kind],
    )
    const { rows: fencedRow } = await client.query(
      `SELECT 1 FROM read_model_fenced_documents
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3 FOR UPDATE`,
      [key.landscapeId, key.versionId, documentId],
    )
    // the static-plane ageing work step 5 (correctness and architect lenses, B1): the allow-list
    // row read above was read OUTSIDE this transaction. The static reaper may
    // have taken the document since (`staticPlaneReaper.ts`, `reapPage`):
    // re-read it here, KEY SHARE, AFTER the fenced row. One order on every
    // path that takes both — fenced row, then allow-list row (the reap page,
    // and a re-mark's deletes in `staticWorkspace.ts`) — so no lock cycle.
    // Gone: nothing is recorded for a document no projector will forward;
    // `gone` makes the writer reconnect, where the first read finds it unlisted.
    const { rows: listed } = await client.query(
      `SELECT 1 FROM read_model_static_documents
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3 FOR KEY SHARE`,
      [key.landscapeId, key.versionId, documentId],
    )
    // Also gone: the fenced row itself (a re-mark deleted it between the
    // INSERT and the lock). Recording changes without it would orphan them
    // (correctness lens, step 5 r2, note 2).
    if (!listed.length || !fencedRow.length) {
      await client.query('ROLLBACK')
      return { status: 'gone', key }
    }
    const { rows: held } = await client.query<{ count: string; bytes: string | null }>(
      `SELECT count(*)::text AS count, sum(octet_length(change))::text AS bytes FROM read_model_fenced_changes
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [key.landscapeId, key.versionId, documentId],
    )
    const offered = new Set(changes.map((change) => change.hash))
    const outside = [...new Set(changes.flatMap((change) => change.deps))].filter((dep) => !offered.has(dep))
    const { rows: known } = await client.query<{ change_hash: string }>(
      `SELECT change_hash FROM read_model_fenced_changes
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3 AND change_hash = ANY($4::text[])`,
      [key.landscapeId, key.versionId, documentId, [...offered, ...outside]],
    )
    const knownHashes = new Set(known.map((row) => row.change_hash))
    const missing = outside.filter((dep) => !knownHashes.has(dep))
    const fresh = [...new Map(changes.filter((change) => !knownHashes.has(change.hash)).map((change) => [change.hash, change])).values()]
    if (!fresh.length) {
      await client.query('COMMIT')
      return { status: 'recorded', key, kind, inserted: 0, missing }
    }
    const count = Number(held[0]?.count ?? 0) + fresh.length
    const bytes = Number(held[0]?.bytes ?? 0) + fresh.reduce((sum, change) => sum + change.bytes.byteLength, 0)
    if (count > FENCED_CHANGES_PER_DOCUMENT_CAP || bytes > FENCED_CHANGE_BYTES_PER_DOCUMENT_CAP) {
      await client.query('ROLLBACK')
      return { status: 'capacity', key, kind }
    }
    for (const change of fresh) {
      await client.query(
        `INSERT INTO read_model_fenced_changes (landscape_id, version_id, document_id, change_hash, change)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [key.landscapeId, key.versionId, documentId, change.hash, Buffer.from(change.bytes)],
      )
    }
    await client.query(
      `UPDATE read_model_fenced_documents SET received_revision = received_revision + 1, received_at = now()
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [key.landscapeId, key.versionId, documentId],
    )
    await client.query('COMMIT')
    return { status: 'recorded', key, kind, inserted: fresh.length, missing }
  } catch (error) {
    // A connection whose ROLLBACK fails is not handed back to the pool.
    const rolledBack = await client.query('ROLLBACK').then(() => true, () => false)
    released = true
    client.release(rolledBack ? undefined : (error as Error))
    throw error
  } finally {
    if (!released) client.release()
  }
}

/** Which of these changes are not stored for the document. */
export async function notStored(
  db: { query<T extends Record<string, unknown>>(text: string, params: unknown[]): Promise<{ rows: T[] }> }, key: WorkspaceKey, documentId: string, hashes: readonly string[],
): Promise<string[]> {
  const { rows } = await db.query<{ change_hash: string }>(
    `SELECT change_hash FROM read_model_fenced_changes
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3 AND change_hash = ANY($4::text[])`,
    [key.landscapeId, key.versionId, documentId, [...hashes]],
  )
  const stored = new Set(rows.map((row) => row.change_hash))
  return hashes.filter((hash) => !stored.has(hash))
}

export async function readFencedDocument(
  db: Queryable,
  key: WorkspaceKey,
  documentId: string,
): Promise<{ row: FencedDocumentRow; changes: DecodedFencedChange[] } | null> {
  const { rows } = await db.query<{ kind: string; received_revision: string; forwarded_revision: string }>(
    `SELECT kind, received_revision::text, forwarded_revision::text FROM read_model_fenced_documents
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
    [key.landscapeId, key.versionId, documentId],
  )
  if (!rows[0] || !isForwardableFencedKind(rows[0].kind)) return null
  const { rows: stored } = await db.query<{ change: Buffer }>(
    `SELECT change FROM read_model_fenced_changes
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3
      ORDER BY received_at, change_hash`,
    [key.landscapeId, key.versionId, documentId],
  )
  return {
    row: {
      ...key,
      documentId,
      kind: rows[0].kind,
      receivedRevision: Number(rows[0].received_revision),
      forwardedRevision: Number(rows[0].forwarded_revision),
    },
    changes: decodeFencedChanges(stored.map((row) => new Uint8Array(row.change))),
  }
}

export async function readFencedContributions<V>(
  db: Queryable,
  key: WorkspaceKey,
  documentId: string,
): Promise<Map<string, V | null>> {
  const { rows } = await db.query<{ entity_id: string; value: V | null }>(
    `SELECT entity_id, value FROM read_model_fenced_forward_sources
      WHERE landscape_id = $1 AND version_id = $2 AND source_document_id = $3`,
    [key.landscapeId, key.versionId, documentId],
  )
  return new Map(rows.map((row) => [row.entity_id, row.value ?? null]))
}

/** Inside the fenced transaction that follows the head flush. */
export async function recordFencedContributions<V>(
  tx: Queryable,
  key: WorkspaceKey,
  documentId: string,
  records: ReadonlyArray<{ entityId: string; value: V | null }>,
): Promise<void> {
  if (!records.length) return
  await tx.query(
    `INSERT INTO read_model_fenced_forward_sources (landscape_id, version_id, source_document_id, entity_id, value)
     SELECT $1, $2, $3, item."entityId", item.value
       FROM jsonb_to_recordset($4::jsonb) AS item("entityId" text, value jsonb)
     ON CONFLICT (landscape_id, version_id, source_document_id, entity_id) DO UPDATE SET value = EXCLUDED.value`,
    [key.landscapeId, key.versionId, documentId, JSON.stringify(records)],
  )
}

export async function markFencedForwarded(
  tx: Queryable,
  key: WorkspaceKey,
  documentId: string,
  revision: number,
): Promise<void> {
  await tx.query(
    `UPDATE read_model_fenced_documents
        SET forwarded_revision = GREATEST(forwarded_revision, $4), forwarded_at = now()
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
    [key.landscapeId, key.versionId, documentId, revision],
  )
}

/** Documents with recorded changes not forwarded yet (the recovery tick), of
 * the given workspaces only (an unfiltered, oldest-first page was
 * filled for ever by rows this cell can never forward — another cell's, a
 * demoted workspace's — and starved its own). */
export async function readOwedFencedDocuments(
  db: Queryable,
  workspaces: readonly WorkspaceKey[],
  limit = 1_000,
): Promise<Array<WorkspaceKey & { documentId: string }>> {
  if (!workspaces.length) return []
  const { rows } = await db.query<{ landscape_id: string; version_id: string; document_id: string }>(
    `SELECT document.landscape_id, document.version_id, document.document_id
       FROM read_model_fenced_documents document
       JOIN unnest($1::text[], $2::text[]) AS owned(landscape_id, version_id)
         ON owned.landscape_id = document.landscape_id AND owned.version_id = document.version_id
      WHERE document.forwarded_revision < document.received_revision
      ORDER BY document.received_at LIMIT $3`,
    [workspaces.map((key) => key.landscapeId), workspaces.map((key) => key.versionId), limit],
  )
  return rows.map((row) => ({ landscapeId: row.landscape_id, versionId: row.version_id, documentId: row.document_id }))
}

// ── The sync-path half ─────────────────────────────────────────────────────

export interface FencedMessage {
  peerId: string
  documentId: string
  data?: Uint8Array
}

/** A dropped message larger than this is refused unread (logged): decoding a
 * document chunk is synchronous wasm work on the sync server's event loop
 * (measured: 2.6 s for a 458 KB chunk of 12 000 objects). A base
 * shard holds at most `MODEL_SHARD_SIZE` entities; its whole history is far
 * below this. */
export const FENCED_MESSAGE_BYTES_CAP = 2 * 1024 * 1024
/** Attempts of one record before the writer is made to reconnect. */
export const FENCED_RECORD_ATTEMPTS = 3

/**
 * The sink the baseline fence hands each DROPPED message to. Synchronous for
 * its caller (the gate's FIFO never waits on it); the work runs detached.
 *
 * Order: the size bound and the concurrency bound, then the RBAC
 * verdict — only then is anything decoded, on a later turn of the event loop.
 * A peer that may not write costs one cached permission lookup.
 *
 * NOT RECORDING IS NEVER SILENT LOSS. The fence acknowledges
 * nothing, so the writer's sync state counts these changes as SENT and never
 * offers them again in this session; every later change depends on them. A
 * set that could not be recorded (the concurrency bound, a fault of the
 * permission lookup, a record that failed {@link FENCED_RECORD_ATTEMPTS}
 * times) therefore makes the writer RECONNECT (`onUnrecorded`, production:
 * the socket closed with 1013): a new session resends everything after the
 * heads the server acknowledged, but for what the server's filter hides (the
 * gap below). The size and per-document
 * bounds refuse PERMANENTLY instead (a reconnect would loop): logged, and the
 * write stays where it was before this module, unacknowledged. What cannot be
 * decoded makes the writer reconnect too, at most once a minute for one writer
 * and document (the same bytes may come back); in between it is logged, and
 * offered again when the client starts its sync over on its own.
 *
 * A set recorded with a GAP (a dependency, or a head the writer announces with
 * it, neither stored nor in the server's copy) makes the server ask the writer for the rest (`requestResend`), in the
 * same session, also when the set itself was already stored: a gap left by an
 * earlier session, or by a build that never asked, is closed the same way.
 */
export function buildFencedChangeForwarder(options: {
  pool: Pool
  /** May this peer write this document? (RBAC, the verdict the write gate
   * behind the fence would have given.) A refusal records nothing. */
  authorize: (peerId: string, documentId: string) => Promise<boolean>
  /** Told after changes were recorded, to schedule the forward. */
  onRecorded: (key: WorkspaceKey, documentId: string) => void
  /** Told when a set could not be recorded for a transient reason: the writer
   * must start a new sync session (it resends what it holds after the server's heads). */
  onUnrecorded?: (peerId: string, documentId: string, reason: string) => void
  /** The server's resident copy of the document, when it has one: a change
   * it already holds (the baseline's own history, which a document chunk
   * carries whole) is not stored. Absent: everything decoded is offered to
   * the record, which dedupes by hash and is bounded per document. */
  serverDoc?: (documentId: string) => A.Doc<unknown> | undefined
  /** The server's copy, loaded when it is not resident: only to tell a gap from
   * a dependency on the baseline itself. After the record, off its slot. */
  loadServerDoc?: (documentId: string) => Promise<A.Doc<unknown> | undefined>
  /** Send this writer {@link resendRequest} of `doc`. False: not sent (its
   * socket is closing), and its next session closes the gap. */
  requestResend?: (peerId: string, documentId: string, doc: A.Doc<unknown>) => boolean
  log?: (line: Record<string, unknown>) => void
  /** Injectable for tests: the pause before a record is retried. */
  retryDelayMs?: number
}): (message: FencedMessage) => void {
  const log = options.log ?? ((line) => console.warn(JSON.stringify(line)))
  const retryDelayMs = options.retryDelayMs ?? 250
  let inFlight = 0
  /** The records under way, per writer and document. */
  const underWay = new Map<string, Set<Promise<void>>>()
  const loggedAt = new Map<string, number>()
  const throttled = (key: string): boolean => {
    const now = Date.now()
    if (now - (loggedAt.get(key) ?? 0) < 60_000) return false
    if (loggedAt.size > 1_000) loggedAt.clear()
    loggedAt.set(key, now)
    return true
  }
  /** Apart from the log's throttle, whose map is cleared when it is full: that
   * would allow a reconnect too many. */
  const reconnectedAt = new Map<string, number>()
  const mayReconnect = (writer: string): boolean => {
    const now = Date.now()
    if (reconnectedAt.size > 1_000) for (const [key, at] of reconnectedAt) if (now - at >= 60_000) reconnectedAt.delete(key)
    if (now - (reconnectedAt.get(writer) ?? 0) < 60_000) return false
    reconnectedAt.set(writer, now)
    return true
  }
  const unrecorded = (message: FencedMessage, reason: string, extra: Record<string, unknown> = {}, reconnect = true) => {
    log({ event: 'sync.baseline_fence.forward_unrecorded', documentId: message.documentId, peerId: message.peerId, reason, ...extra })
    if (!reconnect) return
    try {
      options.onUnrecorded?.(message.peerId, message.documentId, reason)
    } catch (error) {
      log({ event: 'sync.baseline_fence.forward_reconnect_failed', documentId: message.documentId, error: String((error as Error)?.message ?? error) })
    }
  }
  const serverCopy = async (documentId: string): Promise<A.Doc<unknown> | undefined> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return options.serverDoc?.(documentId) ?? await options.loadServerDoc?.(documentId)
      } catch (error) {
        // Tried again here: a later edit depends on the set just stored, not
        // on what it lacks, so nothing else asks before the next session.
        if (attempt >= FENCED_RECORD_ATTEMPTS) throw error
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
      }
    }
  }
  /** Never throws: the set IS recorded, so no fault here may reconnect. */
  const closeGap = async (
    key: WorkspaceKey, message: FencedMessage, dependencies: readonly string[], earlier: ReadonlyArray<Promise<void>>,
  ): Promise<void> => {
    const beyond = (doc: A.Doc<unknown> | undefined, hashes: readonly string[]) => (
      doc ? hashes.filter((hash) => !A.hasHeads(doc, [hash])) : hashes
    )
    try {
      let missing = beyond(options.serverDoc?.(message.documentId), dependencies)
      if (!missing.length) return
      // Messages of one writer are recorded concurrently, and a change is sent
      // after its dependencies: those may still be on their way to the store.
      await Promise.all(earlier)
      missing = await notStored(options.pool, key, message.documentId, missing)
      if (!missing.length) return
      const doc = await serverCopy(message.documentId)
      missing = beyond(doc, missing)
      if (!missing.length) return
      const sent = doc ? (options.requestResend?.(message.peerId, message.documentId, doc) ?? false) : false
      if (!throttled(`gap/${sent}/${message.peerId}/${message.documentId}`)) return
      log({
        event: 'sync.baseline_fence.forward_gap', documentId: message.documentId, peerId: message.peerId,
        missing: missing.length, serverCopy: Boolean(doc), resendRequested: sent,
      })
    } catch (error) {
      if (!throttled(`gap-fault/${message.documentId}`)) return
      log({
        event: 'sync.baseline_fence.forward_gap_failed', documentId: message.documentId, peerId: message.peerId,
        error: String((error as Error)?.message ?? error),
      })
    }
  }
  return (message) => {
    const { data } = message
    const size = data?.byteLength ?? 0
    if (!data || !size) return
    if (size > FENCED_MESSAGE_BYTES_CAP) {
      if (throttled(`too-large/${message.documentId}`)) {
        log({ event: 'sync.baseline_fence.forward_too_large', documentId: message.documentId, peerId: message.peerId, bytes: size })
      }
      return
    }
    if (inFlight >= FENCED_RECORD_CONCURRENCY) {
      unrecorded(message, 'busy', { inFlight })
      return
    }
    inFlight += 1
    const writer = `${message.peerId}/${message.documentId}`
    const records = underWay.get(writer) ?? new Set()
    const earlier = [...records]
    // Never rejects: every fault inside is handled there.
    const record = (async () => {
      try {
        let allowed: boolean
        try {
          allowed = await options.authorize(message.peerId, message.documentId)
        } catch (error) {
          unrecorded(message, 'authorize-fault', { error: String((error as Error)?.message ?? error) })
          return
        }
        if (!allowed) {
          if (throttled(`unauthorized/${message.peerId}/${message.documentId}`)) {
            log({ event: 'sync.baseline_fence.forward_refused', documentId: message.documentId, peerId: message.peerId })
          }
          return
        }
        // The decode on a later turn, never inside the gate's synchronous call.
        await new Promise<void>((resolve) => setImmediate(resolve))
        const decoded = decodeFencedMessage(data)
        if (decoded.unreadable) {
          const reconnect = mayReconnect(writer)
          unrecorded(message, 'unreadable', { unreadable: decoded.unreadable, read: decoded.changes.length, bytes: size, reconnect }, reconnect)
        }
        let changes = decoded.changes
        let resident: A.Doc<unknown> | undefined
        try {
          resident = options.serverDoc?.(message.documentId)
        } catch {
          resident = undefined
        }
        if (resident) {
          const held = resident
          changes = changes.filter((change) => !A.hasHeads(held, [change.hash]))
        }
        if (!changes.length) return
        let outcome: RecordOutcome | null = null
        let lastError: unknown = null
        for (let attempt = 0; attempt < FENCED_RECORD_ATTEMPTS && !outcome; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs * 2 ** (attempt - 1)))
          try {
            outcome = await recordFencedChanges(options.pool, message.documentId, changes)
          } catch (error) {
            lastError = error
          }
        }
        if (!outcome) {
          unrecorded(message, 'record-fault', { error: String((lastError as Error)?.message ?? lastError) })
          return
        }
        if (outcome.status === 'gone') {
          unrecorded(message, 'gone')
          return
        }
        if (outcome.status === 'recorded') {
          // Detached, before the forward is scheduled: a throw there is a
          // fault of its own, and the gap must be asked for all the same.
          const sentNow = new Set(decoded.changes.map((change) => change.hash))
          const announced = decoded.heads.filter((hash) => !sentNow.has(hash))
          const wanted = [...new Set([...outcome.missing, ...announced])]
          if (wanted.length) void closeGap(outcome.key, message, wanted, earlier)
          if (outcome.inserted > 0) options.onRecorded(outcome.key, message.documentId)
          return
        }
        // `not-static` here: the fence dropped this write (its cached verdict
        // said fenced), and the database no longer lists the document (a
        // re-mark, or its workspace left the static plane — a demotion; a
        // reaped document once the superseded-base retirement allows base reaping, the base-reaping hold).
        // Nothing is recorded or forwarded. Logged server-side, throttled; the
        // writer is NOT reconnected (the superseded-base retirement must change that before any
        // reaped document can reach this branch).
        if (outcome.status === 'not-static') {
          if (throttled(`not-static/${message.documentId}`)) {
            log({ event: 'sync.baseline_fence.forward_unlisted', documentId: message.documentId, peerId: message.peerId, changes: changes.length })
          }
          return
        }
        if (throttled(`${outcome.status}/${message.documentId}`)) {
          log({ event: `sync.baseline_fence.forward_${outcome.status.replace('-', '_')}`, documentId: message.documentId, ...outcome })
        }
      } catch (error) {
        unrecorded(message, 'fault', { error: String((error as Error)?.message ?? error) })
      } finally {
        inFlight -= 1
      }
    })()
    records.add(record)
    underWay.set(writer, records)
    void record.finally(() => {
      records.delete(record)
      if (!records.size && underWay.get(writer) === records) underWay.delete(writer)
    })
  }
}
