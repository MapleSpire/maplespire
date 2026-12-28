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

import {
  Counter, ImmutableString, decodeChange, getAllChanges, getBackend, getChangesSince, getObjectId, hasHeads, isCounter, view,
} from '@automerge/automerge'
import type { DecodedChange, Doc, Heads } from '@automerge/automerge'
import { DUPLICATE_JOURNAL } from './modelEpochOverrides.js'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

/**
 * the large-workspace read-model work (whether model epochs are enabled or not): the edits an overlay
 * compaction's CLEAR erased, found and written again by the SERVER.
 *
 * The compaction folds an overlay entry into a base shard, then deletes the
 * entry (`compaction.ts`, the conditional clear, change message
 * `maplespire:overlay-compaction-clear`). An edit made OFFLINE inside that
 * entry before the clear and received after it is an update inside a map the
 * clear deleted: Automerge keeps the delete, and the edit is named by nothing
 * — the base holds the folded older value. The browser that made the edit
 * rescues it when it sees the clear (`src/lib/automerge/overlayClearRescue.ts`);
 * a browser that never comes back, or closes before, cannot. The server holds
 * both changes once she syncs, so each pass looks for them here.
 *
 * Per overlay segment: the changes received since the last scan (all of them
 * the first time) that write inside an object the document no longer holds.
 * Such an object is an entry map (or a map inside one) that a change
 * DELETED; only a delete carrying the clear's message counts — a colleague's
 * explicit delete is a delete. For each such entry, `seen` is the entry as
 * the clear saw it (the document at its deps) and `mine` the entry with the
 * late changes on top (the document at the clear's deps plus them): the
 * fields where they differ are the edits the clear never saw.
 */
export const OVERLAY_CLEAR_MESSAGE = 'maplespire:overlay-compaction-clear'
/** The message of the change that writes a rematerialized field back. */
export const OVERLAY_REMATERIALIZE_MESSAGE = 'maplespire:overlay-clear-rematerialize'

export interface ClearedEntryEdit {
  collection: string
  id: string
  /** The entry with the late changes on top (a document value). */
  mine: unknown
  /** The entry as the clear saw it (a document value). */
  seen: unknown
  /** The entry with only the late changes an EARLIER scan read on top —
   * what an earlier pass may have written back already (absent: none). A
   * field still holding it is this server's own write, not a later one. */
  previous?: unknown
  /** The late changes read by THIS scan, by hash: the grace period runs from
   * when a pass first saw each of them (never from the
   * author's clock, which a device can set anywhere). */
  changes: string[]
  /** The actor that WROTE the value `mine` holds at `path` (relative to the
   * entity): the op id of the winning value, read at `mine`'s heads
   * (`getAll`). Not "the actors of the changes": the batch can also carry the
   * dismissed change itself. Empty when nothing is there. the owner decision's author check
   * (`declineVerdict`). */
  writersAt?: (path: ReadonlyArray<string | number>) => string[]
}

/** Work counted by one scan (for the per-pass history cap). */
export interface ScanStats {
  /** Changes decoded. */
  decoded: number
}

/** How many changes are decoded, or ops walked, between two points where a
 * yielding caller gives the event loop back. */
const SCAN_STEP = 256

const MAKE = new Set(['makeMap', 'makeList', 'makeText', 'makeTable'])

/** Every object id the document holds now — text objects included: a string
 * field is a text object in Automerge 3, and an ordinary rename writes
 * inside it. */
export function liveObjects(doc: Doc<unknown>): Set<string> {
  const out = new Set<string>(['_root'])
  const walk = (value: unknown): void => {
    if (!value || typeof value !== 'object' || value instanceof ImmutableString || value instanceof Date
      || value instanceof Uint8Array || isCounter(value)) return
    const id = getObjectId(value)
    if (id) out.add(id)
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (typeof child === 'string') {
        const text = getObjectId(value, Array.isArray(value) ? Number(key) : key)
        if (text) out.add(text)
      } else walk(child)
    }
  }
  walk(doc)
  return out
}

type Entry = { collection: string; id: string; entry: string }

/**
 * The entries of `collections` whose late edits the clear erased, in the
 * changes after `since` (every change when `since` is null or unknown to the
 * document). Pure: reads `doc` only.
 *
 * Cost: the changes after `since` are decoded and the live object ids
 * walked; the whole history is decoded only when one of those changes
 * writes inside an object the document no longer holds. An ordinary edit of
 * a live entry does not; a write the pass's own clear then erased does (this
 * server's own rematerialization, or an edit landing in the pass window), so
 * the pass after one decodes the history again. Measured: 0.19 s for a
 * segment of 1 500 entries in 60 changes with 80 late edits (the test);
 * 1.45 s was measured for 365 daily clears of 50 entries.
 * That is CPU on the sync server's event loop, so the production caller runs
 * {@link clearedEntryEditsYielding}, which gives the loop back every
 * {@link SCAN_STEP} changes decoded and between the document views.
 */
export function clearedEntryEdits(
  doc: Doc<unknown>,
  since: Heads | null,
  collections: readonly string[] = ['objects', 'connections'],
  stats?: ScanStats,
): ClearedEntryEdit[] {
  const steps = clearedEntryEditsSteps(doc, since, collections, stats)
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
  }
}

/** {@link clearedEntryEdits}, awaiting `yieldNow` at each of its steps. The
 * document is an immutable Automerge value: a change landing meanwhile makes
 * a NEW document, so what is read is the revision passed in. */
export async function clearedEntryEditsYielding(
  doc: Doc<unknown>,
  since: Heads | null,
  collections: readonly string[],
  yieldNow: () => Promise<void>,
  stats?: ScanStats,
): Promise<ClearedEntryEdit[]> {
  const steps = clearedEntryEditsSteps(doc, since, collections, stats)
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
    await yieldNow()
  }
}

/** Decode `raws` (read by `read`, one call), a step right after that call and
 * then every {@link SCAN_STEP} changes or `SCAN_STEP * 8` ops decoded —
 * measured, a change of a daily clear of 50 entries decodes in about 0.3 ms,
 * so a count of changes alone left 80 ms slices. */
function* decodeAll(read: () => readonly Uint8Array[], stats?: ScanStats): Generator<void, DecodedChange[]> {
  const raws = read()
  yield
  const out: DecodedChange[] = []
  let changes = 0
  let ops = 0
  for (const raw of raws) {
    const change = decodeChange(raw)
    out.push(change)
    if (stats) stats.decoded += 1
    changes += 1
    ops += change.ops.length
    if (changes >= SCAN_STEP || ops >= SCAN_STEP * 8) { changes = 0; ops = 0; yield }
  }
  return out
}

function* clearedEntryEditsSteps(
  doc: Doc<unknown>,
  since: Heads | null,
  collections: readonly string[],
  stats?: ScanStats,
): Generator<void, ClearedEntryEdit[]> {
  const incremental = !!since && since.length > 0 && hasHeads(doc, since)
  const fresh = yield* decodeAll(() => (incremental ? getChangesSince(doc, since as Heads) : getAllChanges(doc)), stats)
  if (fresh.length === 0) return []
  yield
  const live = liveObjects(doc)
  yield
  const late = fresh.filter((change) => change.message !== OVERLAY_CLEAR_MESSAGE
    && change.ops.some((op) => !live.has(op.obj)))
  if (late.length === 0) return []
  const freshHashes = new Set(fresh.map((change) => change.hash))
  const history = incremental ? yield* decodeAll(() => getAllChanges(doc), stats) : fresh
  // Each made object's parent and key (an op's id is `${startOp + i}@${actor}`),
  // and every delete of a map key, indexed once.
  const made = new Map<string, { parent: string; key: string }>()
  const dels = new Map<string, Array<{ change: DecodedChange; pred: string[] }>>()
  // the owner decision's author check on a CONTAINER: the actors of
  // every op inside an object, and each object's children — so a list or a
  // text edited in place names who edited it, not only who made it.
  const touchedBy = new Map<string, Set<string>>()
  const childrenOf = new Map<string, string[]>()
  let walked = 0
  for (const change of history) {
    change.ops.forEach((op, i) => {
      const touched = touchedBy.get(op.obj) ?? new Set<string>()
      touched.add(change.actor)
      touchedBy.set(op.obj, touched)
      if (MAKE.has(op.action)) {
        const id = `${change.startOp + i}@${change.actor}`
        childrenOf.set(op.obj, [...(childrenOf.get(op.obj) ?? []), id])
      }
      if (MAKE.has(op.action)) made.set(`${change.startOp + i}@${change.actor}`, { parent: op.obj, key: op.key })
      else if (op.action === 'del') {
        const at = `${op.obj}\u0000${op.key}`
        const list = dels.get(at) ?? []
        list.push({ change, pred: op.pred })
        dels.set(at, list)
      }
    })
    walked += change.ops.length
    if (walked >= SCAN_STEP * 16) { walked = 0; yield }
  }
  const collectionIds = new Map<string, string>()
  const collectionObjOf = new Map<string, string>()
  for (const collection of collections) {
    const id = getObjectId(doc, collection)
    if (id) { collectionIds.set(id, collection); collectionObjOf.set(collection, id) }
  }
  const entryCache = new Map<string, Entry | null>()
  // The entry (collection, id, entry object) an object lives in, if any.
  const entryOf = (obj: string): Entry | null => {
    const cached = entryCache.get(obj)
    if (cached !== undefined) return cached
    let current = obj
    let found: Entry | null = null
    for (let depth = 0; depth < 64; depth++) {
      const at = made.get(current)
      if (!at) break
      const collection = collectionIds.get(at.parent)
      if (collection) { found = { collection, id: at.key, entry: current }; break }
      current = at.parent
    }
    entryCache.set(obj, found)
    return found
  }
  // ONE pass over the history: per gone entry map, the changes that write
  // inside it (an entry an earlier pass cleared is written by its creation
  // too, so this is every cleared entry on a first scan).
  const touching = new Map<string, { at: Entry; changes: Set<string> }>()
  walked = 0
  for (const change of history) {
    if (change.message === OVERLAY_CLEAR_MESSAGE) continue
    for (const op of change.ops) {
      if (live.has(op.obj)) continue
      const at = entryOf(op.obj)
      if (!at || live.has(at.entry)) continue
      const entry = touching.get(at.entry) ?? { at, changes: new Set<string>() }
      entry.changes.add(change.hash)
      touching.set(at.entry, entry)
    }
    walked += change.ops.length
    if (walked >= SCAN_STEP * 16) { walked = 0; yield }
  }
  // The clear's ancestry, once per clear: a change in it is one the clear SAW
  // (its creation, an edit before it) — never late. Measured on a synthetic
  // segment of 1 500 entries in 60 changes, cleared, 80 late edits: 108 s
  // when every cleared entry was a group with its own views; the late ones
  // alone, views shared per head set, below.
  const depsOf = new Map(history.map((change) => [change.hash, change.deps]))
  // Who made an object and everyone whose op lands inside it, at any depth
  // (a superset of who wrote its current content: it can only widen the
  // writers, which declines more, never less). Cached per object.
  const subtreeCache = new Map<string, string[]>()
  const subtreeWriters = (root: string): string[] => {
    const cached = subtreeCache.get(root)
    if (cached) return cached
    const actors = new Set<string>()
    const creator = actorOfOpId(root)
    if (creator) actors.add(creator)
    const stack = [root]
    const visited = new Set<string>()
    while (stack.length > 0) {
      const obj = stack.pop()!
      if (visited.has(obj)) continue
      visited.add(obj)
      for (const actor of touchedBy.get(obj) ?? []) actors.add(actor)
      for (const child of childrenOf.get(obj) ?? []) {
        const childCreator = actorOfOpId(child)
        if (childCreator) actors.add(childCreator)
        stack.push(child)
      }
    }
    const out = [...actors]
    subtreeCache.set(root, out)
    return out
  }
  const ancestry = new Map<string, Set<string>>()
  const ancestorsOf = (clear: DecodedChange): Set<string> => {
    let seen = ancestry.get(clear.hash)
    if (seen) return seen
    seen = new Set<string>()
    const stack = [...clear.deps]
    while (stack.length) {
      const hash = stack.pop()!
      if (seen.has(hash)) continue
      seen.add(hash)
      for (const dep of depsOf.get(hash) ?? []) stack.push(dep)
    }
    ancestry.set(clear.hash, seen)
    return seen
  }
  const views = new Map<string, Record<string, Record<string, unknown> | undefined>>()
  // Each view is one materialization of the document, the costliest single
  // call of the scan: a step after each new one.
  let viewed = 0
  const pick = (heads: string[], at: Entry) => {
    const key = [...heads].sort().join(',')
    let v = views.get(key)
    if (!v) { v = view(doc, heads) as Record<string, Record<string, unknown> | undefined>; views.set(key, v); viewed += 1 }
    return v[at.collection]?.[at.id]
  }
  const out: ClearedEntryEdit[] = []
  for (const { at, changes } of touching.values()) {
    if (viewed > 0) { viewed = 0; yield }
    if (![...changes].some((hash) => freshHashes.has(hash))) continue
    const deleting = (dels.get(`${collectionObjOf.get(at.collection)}\u0000${at.id}`) ?? [])
      .filter((d) => d.pred.includes(at.entry))
    // Only the compaction's clear: if any delete of this entry is not one
    // (a colleague's explicit delete, concurrent or not), it stays deleted.
    if (deleting.length === 0 || deleting.some((d) => d.change.message !== OVERLAY_CLEAR_MESSAGE)) continue
    const clear = deleting[0].change
    const saw = ancestorsOf(clear)
    // The changes the clear did not see: those read now, and those an
    // earlier scan read (split delivery).
    const unseen = [...changes].filter((hash) => !saw.has(hash))
    const now = unseen.filter((hash) => freshHashes.has(hash))
    const before = unseen.filter((hash) => !freshHashes.has(hash))
    if (now.length === 0) continue
    const seen = pick(clear.deps, at)
    const mine = pick([...new Set([...clear.deps, ...before, ...now])], at)
    const previous = before.length ? pick([...new Set([...clear.deps, ...before])], at) : undefined
    // Nothing the clear did not see, or nothing new since the earlier scan.
    if (seen === undefined || mine === undefined || same(mine, seen)) continue
    if (previous !== undefined && same(mine, previous)) continue
    const mineHeads = [...new Set([...clear.deps, ...before, ...now])]
    out.push({ collection: at.collection, id: at.id, mine, seen, ...(previous !== undefined ? { previous } : {}), changes: now,
      writersAt: (path) => writersAt(doc, at.entry, path, mineHeads, subtreeWriters) })
  }
  return out
}

/** The production grace period before the server writes back a late edit
 * (`CompactionOptions.rematerializeGraceMs`): a day, or
 * `OVERLAY_CLEAR_REMATERIALIZE_GRACE_MS` (milliseconds, 0 and up — the
 * real-stack scenario sets 0). */
export const DEFAULT_REMATERIALIZE_GRACE_MS = 24 * 60 * 60_000
export function rematerializeGraceMsFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.OVERLAY_CLEAR_REMATERIALIZE_GRACE_MS
  if (raw === undefined || raw.trim() === '') return DEFAULT_REMATERIALIZE_GRACE_MS
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`OVERLAY_CLEAR_REMATERIALIZE_GRACE_MS must be a number of milliseconds >= 0, got ${raw}`)
  }
  return value
}

/** A segment's recorded scan: where it stopped, and when a pass first saw
 * each late change still in its
 * grace period, by change hash, in epoch ms of the SERVER's clock. */
export interface ClearScanRow {
  heads: readonly string[]
  lateSeen?: Readonly<Record<string, number>>
  /** The late changes after `heads` a pass already dealt
   * with while the segment stayed parked (`compaction.ts`, `done`). */
  done?: readonly string[]
}

/** One scan to record (`lateSeen` absent: none waiting; `done` absent: none). */
export interface ClearScanSave {
  documentId: string
  heads: readonly string[]
  lateSeen?: Readonly<Record<string, number>>
  done?: readonly string[]
}

/**
 * Where each segment's last scan stopped, in `read_model_overlay_clear_scans`
 * (`schema.ts`): the compaction's `clearScans` (`compaction.ts`). A segment
 * with no row starts at its heads when a pass first sees it.
 *
 * `load` returns the rows least recently saved FIRST (the
 * pass reads them in that order and bounds how many it resolves, so a
 * workspace with hundreds of old segments rotates through them instead of
 * starving the newest). `purge` deletes the rows of segments that are gone.
 */
export function overlayClearScanStore(db: Queryable, key: WorkspaceKey) {
  return {
    load: async (collection: 'object' | 'connection'): Promise<ReadonlyMap<string, ClearScanRow>> => {
      const { rows } = await db.query<{ document_id: string; scanned_heads: string[]; late_seen: Record<string, number> | null; done_changes: string[] | null }>(
        `SELECT document_id, scanned_heads, late_seen, done_changes FROM read_model_overlay_clear_scans
         WHERE landscape_id = $1 AND version_id = $2 AND collection = $3
         ORDER BY updated_at ASC, document_id ASC`,
        [key.landscapeId, key.versionId, collection],
      )
      return new Map(rows.map((row) => [row.document_id, { heads: row.scanned_heads, lateSeen: row.late_seen ?? {}, done: row.done_changes ?? [] }]))
    },
    save: async (collection: 'object' | 'connection', scans: ReadonlyArray<ClearScanSave>, options: { onlyNew?: boolean } = {}): Promise<void> => {
      const kept = scans.filter((scan) => scan.heads.length > 0)
      if (kept.length === 0) return
      // A first sighting (`onlyNew`) never moves a row another pass saved.
      await db.query(
        `INSERT INTO read_model_overlay_clear_scans (landscape_id, version_id, collection, document_id, scanned_heads, late_seen, done_changes, updated_at)
         SELECT $1, $2, $3, scan.document_id, string_to_array(scan.heads, ','), scan.late_seen::jsonb,
                COALESCE(string_to_array(NULLIF(scan.done, ''), ','), '{}'), clock_timestamp()
         FROM unnest($4::text[], $5::text[], $6::text[], $7::text[]) AS scan(document_id, heads, late_seen, done)
         ON CONFLICT (landscape_id, version_id, collection, document_id)
         ${options.onlyNew ? 'DO NOTHING' : 'DO UPDATE SET scanned_heads = EXCLUDED.scanned_heads, late_seen = EXCLUDED.late_seen, done_changes = EXCLUDED.done_changes, updated_at = clock_timestamp()'}`,
        [key.landscapeId, key.versionId, collection, kept.map((scan) => scan.documentId), kept.map((scan) => scan.heads.join(',')),
          kept.map((scan) => JSON.stringify(scan.lateSeen ?? {})), kept.map((scan) => (scan.done ?? []).join(','))],
      )
    },
    purge: async (collection: 'object' | 'connection', documentIds: readonly string[]): Promise<void> => {
      if (documentIds.length === 0) return
      await db.query(
        `DELETE FROM read_model_overlay_clear_scans
         WHERE landscape_id = $1 AND version_id = $2 AND collection = $3 AND document_id = ANY($4::text[])`,
        [key.landscapeId, key.versionId, collection, [...documentIds]],
      )
    },
  }
}

/** A canonical form that tells two document values apart. */
function canonical(value: unknown): unknown {
  if (value instanceof ImmutableString) return value.val
  if (isCounter(value)) return { $counter: (value as { value: number }).value }
  if (value instanceof Date) return { $date: value.toISOString() }
  if (value instanceof Uint8Array) return { $bytes: [...value] }
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>).sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => [k, canonical((value as Record<string, unknown>)[k])])
  }
  return value
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))

/** Two values compared in canonical form (a document value against the JSON
 * an override row stores). */
export const sameDocumentValue = same

/** The value at `path` inside `value` (a document value or plain JSON). */
export function valueAtPath(value: unknown, path: ReadonlyArray<string | number>): unknown {
  let at: unknown = value
  for (const key of path) {
    if (!at || typeof at !== 'object') return undefined
    at = (at as Record<string, unknown>)[String(key)]
  }
  return at
}

/** A write its author unchecked in the batch re-apply — the path
 * inside the entity and the value she declined. */
export interface DeclinedWrite {
  path: ReadonlyArray<string | number>
  value: unknown
  /** The row is still `pending` — she has not decided. Every value at the path is
   * held back, not only `value`, and the segment's scan does not move past
   * the edit until she does. */
  pending?: true
  /** The USERS who wrote it: the row's `late_actors` (the forwarder's,
   * modelEpochForwarder.ts:789-790) mapped through
   * `read_model_model_epoch_override_actors`. Absent when it has no actors or
   * one of them is unmapped: then the value alone decides (declined). */
  users?: readonly string[]
}

/** Who an Automerge actor is: the users whose tabs asked with it. */
export type ActorUsers = (actor: string) => readonly string[] | undefined

/** The actors `declineVerdict` will ask `ActorUsers` about for `edit`: the
 * writers of the field at each dismissed write's path that names users. */
export function writersToResolve(declined: ReadonlyArray<DeclinedWrite>, edit: Pick<ClearedEntryEdit, 'writersAt'>): string[] {
  const out = new Set<string>()
  for (const write of declined) {
    if (write.pending || !write.users?.length) continue
    for (const actor of edit.writersAt?.(write.path) ?? []) out.add(actor)
  }
  return [...out]
}

/**
 * the owner decision's verdict for one cleared-entry edit, shared by the ordinary plane
 * (compaction.ts) and the static plane (staticClearRepair.ts). A field is
 * declined when a declined write's path overlaps it (the field itself, a key
 * below it, or the map above it) AND —
 *  - the row is still `pending`: every value is held, and `heldByPending()`
 *    turns true (the caller parks the edit);
 *  - or it is dismissed, her value there is the value she declined, AND the
 *    value's WRITER is one of the users who wrote the dismissed one.
 *
 * WHY users and not actors or change hashes: the dismissed write and the
 * cleared edit are the same logical write reaching the server by two routes,
 * in two documents. The forwarder reads only ModelMeta and the base shards
 * (modelEpochRoll.ts:413-414, :527; roles modelEpochStore.ts:65;
 * modelEpochForwarder.ts:369-386), the repair only cleared overlay segments,
 * so no change is shared; and an actor exists per page load AND per document
 * handle (src/lib/automerge/actorPerSession.test.ts:40-58), so even her own
 * tab writes the two with different actors. What links them is the user her
 * tabs report every actor under (bridge.ts:4206-4219, :4266-4269;
 * `overrideActorsOfUser`).
 *
 * SAFE FALLBACK: an unmapped actor on either side, or no writer found, means
 * the value alone decides — declined, never written back. RESIDUAL: her own
 * same value again, from any tab, stays declined.
 */
export function declineVerdict(
  declined: ReadonlyArray<DeclinedWrite>, edit: Pick<ClearedEntryEdit, 'mine' | 'writersAt'>, usersOf?: ActorUsers,
): { isDeclined: (field: readonly string[]) => boolean; heldByPending: () => boolean } {
  let held = false
  const overlaps = (write: DeclinedWrite, field: readonly string[]) => {
    const n = Math.min(write.path.length, field.length)
    for (let i = 0; i < n; i++) if (String(write.path[i]) !== field[i]) return false
    return true
  }
  const sameAuthor = (write: DeclinedWrite) => {
    if (!write.users?.length) return true
    const writers = edit.writersAt?.(write.path) ?? []
    if (writers.length === 0) return true
    for (const actor of writers) {
      const users = usersOf?.(actor)
      if (!users?.length) return true
      if (users.some((user) => write.users!.includes(user))) return true
    }
    return false
  }
  const isDeclined = (field: readonly string[]) => {
    if (declined.some((write) => write.pending && overlaps(write, field))) { held = true; return true }
    return declined.some((write) => !write.pending && overlaps(write, field)
      && sameDocumentValue(valueAtPath(edit.mine, write.path), write.value) && sameAuthor(write))
  }
  return { isDeclined, heldByPending: () => held }
}

/** The actor of an Automerge op id (`counter@actor`). */
function actorOfOpId(opId: unknown): string | undefined {
  const at = typeof opId === 'string' ? opId.indexOf('@') : -1
  return at > 0 ? (opId as string).slice(at + 1) : undefined
}

const CONTAINERS = new Set(['map', 'list', 'text', 'table'])

/** The writers of the value at `path` inside the entity map `entry`, read at
 * `heads` (`getAll` lists the values with their op ids, the winner last):
 *  - a scalar: the actor of the winning op;
 *  - a CONTAINER (map, list, text): everyone who made it or wrote inside it
 *    (`subtree`) — its own id names only its creator, and a list or a text
 *    is edited in place (a waypoint she dragged inside
 *    a colleague's list is HER write);
 *  - a counter: unknown (its increments are ops on the parent), so the value
 *    alone decides;
 *  - the empty path: the whole entity's subtree.
 * Empty when nothing is there. */
function writersAt(
  doc: Doc<unknown>, entry: string, path: ReadonlyArray<string | number>, heads: Heads, subtree: (obj: string) => string[],
): string[] {
  if (path.length === 0) return subtree(entry)
  const backend = getBackend(doc as never)
  let obj = entry
  for (let i = 0; i < path.length; i++) {
    const all = backend.getAll(obj as never, path[i] as never, heads) as unknown as unknown[][]
    const winner = all[all.length - 1]
    if (!winner) return []
    const kind = String(winner[0])
    if (i === path.length - 1) {
      if (CONTAINERS.has(kind)) return subtree(String(winner[1]))
      if (kind === 'counter') return []
      const actor = actorOfOpId(winner[winner.length - 1])
      return actor ? [actor] : []
    }
    if (kind !== 'map' && kind !== 'list') return []
    obj = String(winner[1])
  }
  return []
}

/** the owner decision's two reads for an ordinary compaction pass, wired ONCE (QA lens on
 * 1', M18): the production wiring (`workspaceCompaction.ts`) and the tests'
 * ordinary pass both take them from here, so the user half cannot be left
 * out of one without the tests that drive the other seeing it. */
export function d75DecisionReads(db: Queryable, key: WorkspaceKey): {
  declinedEdits: (collection: 'object' | 'connection', ids: readonly string[]) => Promise<Map<string, DeclinedWrite[]>>
  actorUsers: (actors: readonly string[]) => Promise<Map<string, string[]>>
} {
  return {
    declinedEdits: (collection, ids) => declinedOverrideWrites(db, key, collection, ids),
    actorUsers: (actors) => usersOfActors(db, key, actors),
  }
}

/** The users of each actor, from `read_model_model_epoch_override_actors`
 * (none when the table does not exist). */
export async function usersOfActors(db: Queryable, key: WorkspaceKey, actors: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  if (actors.length === 0) return out
  const { rows: present } = await db.query<{ present: boolean }>(
    `SELECT to_regclass(current_schema() || '.read_model_model_epoch_override_actors') IS NOT NULL AS present`)
  if (!present[0]?.present) return out
  const { rows } = await db.query<{ actor: string; users: string[] }>(
    `SELECT actor, array_agg(DISTINCT user_id) AS users FROM read_model_model_epoch_override_actors
      WHERE landscape_id = $1 AND version_id = $2 AND actor = ANY($3::text[]) GROUP BY actor`,
    [key.landscapeId, key.versionId, [...actors]])
  for (const row of rows) out.set(row.actor, row.users)
  return out
}

/**
 * The declined writes of `ids` — the epoch override rows resolved
 * `dismissed` (`modelEpochOverrides.ts`), their path made relative to the
 * entity — and the rows still `pending` (`pending: true`), AND her
 * dismissals the prune moved to `read_model_model_epoch_dismissals` (the static-plane ageing work
 * exit (2), the dismissal rule across the prune), each with the users who wrote it. None
 * when the table does not exist (`AM_MODEL_EPOCHS` never on).
 *
 * Not the values kept from a duplicate: nobody declined the edit of a
 * cleared entry there, and one that waits, maybe for ever, would hold it back.
 */
export async function declinedOverrideWrites(
  db: Queryable, key: WorkspaceKey, collection: 'object' | 'connection', ids: readonly string[],
): Promise<Map<string, DeclinedWrite[]>> {
  const out = new Map<string, DeclinedWrite[]>()
  if (ids.length === 0) return out
  const { rows: present } = await db.query<{ present: boolean; recorded: boolean; mapped: boolean }>(
    `SELECT to_regclass(current_schema() || '.read_model_model_epoch_overrides') IS NOT NULL AS present,
            to_regclass(current_schema() || '.read_model_model_epoch_dismissals') IS NOT NULL AS recorded,
            to_regclass(current_schema() || '.read_model_model_epoch_override_actors') IS NOT NULL AS mapped`)
  if (!present[0]?.present) return out
  // ONE statement, so ONE snapshot: the prune MOVES a
  // dismissed row into the record in one statement, and a prune committing
  // between two separate reads could hide it from both. Its users are read
  // in the same statement: NULL (value only) when it has no actors or one
  // of them is unmapped.
  const users = present[0].mapped
    ? `CASE WHEN cardinality(d.late_actors) = 0
              OR EXISTS (SELECT 1 FROM unnest(d.late_actors) AS a(actor) WHERE NOT EXISTS (
                SELECT 1 FROM read_model_model_epoch_override_actors m
                 WHERE m.landscape_id = $1 AND m.version_id = $2 AND m.actor = a.actor)) THEN NULL
            ELSE ARRAY(SELECT DISTINCT m.user_id FROM read_model_model_epoch_override_actors m
                        WHERE m.landscape_id = $1 AND m.version_id = $2 AND m.actor = ANY(d.late_actors)) END`
    : 'NULL::text[]'
  const { rows } = await db.query<{ entity_id: string; path: Array<string | number>; late_value: unknown; state: string; users: string[] | null }>(
    `SELECT d.entity_id, d.path, d.late_value, d.state, ${users} AS users FROM (
       SELECT entity_id, path, late_value, state, late_actors FROM read_model_model_epoch_overrides
        WHERE landscape_id = $1 AND version_id = $2 AND entity_kind = $3 AND state IN ('dismissed', 'pending')
          AND entity_id = ANY($4::text[]) AND NOT starts_with(journal_id, '${DUPLICATE_JOURNAL}')
       ${present[0].recorded ? `UNION ALL
       SELECT entity_id, path, late_value, 'dismissed', late_actors FROM read_model_model_epoch_dismissals
        WHERE landscape_id = $1 AND version_id = $2 AND entity_kind = $3 AND entity_id = ANY($4::text[])` : ''}
     ) d`,
    [key.landscapeId, key.versionId, collection, [...ids]])
  for (const row of rows) {
    const list = out.get(row.entity_id) ?? []
    list.push({ path: row.path.slice(2), value: row.late_value, ...(row.state === 'pending' ? { pending: true as const } : {}),
      ...(row.users?.length ? { users: row.users } : {}) })
    out.set(row.entity_id, list)
  }
  return out
}
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  && !(v instanceof ImmutableString) && !(v instanceof Date) && !(v instanceof Uint8Array) && !isCounter(v)

/** A plain copy of a document value, assignable into a change. */
export function plainValue(value: unknown): unknown {
  if (value instanceof ImmutableString) return new ImmutableString(value.val)
  if (value instanceof Date) return new Date(value.getTime())
  if (value instanceof Uint8Array) return new Uint8Array(value)
  // Kept a counter: `foldValueInPlace` leaves an equal one as it is.
  if (isCounter(value)) return new Counter((value as { value: number }).value)
  if (Array.isArray(value)) return value.map(plainValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, plainValue(v)]))
  }
  return value
}

/**
 * The entity to write where it lives now (`current`, as the documents hold
 * it), or null when nothing is owed. A field is owed where `mine` differs
 * from `seen` AND `current` still holds what the clear saw: a later write —
 * hers through her browser's rescue, a colleague's — wins. A nested map is
 * compared key by key. The same rule as the browser's `rescuePatch`.
 */
export function rematerializedEntity(
  mine: Record<string, unknown>, seen: Record<string, unknown>, current: Record<string, unknown>,
  previous?: Record<string, unknown>,
  /** A field (or a key of a map field) never to write back — a write
   * she declined in the batch re-apply. */
  declined?: (field: readonly string[]) => boolean,
): Record<string, unknown> | null {
  const next = plainValue(current) as Record<string, unknown>
  let changed = false
  // A value nobody wrote after the clear (or after this server's own earlier
  // write of her fields, `previous`): hers may go over it.
  const untouched = (c: unknown, s: unknown, p: unknown, hasPrevious: boolean) => same(c, s) || (hasPrevious && same(c, p))
  const prev = previous ?? {}
  for (const k of new Set([...Object.keys(mine), ...Object.keys(seen), ...Object.keys(prev)])) {
    if (k === 'id') continue
    const m = mine[k]
    const s = seen[k]
    const c = current[k]
    const p = prev[k]
    if (same(m, s) && (!previous || same(m, p))) continue
    if (isMap(m) && isMap(s)) {
      const base = (isMap(c) ? plainValue(c) : {}) as Record<string, unknown>
      const pm = isMap(p) ? p : {}
      let nested = false
      for (const sk of new Set([...Object.keys(m), ...Object.keys(s), ...Object.keys(pm)])) {
        const cv = isMap(c) ? c[sk] : undefined
        if (same(m[sk], cv)) continue
        if (same(m[sk], s[sk]) && (!previous || same(m[sk], pm[sk]))) continue
        if (!untouched(cv, s[sk], pm[sk], !!previous)) continue
        if (declined?.([k, sk])) continue
        nested = true
        if (sk in m) base[sk] = plainValue(m[sk])
        else delete base[sk]
      }
      if (nested) { next[k] = base; changed = true }
      continue
    }
    if (same(m, c) || !untouched(c, s, p, !!previous)) continue
    if (declined?.([k])) continue
    changed = true
    if (k in mine) next[k] = plainValue(m)
    else delete next[k]
  }
  return changed ? next : null
}
