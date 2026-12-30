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

import type { C4Object, Comment, Connection, DecisionRecord, Diagram, Domain, Flow, Group, Tag } from '../../types'
import type { KvStore } from '../modelQuery/kvStore'
import { recordsFromV4, type Output } from './entityIntentRecords'
import type { DocumentView } from './entityIntentLedger'
import { LedgerSet, type LedgerKind } from './entityLedgerSet'
import { adoptTabJournalNamespace } from './tabJournalAdoption'
import { PINNED_WORKSPACE_FIELD, isStaleDurabilityStore, rekeyJournalEntries } from './durabilityNamespace'
import { stripUndefined } from './docSafe'
import { CURRENT_VERSION_ID } from './workspace'
import { mergeEntityThreeWay } from './localDocEdits'
import { startClientTimelineMeasure } from '../observability/clientTimeline'
import {
  DIAGRAM_JOURNAL_KINDS,
  SMALL_JOURNAL_KINDS,
  type DiagramJournalKind,
  type SmallJournalKind,
} from './entityFamilies'

/**
 * Crash-recovery journal for ENTITY edits under boot-from-server — the mirror of
 * `PendingPlacementIntents`, one durability stage earlier.
 *
 * Between a keystroke and `writeEditsShards`, an object/connection edit lives only
 * in the in-memory `editsObjects`/`editsConnections` maps; and when the overlay
 * write head is missing or unresolved, that window is UNBOUNDED — the flush bails,
 * `ensureOverlayHandles`' catch swallows the failure, and a closed tab silently
 * loses the edit while the badge reads "Synced". This journal records the
 * INTENT (the last absolute state the user asked for, plus the baseline it was
 * edited from) in IndexedDB at capture time, and only forgets it once the edit is
 * provably durable in the local Automerge document (`repo.flush([documentId])`
 * resolved — the exact contract `acknowledgePlacementSnapshot` already uses).
 *
 * Replay decisions:
 * - "Accomplished" is detected by BATCH ID, not by value: `writeEditsShards`
 *   already pushes its batchId into `doc.writeBatchIds`; an intent stamped with a
 *   batchId the shard carries WAS written, so it is acknowledged without
 *   comparing values — the lastMutationID pattern (Replicache), which the
 *   half-journal `overlayBatchJournal` uses on the server leg for the same
 *   reason. Value equality is only the fallback for a crash that lost the stamp.
 * - Replay is a per-FIELD three-way merge (snapshot vs baseline onto the current
 *   value), not a whole-entity re-assert: a colleague's concurrent edit to a
 *   field the local user never touched survives the replay (the ps_crud PATCH
 *   semantics; a whole-snapshot reconcile would clobber it).
 * - The journal is per-TAB on disk (own key per tab + a small registry key):
 *   a sibling tab persisting its own — possibly empty — journal must never
 *   overwrite or delete the intents of the tab that still needs them.
 * - The journal never creates durable structure (no heads, no documents). With
 *   no write head it simply keeps holding the intent, bounded by latest-wins
 *   per entity, and the sync badge counts it so the UI cannot claim `ready`.
 */

/**
 * The four SMALL-COLLECTION families — inline maps on ModelMeta,
 * written whole by `writeSmallCollections`. One carrier, one flush point, and
 * the same witness in BOTH replay modes: the materialized ModelMeta document
 * itself (which is why, unlike objects/connections, their replay consults no
 * server endpoint and no batch ids — ModelMeta has no `writeBatchIds`, and
 * does not need one: the map IS the durable truth).
 *
 * `tagSnapshot` intents are keyed by `tag.tagId` (the canonical catalog id,
 * the same key `writeSmallCollections` uses for the ModelMeta map), not by
 * the local `id` field.
 */
export type SmallCollectionIntentKind = SmallJournalKind

/**
 * The two DIAGRAM-COLLECTION families — id-keyed maps on each
 * per-diagram DiagramDoc (`comments`, `flows`), written whole for the ACTIVE
 * diagram by flushWrite step 3 (and once, at doc creation, by
 * `ensureDiagramDoc` for import-pushed flows). Unlike the small collections,
 * their carrier is PER DIAGRAM: an intent carries the `diagramId` of its
 * entity (upserts inside the snapshot, deletes on the intent itself), and the
 * replay/ack can only consult the carrier of the diagram that is currently
 * attached — intents for other diagrams stay journaled (badge-counted) until
 * their diagram is activated.
 */
export type DiagramCollectionIntentKind = DiagramJournalKind

/**
 * The diagram STUB family — the registry-facing identity of a diagram
 * (name, type, parent, view settings), whose creation/rename/delete previously
 * had no journal at all: a created diagram lived only in Zustand for the whole
 * debounce window. The snapshot is the FULL store `Diagram` value (for a
 * creation, composition and layouts included — they are what the user made),
 * but capture DIFFS only the stub fields, so composition/drag churn never
 * spams the journal.
 */
export type EntityIntentKind =
  | 'object'
  | 'connection'
  | SmallCollectionIntentKind
  | DiagramCollectionIntentKind
  | 'diagram'

/** Derived from the entity-family registry (`journal: 'small'`), in its
 * declaration order: group, domain, tagSnapshot, decisionRecord. */
export const SMALL_COLLECTION_INTENT_KINDS: readonly SmallCollectionIntentKind[] = SMALL_JOURNAL_KINDS

/** Derived from the registry (`journal: 'diagram'`): comment, flow. */
export const DIAGRAM_COLLECTION_INTENT_KINDS: readonly DiagramCollectionIntentKind[] = DIAGRAM_JOURNAL_KINDS

/** CLOSED-world on purpose (the poison pill): with an open-world
 * `kind !== 'object' && kind !== 'connection'` test, an UNKNOWN kind — a
 * future kind hydrated by this build from a newer sibling's journal — would
 * classify as a small-collection kind, reach the small planner, throw on the
 * missing `current` map, and the catch would abort the ENTIRE replay pass: one
 * poison record permanently disabling small-collection replay. Unknown kinds
 * classify as NEITHER family and stay journaled untouched, waiting for a build
 * that knows them. */
export function isSmallCollectionKind(kind: EntityIntentKind): kind is SmallCollectionIntentKind {
  return (SMALL_COLLECTION_INTENT_KINDS as readonly string[]).includes(kind)
}

/** CLOSED world, same poison-pill rationale as `isSmallCollectionKind`. */
export function isDiagramCollectionKind(kind: EntityIntentKind): kind is DiagramCollectionIntentKind {
  return (DIAGRAM_COLLECTION_INTENT_KINDS as readonly string[]).includes(kind)
}

/** The ENTITY planner's admission — POSITIVE on purpose: under a
 * `!isSmallCollectionKind(kind)` dispatch, an unknown kind (a future family
 * hydrated from a newer sibling's journal) would fall through to the entity
 * planner, whose binary `kind === 'object' ? … : connection` would write it
 * into the CONNECTION overlay shard. Unknown kinds must be PARKED:
 * kept journaled and badge-counted, planned by nobody. */
export function isEntityPlannerKind(kind: EntityIntentKind): kind is 'object' | 'connection' {
  return kind === 'object' || kind === 'connection'
}

/** True for the kinds THIS build can plan and replay. `pending()` can hold
 * more (see the closed-world note above). */
export function isKnownIntentKind(kind: string): kind is EntityIntentKind {
  return kind === 'object' || kind === 'connection' || kind === 'diagram'
    || (SMALL_COLLECTION_INTENT_KINDS as readonly string[]).includes(kind)
    || (DIAGRAM_COLLECTION_INTENT_KINDS as readonly string[]).includes(kind)
}

/** One document that carried a SENT intent, at the heads its local flush left. */
export interface SentCarrier {
  documentId: string
  heads: string[]
}

/** See `fieldMarks`. */
export interface FieldMark {
  revision: number
  /** Written into the version's documents (`markWritten`): from then on it
   * may sync, SENT or not. */
  written?: true
  carriers?: SentCarrier[]
}

/** One carrier's document and heads, as a key. */
export function carrierKey(carrier: SentCarrier): string {
  return `${carrier.documentId}|${[...carrier.heads].sort().join(',')}`
}

/** Did the server of `workspace` read `carrier`'s document and find its heads
 * absent at that time? See {@link PendingEntityIntents.requeueSent}. */
export type ProvedMissing = (workspace: string, carrier: SentCarrier) => boolean

/**
 * Why an intent is SENT rather than gone: its carrier document was flushed to
 * IndexedDB, but nothing has yet proved the SERVER holds that write.
 *
 * The local flush is what the crash journal waits for, and it is not enough to
 * forget the user's intention. A `current` tab writes into the documents of the
 * version it booted into; when the default moves to a fork while the tab is
 * offline, those documents belong to a version nobody opens any more, and the
 * reload into the new default has nothing left to replay. Measured 2026-10-31
 * (repoint-offline-create.spec.ts test 2, probe of the journals): the offline
 * diagram's creation intent was gone at the registry shard's local flush, and
 * after the reload the diagram was in neither version the user could see.
 *
 * `workspace` is the CONCRETE version the carrier belongs to
 * (`landscapeId/versionId`), null when the session could not name one. The
 * heads are the positive witness: a SENT intent is released only when the
 * server answers `durable` for exactly those heads in that workspace — never by
 * absence from the durable-heads ledger, which is one key shared by every tab
 * and which a sibling tab's ack round deletes.
 */
export interface SentMark {
  workspace: string | null
  carriers: SentCarrier[]
}

interface EntityIntentBase {
  workspaceKey: string
  /** Monotone per-journal revision; acknowledgements are `<= revision captured
   * BEFORE the durable write`, so an edit landing mid-flush survives the ack. */
  revision: number
  recordedAt: number
  id: string
  /** Present only on a SENT intent (see {@link SentMark}). */
  sent?: SentMark
  /** The concrete version whose overlay holds the batch `writtenInBatchId`
   * names. A stamped intent is not SENT yet (the local flush is still running,
   * or the session ended before it did): without this, a repoint in between
   * left it waiting for a batch no document of the new version will ever show. */
  writtenInWorkspace?: string
  /** The fields this browser's user changed since the last state the server
   * confirmed, by name: `baseline` can be older (the boot's view), and a field
   * that differs from it may only be one confirmed long ago, or a colleague's.
   * The names of `fieldMarks`. */
  typed?: string[]
  /** Per typed field: the revision that last changed it and, once a flush
   * expressed that revision, the carriers that flush SENT it in — even when
   * this record was re-recorded meanwhile and so never became SENT itself
   * (correctness review B1, B1-bis). What proves one field absent from the
   * old version proves nothing about another. */
  fieldMarks?: Record<string, FieldMark>
  /** Those of them changed while no server was connected, until a server takes
   * the documents of this version again (`noteConnected`). */
  typedOffline?: string[]
  /** Set by `requeueSent`: the fields typed while no server was connected, or
   * whose carriers the old version's server read and found absent. The replay
   * writes them over whatever the new version holds; the conflict-averse rule
   * is for what may have been delivered. */
  undelivered?: string[]
  /** set by `requeueSent` — every field the user typed in this record
   * before the move (`typed`, kept across moves), delivered or not. The
   * replay offers back those of them the new version keeps out; it never
   * writes one because of this list (`planCarriedUpsert`). */
  carriedTyped?: string[]
  /** the default-version carry work (3): confirmed by the server of the version a boot-fallback HOLD
   * kept this tab on (`holdReleasesIn`), and owed to the default the tab has
   * not followed yet. Kept, not forgotten, until a repoint carries it
   * (`requeueSent`) or a session lands on that version again. */
  heldIn?: string
  /** the default-version carry work (G1, freeze 5): a SENT record of the version a hold keeps this tab
   * on (`holdReleasesIn`, or marked SENT during it). The hold itself is
   * session state; this stamp is what of it reaches the disk, so that a
   * reload or a crash between the moment the tab learned the default moved
   * and the follow cannot turn "confirmed by the old version" into
   * "forgotten": released there, a stamped record is
   * kept (`heldIn`) exactly like one released during the hold. It leaves
   * with its record — carried (`requeueSent`), kept (`keepHeld`) — or with
   * `forgetHeldIn`, on a positive signal only: the server names that version
   * the default again, or the tab opened it by name (`carryRepointedWork`). */
  keptByHold?: true
  /** the default-version carry work freeze 7: the tab (`entityIntentTabId`) whose hold stamped or kept
   * this record. While that tab lives (its Web Lock, `TAB_ALIVE_LOCK_PREFIX`),
   * the hold is its own: a sibling that adopts its journal neither keeps nor
   * carries the record (`withoutLiveTabsHolds`), the owner does — once. A tab
   * that reloaded or crashed holds no lock any more, and its holds are honoured
   * by whichever tab adopts them. */
  keptBy?: string
  /** Put back by a repoint (`requeueSent`): the planners replay it
   * CONFLICT-AVERSE (`planCarriedUpsert`). Nothing proves it did not reach the
   * old version before the fork copied it, so where the new version differs
   * from what the user saw, the new version's value is someone else's later
   * work and wins. */
  carried?: true
  /** The workspace a carried record was made in (the version
   * the user saw), kept across a second move. Its connections to an object
   * the user deleted are the ones they saw; only the others hold the delete. */
  carriedFrom?: string
  /** A baselined edit recorded while the entity's CREATION was SENT and
   * unconfirmed: the edit is a field patch for every ordinary replay, but a
   * carried replay must create the entity when the new version lacks it. */
  createIfAbsent?: true
  /** the user RE-ADDED this entity over a tombstone (an undo of a
   * delete, a paste of the same id — `detectEdits`, `tombstoneObjects.delete`
   * true). The one upsert the replay may still lift a tombstone for: every
   * other upsert over a durable deletion loses, as it does live (the
   * projector drops a tombstoned id whatever the overlay holds). Kept by the
   * later records of the same entity, like `createIfAbsent`. */
  reAdded?: true
  /** on disk only. A CARRIED record the
   * user edited again before its replay: it waits apart, beside the newer
   * record of the same entity (`PendingEntityIntents.recordUpsert`). */
  apart?: true
}

export interface ObjectUpsertIntent extends EntityIntentBase {
  kind: 'object'
  op: 'upsert'
  snapshot: C4Object
  /** The last state believed durable when the edit was made (server render /
   * pre-edit hydration). Absent for a freshly created entity. Replay asserts
   * only the fields where snapshot differs from this. */
  baseline?: C4Object
  /** the default-version carry work, the carry only: the latest value this tab knew the
   * server held when the edit was made (its own last write, a colleague's value
   * received, or the value hydrated), kept for a series of edits not yet
   * released. `baseline` stays the merge baseline (unchanged for the crash
   * replay and the flows). Absent: the carry uses `baseline`. */
  carryBaseline?: C4Object
  /** Set when writeEditsShards expressed this intent in a durable write; the
   * batchId also lands in the shard's `writeBatchIds`, which is what replay
   * checks to declare the intent accomplished. */
  writtenInBatchId?: string
}

export interface ConnectionUpsertIntent extends EntityIntentBase {
  kind: 'connection'
  op: 'upsert'
  snapshot: Connection
  baseline?: Connection
  /** See `ObjectUpsertIntent.carryBaseline`. */
  carryBaseline?: Connection
  writtenInBatchId?: string
}

export interface GroupUpsertIntent extends EntityIntentBase {
  kind: 'group'
  op: 'upsert'
  snapshot: Group
  baseline?: Group
  writtenInBatchId?: string
}

export interface DomainUpsertIntent extends EntityIntentBase {
  kind: 'domain'
  op: 'upsert'
  snapshot: Domain
  baseline?: Domain
  writtenInBatchId?: string
}

export interface TagSnapshotUpsertIntent extends EntityIntentBase {
  kind: 'tagSnapshot'
  op: 'upsert'
  snapshot: Tag
  baseline?: Tag
  writtenInBatchId?: string
}

export interface DecisionRecordUpsertIntent extends EntityIntentBase {
  kind: 'decisionRecord'
  op: 'upsert'
  snapshot: DecisionRecord
  baseline?: DecisionRecord
  writtenInBatchId?: string
}

export interface CommentUpsertIntent extends EntityIntentBase {
  kind: 'comment'
  op: 'upsert'
  /** Carries `diagramId` — the carrier document's identity. */
  snapshot: Comment
  baseline?: Comment
  writtenInBatchId?: string
}

export interface FlowUpsertIntent extends EntityIntentBase {
  kind: 'flow'
  op: 'upsert'
  snapshot: Flow
  baseline?: Flow
  writtenInBatchId?: string
}

export interface DiagramUpsertIntent extends EntityIntentBase {
  kind: 'diagram'
  op: 'upsert'
  /** The full store value (composition/layouts included — for a CREATION they
   * are what the user made and the doc is seeded from them). Edits still
   * replay per-field via the merge, so an old composition in the snapshot
   * never clobbers: it deep-equals the baseline's and is skipped. */
  snapshot: Diagram
  baseline?: Diagram
  writtenInBatchId?: string
}

export interface EntityDeleteIntent extends EntityIntentBase {
  kind: EntityIntentKind
  op: 'delete'
  /** For diagram-collection kinds only: which DiagramDoc carried the entity —
   * the id alone cannot name the carrier to delete from. */
  diagramId?: string
  writtenInBatchId?: string
}

export type SerializedEntityIntent =
  | ObjectUpsertIntent
  | ConnectionUpsertIntent
  | GroupUpsertIntent
  | DomainUpsertIntent
  | TagSnapshotUpsertIntent
  | DecisionRecordUpsertIntent
  | CommentUpsertIntent
  | FlowUpsertIntent
  | DiagramUpsertIntent
  | EntityDeleteIntent

/** v4: the journal carries the diagram-scoped kinds ('comment' | 'flow' |
 * 'diagram'), and a v3-era build hydrating them would mis-dispatch — its
 * entity-replay filter is the negative `!isSmallCollectionKind(kind)`, so a
 * hydrated 'flow' upsert would be planned as a CONNECTION and written into the
 * connection overlay shard (the same reason v3 exists: v2's binary planner vs
 * 'group'). Old builds read only their own namespace, so v4 journals are
 * invisible to them; new builds ADOPT leftover v3 and v2 journals at hydration
 * exactly like a crashed sibling tab's. This build also PARKS unknown kinds
 * (isEntityPlannerKind / the closed-world family guards), so the next family
 * may not need a v5. */
const LEGACY_STORAGE_PREFIXES = ['pending-entity-intents:v4', 'pending-entity-intents:v3', 'pending-entity-intents:v2'] as const
/** v5: objects and connections in the records of
 * `entityIntentRecords.ts`; the other kinds unchanged. A v4 build would read
 * those as entries with no stage: it does not see this key, and leaves it. */
const STORAGE_PREFIX = 'pending-entity-intents:v5'
const REGISTRY_KEY = `${STORAGE_PREFIX}:tabs`
const tabStorageKey = (tabId: string) => `${STORAGE_PREFIX}:tab:${tabId}`

/** Every per-tab layout this journal is stored in, current then legacy — what
 * a namespace move (`durabilityJournalMove.ts`) must carry. */
export const ENTITY_INTENT_JOURNAL_LAYOUTS: ReadonlyArray<{ registryKey: string; keyOfTab: (tabId: string) => string }> = [
  { registryKey: REGISTRY_KEY, keyOfTab: tabStorageKey },
  ...LEGACY_STORAGE_PREFIXES.map((prefix) => ({
    registryKey: `${prefix}:tabs`,
    keyOfTab: (tabId: string) => `${prefix}:tab:${tabId}`,
  })),
]
/** Above this many pending intents, each persist is a multi-hundred-kB write —
 * survivable, but a signal the producer (bulk import?) should not run through
 * the journal. Logged, never truncated: a silently capped journal would be a
 * recovery mechanism that lies about what it can recover. */
export const ENTITY_INTENT_SOFT_CAP = 1_000

/** One id per page load. A reload gets a NEW id, so the previous load's key is
 * adopted through the registry like any crashed tab's. */
export const entityIntentTabId: string =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

/** the default-version carry work freeze 7: each page holds, for its lifetime, an exclusive Web Lock
 * named after its tab id. The browser releases it when the page goes away
 * (closed, reloaded, crashed, discarded); a frozen background page keeps it.
 * Without Web Locks (an older browser, a test runner) no tab is known alive:
 * every hold is honoured, which is the behaviour before this lock existed. */
export const TAB_ALIVE_LOCK_PREFIX = 'maplespire:entity-intents:tab-alive:'
if (typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function') {
  void navigator.locks.request(TAB_ALIVE_LOCK_PREFIX + entityIntentTabId, { mode: 'exclusive' }, () => new Promise<void>(() => {}))
    .catch((error: unknown) => console.warn('[entity-intents] the tab-alive lock could not be taken', error))
}

/** The entries a live other tab keeps: what `withoutLiveTabsHolds` left
 * out, as they were on the disk. */
export function heldByLiveTabs<T>(entries: readonly T[], live: ReadonlySet<string>, ownTabId: string): T[] {
  return entries.filter((entry) => {
    const owner = (entry as { keptBy?: unknown } | null)?.keptBy
    return typeof owner === 'string' && owner !== ownTabId && live.has(owner)
  })
}

/** The tab ids whose page is alive now (their lock is held). Empty when the
 * browser has no Web Locks or cannot answer. */
export async function liveEntityIntentTabs(): Promise<Set<string>> {
  if (typeof navigator === 'undefined' || typeof navigator.locks?.query !== 'function') return new Set()
  try {
    const { held = [] } = await navigator.locks.query()
    return new Set(held.map((lock) => lock.name ?? '')
      .filter((name) => name.startsWith(TAB_ALIVE_LOCK_PREFIX))
      .map((name) => name.slice(TAB_ALIVE_LOCK_PREFIX.length)))
  } catch (error) {
    console.warn('[entity-intents] navigator.locks.query failed: every hold is honoured', error)
    return new Set()
  }
}

/**
 * the default-version carry work freeze 7: what a journal adopted from the disk keeps of the holds of
 * tabs still ALIVE (other than `ownTabId`): none. Their kept records
 * (`heldIn`) and their stamped SENT records are left out — the owner holds
 * them in memory and carries them at its own follow, and the adoption leaves
 * them on the disk under the owner's key (`heldByLiveTabs`, lens 7 B2), so a
 * discarded owner's work is adopted by the next page. Unstamping them instead
 * (the first freeze-7 draft) let this tab's own G1 hold stamp them again as its
 * own, and carry them a second time (lens 7 architect B2). Measured in the
 * browser before this rule (two live tabs of one profile, 5 trials, the default-version carry work
 * record): the same edit carried by both tabs 5 times out of 5, and offered
 * back by the owner over a colleague's later value.
 */
export function withoutLiveTabsHolds<T>(entries: readonly T[] | undefined, live: ReadonlySet<string>, ownTabId: string): T[] | undefined {
  if (!Array.isArray(entries)) return entries as T[] | undefined
  const kept: T[] = []
  for (const entry of entries) {
    const owner = (entry as { keptBy?: unknown } | null)?.keptBy
    if (typeof owner !== 'string') { kept.push(entry); continue }
    // A hold of this tab, or of a tab gone (reloaded, closed, crashed): it is
    // this tab's now (lens 7 B1: else a later sibling, seeing the dead owner,
    // would carry it as well).
    if (owner === ownTabId || !live.has(owner)) kept.push({ ...entry, keptBy: ownTabId } as T)
  }
  return kept
}

function intentKey(kind: EntityIntentKind, id: string): string {
  return `${kind}:${id}`
}

/**
 * Plain-JSON deep equality, key-order insensitive. Both sides are expected to be
 * `stripUndefined`-normalized (the journal normalizes at serialization, the
 * Automerge write path normalizes at `changeAndTrack` time), so `undefined`
 * fields never produce a spurious inequality that would re-write an already
 * durable value on every boot.
 */
export function deepEqualPlain(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => deepEqualPlain(item, b[index]))
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const left = a as Record<string, unknown>
    const right = b as Record<string, unknown>
    const leftKeys = Object.keys(left)
    if (leftKeys.length !== Object.keys(right).length) return false
    return leftKeys.every((key) => key in right && deepEqualPlain(left[key], right[key]))
  }
  return false
}

/** Cross-tab ordering: revisions from different tabs are incomparable counters,
 * so recency is decided by wall clock first, revision as the same-tab tiebreak. */
function newerThan(a: SerializedEntityIntent, b: SerializedEntityIntent): boolean {
  if (a.recordedAt !== b.recordedAt) return a.recordedAt > b.recordedAt
  return a.revision > b.revision
}

export function cloneSentMark(mark: SentMark): SentMark {
  return {
    workspace: mark.workspace,
    carriers: mark.carriers.map((carrier) => ({ documentId: carrier.documentId, heads: [...carrier.heads] })),
  }
}

/** The concrete version whose documents hold this record's write, if any. */
function workspaceOf(record: SerializedEntityIntent): string | null {
  return (record.sent ? record.sent.workspace : record.writtenInWorkspace) ?? null
}

function cloneCarrier(carrier: SentCarrier): SentCarrier {
  return { documentId: carrier.documentId, heads: [...carrier.heads] }
}

/** `marks` with `carriers` given to every field typed through `through` that
 * no flush had expressed yet; undefined when nothing changed. */
function withCarriers(
  marks: Record<string, FieldMark> | undefined, through: number, carriers: readonly SentCarrier[],
): Record<string, FieldMark> | undefined {
  if (!marks || carriers.length === 0) return undefined
  let changed = false
  const next: Record<string, FieldMark> = {}
  for (const [field, mark] of Object.entries(marks)) {
    if (mark.carriers || mark.revision > through) { next[field] = mark; continue }
    next[field] = { ...mark, carriers: carriers.map(cloneCarrier) }
    changed = true
  }
  return changed ? next : undefined
}

/** `marks` with every field typed through `through` flagged written;
 * undefined when nothing changed. */
function withWritten(marks: Record<string, FieldMark> | undefined, through: number): Record<string, FieldMark> | undefined {
  if (!marks) return undefined
  let changed = false
  const next: Record<string, FieldMark> = {}
  for (const [field, mark] of Object.entries(marks)) {
    if (mark.written || mark.revision > through) { next[field] = mark; continue }
    next[field] = { ...mark, written: true }
    changed = true
  }
  return changed ? next : undefined
}

function cloneMarks(marks: Record<string, FieldMark>): Record<string, FieldMark> {
  return Object.fromEntries(Object.entries(marks).map(([field, mark]) => [field, {
    revision: mark.revision, ...(mark.written ? { written: true as const } : {}),
    ...(Array.isArray(mark.carriers) ? { carriers: mark.carriers.map(cloneCarrier) } : {}),
  }]))
}

function cloneIntent(source: SerializedEntityIntent): SerializedEntityIntent {
  const sent = {
    ...(source.sent ? { sent: cloneSentMark(source.sent) } : {}),
    ...(source.fieldMarks ? { fieldMarks: cloneMarks(source.fieldMarks) } : {}),
  }
  if (source.op === 'delete') return { ...source, ...sent }
  return {
    ...source,
    snapshot: stripUndefined(source.snapshot),
    ...(source.baseline !== undefined ? { baseline: stripUndefined(source.baseline) } : {}),
    ...('carryBaseline' in source && source.carryBaseline !== undefined ? { carryBaseline: stripUndefined(source.carryBaseline) } : {}),
    ...sent,
  } as SerializedEntityIntent
}

/** A persisted SENT mark is browser storage, so it is checked before it is trusted. */
export function isSentMark(value: unknown): value is SentMark {
  if (!value || typeof value !== 'object') return false
  const { workspace, carriers } = value as Partial<SentMark>
  return (workspace === null || typeof workspace === 'string')
    && Array.isArray(carriers)
    && carriers.every((carrier) => carrier
      && typeof carrier.documentId === 'string'
      && Array.isArray(carrier.heads)
      && carrier.heads.every((head) => typeof head === 'string'))
}

function isCreation(record: SerializedEntityIntent | undefined): boolean {
  return record?.op === 'upsert' && record.baseline === undefined
}

/**
 * Latest-wins per `kind:id`; a delete replaces a pending upsert and vice versa.
 *
 * Two stages. PENDING is what the crash journal always was: an intention not
 * yet in its carrier's local flush, replayed at boot. SENT is an intention whose
 * carrier was flushed locally but which no server has acknowledged yet (see
 * {@link SentMark}): it is not replayed, not counted, not a debt — it is kept
 * only so that a repoint can put it back ({@link requeueSent}).
 */
export class PendingEntityIntents {
  /** `ownerTabId`: the tab whose holds this journal sets (`keptBy`). */
  private readonly ownerTabId: string
  constructor(ownerTabId: string = entityIntentTabId) {
    this.ownerTabId = ownerTabId
  }

  private revision = 0
  private readonly byWorkspace = new Map<string, Map<string, SerializedEntityIntent>>()
  private readonly sentByWorkspace = new Map<string, Map<string, SerializedEntityIntent>>()
  /** When each SENT intent was marked, on a per-page counter (`sentSequenceNow`);
   * one hydrated from disk was marked in an earlier page, i.e. before every
   * request this page makes, and reads 0. A release round may release only
   * what was marked before it asked: an intent marked during the round has
   * heads the round never asked about (reviewer lens, 2026-10-31). */
  private sentSequence = 0
  private readonly sentAt = new Map<string, number>()
  /** Is a server connected to the sync socket? Installed by the bridge. */
  private connected: () => boolean = () => true
  /** the default-version carry work (3): per workspace key, the version a boot-fallback hold keeps
   * this tab on. Session state, set and cleared by the bridge. */
  private readonly holdingIn = new Map<string, string>()
  /** the default-version carry work (3): records that version's server confirmed during the hold. */
  private readonly heldByWorkspace = new Map<string, Map<string, SerializedEntityIntent>>()
  /** CARRIED records the user edited
   * again, in the new version, before their replay. Merged into the newer
   * record, the carried fields were lost: the next write expresses the store's
   * value, which holds what the new version had, and marks the record
   * written; neither written nor offered. Apart, a record waits until the
   * newer one of its entity has left the pending stage (written, or
   * acknowledged), then is pending again — fresh revision — and replayed
   * conflict-averse against what that write left. Counted as pending. */
  private readonly apartByWorkspace = new Map<string, Map<string, SerializedEntityIntent>>()
  /** Called when an apart record is pending again: the bridge schedules the
   * replays (nothing else would: the pass that saw the entity in flight is
   * over). */
  private carriedReady: () => void = () => {}
  /** Objects and connections, per workspace key. The stages above
   * hold the other kinds only. */
  private readonly ledgerSets = new Map<string, LedgerSet>()

  /** The ledgers of `workspaceKey`; made on first use. */
  ledgers(workspaceKey: string): LedgerSet {
    let set = this.ledgerSets.get(workspaceKey)
    if (!set) {
      set = new LedgerSet(this.ownerTabId, workspaceKey, {
        nextRevision: () => ++this.revision, nextSequence: () => ++this.sentSequence,
        atLeast: (revision) => { this.revision = Math.max(this.revision, revision) },
      })
      this.ledgerSets.set(workspaceKey, set)
    }
    return set
  }

  /** The concrete version the session's documents belong to, null
   * when it cannot name it. Said before every call that records or writes. */
  showing(workspaceKey: string, workspace: string | null): void {
    this.ledgers(workspaceKey).here = workspace
  }

  private folds(workspaceKey: string, stage: 'pending' | 'sent'): SerializedEntityIntent[] {
    return (this.ledgerSets.get(workspaceKey)?.folds() ?? []).flatMap((fold) => (fold.stage === stage ? [fold.intent] : []))
  }
  private foldOf(workspaceKey: string, kind: EntityIntentKind, id: string): ReturnType<LedgerSet['fold']> {
    const set = this.ledgerSets.get(workspaceKey)
    const ledger = set && isEntityPlannerKind(kind) ? set.ledger(kind, id) : undefined
    return ledger ? set!.fold(ledger) : null
  }

  /** The user changed an object or a connection: `before` as it was on screen
   * (undefined: they made it); `passed`: per field, what this page saw
   * replaced in the documents, and what it had shown of a field typed now
   * (`SupersededValues.replaced`). */
  recordTyped(workspaceKey: string, kind: LedgerKind, id: string, snapshot: object, before: object | undefined, baseline?: object, carryBaseline?: object, passed?: Record<string, unknown[]>): number {
    return this.ledgers(workspaceKey).type(kind, id, snapshot as Record<string, unknown>, before as Record<string, unknown> | undefined, {
      baseline: baseline as Record<string, unknown> | undefined, carryBaseline: (carryBaseline ?? baseline) as Record<string, unknown> | undefined,
    }, passed)
  }
  /** A server copy, without the texts the user's screen had seen
   * replaced. `base`: the copy the pending edit was made over;
   * `received`: `SupersededValues.received`. */
  caughtUp<T extends object>(workspaceKey: string, kind: LedgerKind, id: string, copy: T, base: T, received?: object): T {
    return (this.ledgerSets.get(workspaceKey)?.ledger(kind, id)?.caughtUp(copy as Record<string, unknown>, base as Record<string, unknown>, received as Record<string, unknown> | undefined) ?? copy) as T
  }
  /** The user put back an object or a connection they had deleted. */
  recordUndo(workspaceKey: string, kind: LedgerKind, id: string, value: object, view?: DocumentView): Record<string, unknown> {
    return this.ledgers(workspaceKey).undo(kind, id, value as Record<string, unknown>, view)
  }

  /**
   * the default-version carry work (3): the tab is HELD on `workspace` (`landscapeId/versionId`) while
   * the default is another version (the « kept on the version saved on this
   * device » banner). What its server confirms from now on is not forgotten:
   * it is kept (`heldIn`) for the repoint that follows the default, which
   * replays it like any carried work — written where the new version still
   * holds what the user saw, offered back where it holds something else. Null
   * ends the hold (kept records stay kept).
   *
   * Freeze 5: the SENT records of `workspace` are stamped (`keptByHold`),
   * and so is every record marked SENT there while the hold lasts — the part
   * of the hold that is persisted. Null lifts the session's hold and leaves
   * the stamps: a stop is not a decision about them. Returns how many records
   * were stamped now (the caller persists).
   */
  holdReleasesIn(workspaceKey: string, workspace: string | null): number {
    this.ledgers(workspaceKey).holding = workspace
    if (workspace === null) {
      this.holdingIn.delete(workspaceKey)
      return 0
    }
    this.holdingIn.set(workspaceKey, workspace)
    const records = this.sentByWorkspace.get(workspaceKey)
    let stamped = 0
    for (const [key, record] of [...(records ?? [])]) {
      if (record.sent?.workspace !== workspace || record.keptByHold === true) continue
      records!.set(key, { ...record, keptByHold: true, keptBy: this.ownerTabId })
      stamped += 1
    }
    return stamped
  }

  /** Test seam: what a reload leaves in memory for this workspace — nothing
   * (the journal is read back from the disk). */
  __forgetInMemoryForTest(workspaceKey: string): void {
    for (const stage of [this.byWorkspace, this.sentByWorkspace, this.heldByWorkspace, this.apartByWorkspace]) stage.delete(workspaceKey)
    this.holdingIn.delete(workspaceKey)
    this.ledgerSets.delete(workspaceKey)
    for (const key of [...this.sentAt.keys()]) if (key.startsWith(`${workspaceKey}\u0000`)) this.sentAt.delete(key)
  }

  /** What a hold left for `workspace`: records kept there (`heldIn`) and
   * SENT records stamped for it (`keptByHold`). */
  keptFor(workspaceKey: string, workspace: string): number {
    let count = this.ledgerSets.get(workspaceKey)?.keptFor(workspace) ?? 0
    for (const record of this.heldByWorkspace.get(workspaceKey)?.values() ?? []) if (record.heldIn === workspace) count++
    for (const record of this.sentByWorkspace.get(workspaceKey)?.values() ?? []) {
      if (record.keptByHold === true && record.sent?.workspace === workspace) count++
    }
    return count
  }

  /** The version a hold keeps confirmed records for, or null. */
  holdingFor(workspaceKey: string): string | null {
    return this.holdingIn.get(workspaceKey) ?? null
  }

  /**
   * the default-version carry work (G1, architect A1): the default is back on `workspace` before any
   * follow. What the hold kept there is durable in the version that is the
   * default again: forgotten, and the hold ends. Returns how many.
   */
  forgetHeldIn(workspaceKey: string, workspace: string): number {
    if (this.holdingIn.get(workspaceKey) === workspace) this.holdingIn.delete(workspaceKey)
    const held = this.heldByWorkspace.get(workspaceKey)
    const set = this.ledgerSets.get(workspaceKey)
    if (set?.holding === workspace) set.holding = null
    let forgotten = set?.forgetHeldIn(workspace) ?? 0
    for (const [key, record] of [...(held ?? [])]) {
      if (record.heldIn === workspace) { held!.delete(key); forgotten++ }
    }
    if (held?.size === 0) this.heldByWorkspace.delete(workspaceKey)
    // Freeze 5: and the stamps of that version's SENT records — they are
    // ordinary SENT records again, released by their version as before.
    const sent = this.sentByWorkspace.get(workspaceKey)
    for (const [key, record] of [...(sent ?? [])]) {
      if (record.keptByHold !== true || record.sent?.workspace !== workspace) continue
      const { keptByHold: _kept, keptBy: _by, ...unstamped } = record
      sent!.set(key, unstamped as SerializedEntityIntent)
      forgotten++
    }
    return forgotten
  }

  /** How many confirmed records a hold keeps for the next repoint. */
  heldCount(workspaceKey: string): number {
    return (this.heldByWorkspace.get(workspaceKey)?.size ?? 0) + (this.ledgerSets.get(workspaceKey)?.heldCount() ?? 0)
  }

  trackConnection(connected: () => boolean): void {
    this.connected = connected
  }

  /** Install the bridge's replay trigger for records kept apart. */
  onCarriedReady(ready: () => void): void {
    this.carriedReady = ready
  }

  /** A server took the documents of `booted` again: from now on, nothing
   * proves by itself that an earlier edit made there was not delivered. What
   * another version left is not delivered by that. True if it changed one. */
  noteConnected(workspaceKey: string, booted: string): boolean {
    let changed = false
    for (const records of [this.byWorkspace.get(workspaceKey), this.sentByWorkspace.get(workspaceKey)]) {
      for (const [key, record] of [...(records ?? [])]) {
        if (!record.typedOffline || (workspaceOf(record) ?? booted) !== booted) continue
        const { typedOffline: _offline, ...rest } = record
        records!.set(key, rest as SerializedEntityIntent)
        changed = true
      }
    }
    return changed
  }

  /** The upsert just recorded for `kind:id` changed these fields of `before`
   * (undefined: it did not exist). Called beside `recordUpsert`, which keeps
   * what earlier records noted. */
  noteTyped(workspaceKey: string, kind: EntityIntentKind, id: string, before: unknown, durable?: unknown): void {
    const records = this.byWorkspace.get(workspaceKey)
    const key = intentKey(kind, id)
    const record = records?.get(key)
    if (!records || record?.op !== 'upsert') return
    const now = record.snapshot as unknown as Record<string, unknown>
    const old = (before ?? {}) as Record<string, unknown>
    // `durable`: the value the server last projected, when the caller has
    // one (for a diagram field put back to it, the value given up). A field that now equals it is what was received, not typed: after
    // a remote reseed, `before` (the user's own last state) can differ from
    // the store on a field only a colleague changed
    const received = durable as Record<string, unknown> | undefined
    const changed = [...new Set([...Object.keys(now), ...Object.keys(old)])]
      .filter((field) => now[field] !== old[field] && !deepEqualPlain(now[field], old[field]))
      .filter((field) => received === undefined || !deepEqualPlain(now[field], received[field]))
    if (changed.length === 0) return
    const add = (fields: string[] | undefined) => [...new Set([...(fields ?? []), ...changed])]
    const fieldMarks = { ...record.fieldMarks }
    for (const field of changed) fieldMarks[field] = { revision: record.revision }
    records.set(key, {
      ...record, typed: add(record.typed), fieldMarks,
      ...(this.connected() ? {} : { typedOffline: add(record.typedOffline) }),
    })
  }

  /** The high-water revision. Capture BEFORE the durable write; acknowledge
   * through it AFTER, so anything recorded mid-flight keeps its intent. */
  get revisionNow(): number {
    return this.revision
  }

  recordUpsert(
    workspaceKey: string,
    kind: 'object',
    id: string,
    snapshot: C4Object,
    baseline?: C4Object,
    carryFrom?: C4Object,
  ): number
  recordUpsert(
    workspaceKey: string,
    kind: 'connection',
    id: string,
    snapshot: Connection,
    baseline?: Connection,
    carryFrom?: Connection,
  ): number
  recordUpsert(
    workspaceKey: string,
    kind: 'group',
    id: string,
    snapshot: Group,
    baseline?: Group,
  ): number
  recordUpsert(
    workspaceKey: string,
    kind: 'domain',
    id: string,
    snapshot: Domain,
    baseline?: Domain,
  ): number
  recordUpsert(
    workspaceKey: string,
    kind: 'tagSnapshot',
    id: string,
    snapshot: Tag,
    baseline?: Tag,
  ): number
  recordUpsert(
    workspaceKey: string,
    kind: 'decisionRecord',
    id: string,
    snapshot: DecisionRecord,
    baseline?: DecisionRecord,
  ): number
  recordUpsert(
    workspaceKey: string,
    kind: 'comment',
    id: string,
    snapshot: Comment,
    baseline?: Comment,
  ): number
  recordUpsert(
    workspaceKey: string,
    kind: 'flow',
    id: string,
    snapshot: Flow,
    baseline?: Flow,
  ): number
  recordUpsert(
    workspaceKey: string,
    kind: 'diagram',
    id: string,
    snapshot: Diagram,
    baseline?: Diagram,
  ): number
  /** Variable-kind overloads for the capture layers, which iterate kinds
   * generically (the literal overloads above cannot be called with a variable
   * kind, and a cast-through wrapper would defeat the safety it claims). */
  recordUpsert(
    workspaceKey: string,
    kind: SmallCollectionIntentKind,
    id: string,
    snapshot: Group | Domain | Tag | DecisionRecord,
    baseline?: Group | Domain | Tag | DecisionRecord,
  ): number
  recordUpsert(
    workspaceKey: string,
    kind: DiagramCollectionIntentKind,
    id: string,
    snapshot: Comment | Flow,
    baseline?: Comment | Flow,
  ): number
  recordUpsert(
    workspaceKey: string,
    kind: EntityIntentKind,
    id: string,
    snapshot: C4Object | Connection | Group | Domain | Tag | DecisionRecord | Comment | Flow | Diagram,
    baseline?: C4Object | Connection | Group | Domain | Tag | DecisionRecord | Comment | Flow | Diagram,
    carryFrom?: C4Object | Connection,
  ): number {
    if (isEntityPlannerKind(kind)) {
      const before = this.userSnapshot(workspaceKey, kind, id) as object | undefined
      return this.recordTyped(workspaceKey, kind, id, snapshot, before ?? baseline, baseline, carryFrom)
    }
    const revision = ++this.revision
    const key = intentKey(kind, id)
    // A baselined edit over a SENT creation still owes that creation. The
    // record below supersedes it, and as a plain field patch a repoint would
    // replay a patch for an entity the new version never had — which the
    // planners read as "deleted since" and drop. The capture layers ask
    // `pendingCreation`, which covers SENT, but the object/connection capture
    // takes its baseline from the last flush, so the rule lives here, once.
    // Kept as a FLAG beside the baseline, not by dropping the baseline: an
    // ordinary crash replay still merges only the changed fields (reviewer
    // lens, 2026-10-31: dropping it turned crash replays into whole-value
    // writes over a colleague's concurrent edit).
    const sentRecord = this.sentByWorkspace.get(workspaceKey)?.get(key)
    const livePending = this.byWorkspace.get(workspaceKey)?.get(key)
    // A carried record not replayed yet is not this edit's prior: it waits
    // apart (`apartByWorkspace`), and this one starts from what the new
    // version showed.
    if (livePending?.carried === true) this.keepApart(workspaceKey, key, livePending)
    const pendingRecord = livePending?.carried === true ? undefined : livePending
    // a PENDING creation owes its creation just as a SENT one does.
    // Without it an edit made before the creation's write was acknowledged
    // reads, once the entity is proved absent, as "an entity that existed and
    // was deleted since" — and the replay drops the user's creation.
    const createIfAbsent = baseline !== undefined && (
      isCreation(sentRecord)
      || sentRecord?.createIfAbsent === true
      || isCreation(pendingRecord)
      || pendingRecord?.createIfAbsent === true
    )
    const reAdded = (pendingRecord?.op === 'upsert' && pendingRecord.reAdded === true)
      || (sentRecord?.op === 'upsert' && sentRecord.reAdded === true)
    const prior = pendingRecord ?? sentRecord
    // Snapshot and baseline are held BY REF — store entities are immutable
    // (immer), so recording costs no copy; cloning happens at serialization.
    const record = {
      workspaceKey,
      revision,
      recordedAt: Date.now(),
      kind,
      op: 'upsert',
      id,
      snapshot,
      ...(baseline !== undefined ? { baseline } : {}),
      ...(createIfAbsent ? { createIfAbsent: true } : {}),
      ...(reAdded ? { reAdded: true } : {}),
      // The marks go along with their carriers: forgetting the SENT record
      // must not forget which flush SENT which field (correctness review B1).
      ...(prior?.typed ? { typed: prior.typed } : {}),
      ...(prior?.fieldMarks ? { fieldMarks: prior.fieldMarks } : {}),
      ...(prior?.typedOffline ? { typedOffline: prior.typedOffline } : {}),
    } as SerializedEntityIntent
    this.records(workspaceKey).set(key, record)
    this.forgetSent(workspaceKey, key)
    return revision
  }

  /** Flag the pending upsert of `kind:id` as a RE-ADD over a tombstone
   * (`EntityIntentBase.reAdded`). Persisted with the record. */
  markReAdded(workspaceKey: string, kind: EntityIntentKind, id: string): void {
    if (isEntityPlannerKind(kind)) {
      const value = this.userSnapshot(workspaceKey, kind, id)
      if (value) this.recordUndo(workspaceKey, kind, id, value as object)
      return
    }
    const records = this.byWorkspace.get(workspaceKey)
    const key = intentKey(kind, id)
    const record = records?.get(key)
    if (records && record?.op === 'upsert' && record.reAdded !== true) records.set(key, { ...record, reAdded: true })
  }

  recordDelete(
    workspaceKey: string,
    kind: EntityIntentKind,
    id: string,
    meta?: { diagramId?: string; seen?: object; goesWith?: string[] },
  ): number {
    if (isEntityPlannerKind(kind)) return this.ledgers(workspaceKey).remove(kind, id, meta?.seen as Record<string, unknown> | undefined, meta?.goesWith)
    const revision = ++this.revision
    const record: EntityDeleteIntent = {
      workspaceKey,
      revision,
      recordedAt: Date.now(),
      kind,
      op: 'delete',
      id,
      ...(meta?.diagramId !== undefined ? { diagramId: meta.diagramId } : {}),
    }
    const key = intentKey(kind, id)
    this.records(workspaceKey).set(key, record)
    this.forgetSent(workspaceKey, key)
    // The user deleted the entity themselves: the edit carried for it is moot.
    this.forgetApart(workspaceKey, key)
    return revision
  }

  /**
   * Stamp intents that a durable write just EXPRESSED with that write's batchId
   * (the same id `writeEditsShards` pushes into the shard's `writeBatchIds`).
   * Only intents at `revision <= throughRevision` are stamped — a newer intent
   * for the same entity was not part of this write. Persist promptly after: the
   * stamp is only useful if it survives a crash that outruns the acknowledgement.
   */
  markWritten(
    workspaceKey: string,
    kind: EntityIntentKind,
    ids: readonly string[],
    throughRevision: number,
    batchId: string,
    workspace: string | null = null,
  ): void {
    if (isEntityPlannerKind(kind)) {
      const set = this.ledgers(workspaceKey)
      set.here = workspace
      for (const id of ids) set.markWritten(kind, id, throughRevision, { batch: batchId })
      return
    }
    const records = this.byWorkspace.get(workspaceKey)
    if (!records) return
    for (const id of ids) {
      const key = intentKey(kind, id)
      const record = records.get(key)
      if (!record) continue
      const fieldMarks = withWritten(record.fieldMarks, throughRevision)
      if (record.revision <= throughRevision) {
        const { writtenInWorkspace: _before, ...rest } = record
        records.set(key, {
          ...rest, writtenInBatchId: batchId, ...(workspace !== null ? { writtenInWorkspace: workspace } : {}),
          ...(fieldMarks ? { fieldMarks } : {}),
        } as SerializedEntityIntent)
      } else if (fieldMarks) records.set(key, { ...record, fieldMarks })
    }
  }

  /** The value of each id, as typed through `throughRevision`, is now in the
   * version's documents: from then on it may sync, SENT or not. Flags the
   * marks only (`markWritten` also stamps the batch, which only the object and
   * connection overlays use). Called right after the `handle.change`, in the
   * same task, with ids a value check found written (correctness review of
   * v22: every kind but objects and connections was never flagged, so
   * `noteDetached` could force a field that had already synced). */
  noteWritten(workspaceKey: string, kind: EntityIntentKind, ids: readonly string[], throughRevision: number): void {
    const records = this.byWorkspace.get(workspaceKey)
    if (!records) return
    for (const id of ids) {
      const key = intentKey(kind, id)
      const record = records.get(key)
      const fieldMarks = record && withWritten(record.fieldMarks, throughRevision)
      if (record && fieldMarks) records.set(key, { ...record, fieldMarks })
    }
  }

  /** The tab stopped sending to the version it booted (a repoint detached
   * it): a typed field not yet written into that version's documents can no
   * longer reach its server, whenever the write happens. It is from now on
   * one typed with no server connected (a field still in
   * the write debounce when the binding frame arrived was replayed
   * conflict-averse, and dropped where the new version differed). A field
   * already written may have synced: it keeps its own proof. Lasts while the
   * tab stays detached: if the default comes back, `noteConnected` clears
   * `typedOffline` and the field is plainly typed again. True if one
   * changed. */
  noteDetached(workspaceKey: string): boolean {
    const records = this.byWorkspace.get(workspaceKey)
    let changed = false
    for (const [key, record] of [...records ?? []]) {
      const fields = Object.entries(record.fieldMarks ?? {})
        .filter(([, mark]) => !mark.written && !mark.carriers).map(([field]) => field)
      const offline = [...new Set([...record.typedOffline ?? [], ...fields])]
      if (offline.length === (record.typedOffline?.length ?? 0)) continue
      records!.set(key, { ...record, typedOffline: offline })
      changed = true
    }
    return changed
  }

  /** Every record of the journal, whatever its stage, objects and connections
   * folded into one each. To inspect: what is stored is `serialize`. */
  folded(workspaceKey: string): SerializedEntityIntent[] {
    return [...this.serialize(workspaceKey).filter((entry) => !isLedgerEntry(entry)),
      ...(this.ledgerSets.get(workspaceKey)?.folds() ?? []).map(({ intent }) => structuredClone(intent))]
  }

  hasPending(workspaceKey: string): boolean {
    return this.pendingCount(workspaceKey) > 0
  }

  /** Whether a live intent exists for this exact entity — the leading-edge
   * persist decision: a NEW key gets an immediate IndexedDB write, only
   * re-records of an already-journaled entity may coalesce. */
  has(workspaceKey: string, kind: EntityIntentKind, id: string): boolean {
    if (isEntityPlannerKind(kind)) return this.foldOf(workspaceKey, kind, id)?.stage === 'pending'
    return this.byWorkspace.get(workspaceKey)?.has(intentKey(kind, id)) ?? false
  }

  /** The pending intent's op, or null. An OP FLIP (upsert replacing a pending
   * delete, or vice versa) must persist immediately even though the key is
   * not new: until the write lands, the DISK holds the opposite op, and a
   * hard kill inside the coalescing window would replay a delete of an
   * entity the user just restored. */
  /** The last state of `kind:id` this browser's user recorded and the server
   * has not confirmed yet, or undefined. A capture compares a new edit to it
   * before the durable value: after a remote reseed, the durable value can be
   * a colleague's, and the difference from it is not what the user typed
   *. */
  userSnapshot(workspaceKey: string, kind: EntityIntentKind, id: string): unknown {
    if (isEntityPlannerKind(kind)) {
      const intent = this.foldOf(workspaceKey, kind, id)?.intent
      return intent?.op === 'upsert' ? intent.snapshot : undefined
    }
    const key = intentKey(kind, id)
    const record = this.byWorkspace.get(workspaceKey)?.get(key) ?? this.sentByWorkspace.get(workspaceKey)?.get(key)
    return record?.op === 'upsert' ? record.snapshot : undefined
  }

  /** The last value of an object/connection its PENDING upsert
   * believed durable (`replayBaselineOf`), or undefined: no pending upsert,
   * a creation (no baseline), or a carried record (planned apart).
   * Read-only. */
  replayBaseline(workspaceKey: string, kind: 'object' | 'connection', id: string): Record<string, unknown> | undefined {
    const fold = this.foldOf(workspaceKey, kind, id)
    return fold?.stage === 'pending' ? replayBaselineOf(fold.intent) : undefined
  }

  /** The pending upsert of `kind:id` was rebased by
   * a seed (no overlay entry) from `editBase` onto `remote`, a newer server
   * copy: `local` was the pending value before that rebase. The carry
   * baseline follows the seed's OWN decision, field by field: a field the
   * seed kept as this tab's (`local` differs from `editBase`,
   * `rebaseDirtyOverRemote`) keeps its carry value; every other field takes
   * `remote`'s, as the edit did. So a field nobody typed here that a
   * colleague changed is not read as typed by a later carry; a field
   * this series wrote keeps its written value as the carry's start, not the
   * merge baseline's. The record's SNAPSHOT
   * is rebased the same way (a field the seed moved takes `remote`'s value,
   * as the next keystroke's capture would record it): a carry reads the
   * snapshot against the carry baseline, and the seed puts its value into
   * the store with no capture, so until the user typed again a moved field
   * read as this tab's stale value over the colleague's
   * (measured, 21/12/2026). And the MERGE baseline moves the same way (a crash replay
   * merges the snapshot against it): with the snapshot alone moved, a crash
   * replay read every moved field a colleague had changed as typed here and
   * wrote that older value over the colleague's later one. So the seed, a later carry and a crash replay
   * count the same fields as this tab's, before and after the next
   * keystroke. Measuring "typed" any other way
   * disagreed with the seed: against the carry baseline alone, a
   * colleague's later change to a field this tab wrote was overwritten in
   * the new version with no review row (driven through
   * a real carry, 21/12/2026); against the merge baseline as well, a field
   * the seed moved to a colleague's value kept a stale carry value, and at a
   * carry the colleague's value read as this tab's — written into the new
   * version as this tab's edit, or offered as "mine" in a review row.
   * No-op for anything `replayBaseline`
   * would not answer. */
  advanceCarryBaseline(workspaceKey: string, kind: 'object' | 'connection', id: string, remote: unknown, local: unknown, editBase: unknown): void {
    const set = this.ledgerSets.get(workspaceKey)
    const record = set?.lastText(kind, id)
    const merge = record?.baseline
    const carry = record?.carryBaseline ?? merge
    if (!record || merge === undefined || carry === undefined) return
    const mine = stripUndefined(local as Record<string, unknown>) as Record<string, unknown>
    const base = stripUndefined(editBase as Record<string, unknown>) as Record<string, unknown>
    const theirs = stripUndefined(remote as Record<string, unknown>) as Record<string, unknown>
    const snapshot = stripUndefined(record.snapshot)
    const next: Record<string, unknown> = { ...theirs }
    const rebased: Record<string, unknown> = { ...theirs }
    const seen: Record<string, unknown> = { ...theirs }
    for (const field of new Set([...Object.keys(mine), ...Object.keys(base)])) {
      if (deepEqualPlain(mine[field], base[field])) continue
      if (field in carry) next[field] = carry[field]
      else delete next[field]
      if (field in snapshot) rebased[field] = snapshot[field]
      else delete rebased[field]
      if (field in merge) seen[field] = merge[field]
      else delete seen[field]
    }
    if (deepEqualPlain(next, carry) && deepEqualPlain(rebased, snapshot) && deepEqualPlain(seen, merge)) return
    set!.rebase(kind, id, { snapshot: rebased, baseline: seen, carryBaseline: next })
  }

  pendingOp(workspaceKey: string, kind: EntityIntentKind, id: string): 'upsert' | 'delete' | null {
    const key = intentKey(kind, id)
    if (isEntityPlannerKind(kind)) return this.foldOf(workspaceKey, kind, id)?.intent.op ?? null
    return this.byWorkspace.get(workspaceKey)?.get(key)?.op
      ?? this.sentByWorkspace.get(workspaceKey)?.get(key)?.op
      ?? null
  }

  /** True while the pending intent for this entity is an UPSERT with no
   * baseline — a CREATION not yet acknowledged. A later edit of the same
   * entity must RE-RECORD AS A CREATION (full snapshot, no baseline): since
   * the journal is latest-wins per key, recording it as a baselined edit
   * would REPLACE the creation intent with a field patch whose replay only
   * asserts the newly changed fields — the entity itself would never be
   * recreated.
   *
   * A SENT creation counts, for both kinds of caller. The capture layers keep
   * re-recording the full snapshot, so a new diagram's journaled value carries
   * the composition and layouts it gained after its first flush (measured
   * 2026-10-31: the creation was acked at the registry shard's flush, BEFORE the
   * drag, with `objectIds: []`). And the create-then-delete retirements
   * (`acknowledge` below) still see a creation the server may never have had. */
  pendingCreation(workspaceKey: string, kind: EntityIntentKind, id: string): boolean {
    const key = intentKey(kind, id)
    if (isEntityPlannerKind(kind)) return isCreation(this.foldOf(workspaceKey, kind, id)?.intent)
    const record = this.byWorkspace.get(workspaceKey)?.get(key)
    if (record) return isCreation(record)
    return isCreation(this.sentByWorkspace.get(workspaceKey)?.get(key))
  }

  pendingCount(workspaceKey: string): number {
    return (this.byWorkspace.get(workspaceKey)?.size ?? 0) + (this.apartByWorkspace.get(workspaceKey)?.size ?? 0)
      + this.folds(workspaceKey, 'pending').length + (this.ledgerSets.get(workspaceKey)?.parkedCount ?? 0)
  }

  /** How many carried records wait apart for a newer record of their entity. */
  apartCount(workspaceKey: string): number {
    return this.apartByWorkspace.get(workspaceKey)?.size ?? 0
  }

  pending(workspaceKey: string): SerializedEntityIntent[] {
    return [...(this.byWorkspace.get(workspaceKey)?.values() ?? []), ...this.folds(workspaceKey, 'pending')]
      .sort((left, right) => left.revision - right.revision)
  }

  /**
   * Forget intents outright: matching kind, id in `ids`, and revision ≤
   * `throughRevision` (captured before the write). An intent re-recorded during
   * the flight has a higher revision and survives. Op-agnostic on purpose:
   * whichever op was current at capture time is the one the write expressed.
   *
   * SENT entries go too. Every caller here has a reason that outlives the
   * server's answer — the planner found the value already held, the diagram is
   * gone, a creation was deleted before anything held it — and a SENT entry left
   * behind would come back on a repoint: a create-then-delete would resurrect.
   * A carrier's local flush is NOT such a reason; that is {@link markSent}.
   */
  acknowledge(
    workspaceKey: string,
    kind: EntityIntentKind,
    ids: readonly string[],
    throughRevision: number,
  ): void {
    if (isEntityPlannerKind(kind)) {
      for (const id of ids) this.ledgerSets.get(workspaceKey)?.acknowledge(kind, id, throughRevision)
      return
    }
    const records = this.byWorkspace.get(workspaceKey)
    const sent = this.sentByWorkspace.get(workspaceKey)
    for (const id of ids) {
      const key = intentKey(kind, id)
      const record = records?.get(key)
      if (record && record.revision <= throughRevision) {
        records!.delete(key)
        this.releaseApart(workspaceKey, key, record)
      }
      const sentRecord = sent?.get(key)
      if (sentRecord && sentRecord.revision <= throughRevision) this.forgetSent(workspaceKey, key)
    }
    if (records?.size === 0) this.byWorkspace.delete(workspaceKey)
  }

  /**
   * The carrier's LOCAL flush expressed these intents: move them to SENT, with
   * the carriers' heads and the concrete workspace they belong to. Same
   * revision rule as `acknowledge`. Returns how many moved.
   */
  markSent(
    workspaceKey: string,
    kind: EntityIntentKind,
    ids: readonly string[],
    throughRevision: number,
    mark: SentMark,
    /** Objects and connections: the caller read them in the carriers, whether
     * or not a write of this page expressed them. False: only what this
     * page's writes noted (`LedgerSet.markSent`). */
    assert = true,
  ): number {
    if (isEntityPlannerKind(kind)) {
      return ids.filter((id) => this.ledgerSets.get(workspaceKey)?.markSent(kind, id, throughRevision, mark, assert)).length
    }
    const records = this.byWorkspace.get(workspaceKey)
    if (!records) return 0
    let moved = 0
    for (const id of ids) {
      const key = intentKey(kind, id)
      const record = records.get(key)
      if (!record) continue
      // The flush expressed every field typed through `throughRevision`, in
      // these carriers — also for a record typed into again since, which stays
      // PENDING (correctness review B1-bis: typing without a pause left the
      // delivered field with no carrier to ask about).
      const fieldMarks = withCarriers(record.fieldMarks, throughRevision, mark.carriers)
      if (record.revision > throughRevision) {
        if (fieldMarks) records.set(key, { ...record, fieldMarks })
        continue
      }
      records.delete(key)
      // A carried intent that reached a carrier of the new version is an
      // ordinary SENT one again: its replay already was conflict-averse.
      const { carried: _carried, carriedFrom: _from, undelivered: _undelivered, keptByHold: _kept, keptBy: _by, ...uncarried } = record
      const held = mark.workspace !== null && this.holdingIn.get(workspaceKey) === mark.workspace
      this.sentRecords(workspaceKey).set(key, {
        ...uncarried, ...(fieldMarks ? { fieldMarks } : {}), sent: cloneSentMark(mark),
        ...(held ? { keptByHold: true, keptBy: this.ownerTabId } : {}),
      } as SerializedEntityIntent)
      this.sentAt.set(sentKey(workspaceKey, key), ++this.sentSequence)
      moved += 1
      this.releaseApart(workspaceKey, key, record)
    }
    if (records.size === 0) this.byWorkspace.delete(workspaceKey)
    return moved
  }

  /** The SENT-mark counter, for a release round to capture BEFORE it asks. */
  get sentSequenceNow(): number {
    return this.sentSequence
  }

  /** The named workspaces SENT intents are tagged with (null excluded). */
  sentWorkspaces(workspaceKey: string): string[] {
    const workspaces = new Set<string>(this.ledgerSets.get(workspaceKey)?.sentWorkspaces())
    for (const record of this.sentByWorkspace.get(workspaceKey)?.values() ?? []) {
      if (typeof record.sent?.workspace === 'string') workspaces.add(record.sent.workspace)
    }
    return [...workspaces]
  }

  /** How many SENT intents wait for the server. Diagnostics only: SENT is not a
   * durability debt — the badge's witness is the durable-heads ledger. */
  sentCount(workspaceKey: string): number {
    return (this.sentByWorkspace.get(workspaceKey)?.size ?? 0) + this.folds(workspaceKey, 'sent').filter(({ heldIn }) => heldIn === undefined).length
  }

  /**
   * One carrier per document for the SENT intents of `workspace`: the heads of
   * its MOST RECENT capture. A carrier's heads are read after its local flush,
   * and a document's local history only grows, so the latest capture descends
   * from every earlier one — a server that holds it holds them all. (Asking with
   * the union instead would grow with the journal, and the endpoint refuses the
   * whole request past 512 heads per document or on a repeated id.)
   */
  /** Every carrier of `workspace`'s SENT intents, each record's own, without
   * duplicates: what a repoint asks one by one when the union of a document's
   * heads is not durable, to learn WHICH edits did not arrive. */
  sentRecordCarriers(workspaceKey: string, workspace: string): SentCarrier[] {
    const seen = new Map<string, SentCarrier>()
    for (const record of [
      ...this.sentByWorkspace.get(workspaceKey)?.values() ?? [],
      ...this.byWorkspace.get(workspaceKey)?.values() ?? [],
    ]) {
      if (workspaceOf(record) !== workspace) continue
      const marked = Object.values(record.fieldMarks ?? {}).flatMap((mark) => mark.carriers ?? [])
      for (const carrier of [...record.sent?.carriers ?? [], ...marked]) {
        seen.set(carrierKey(carrier), { documentId: carrier.documentId, heads: [...carrier.heads].sort() })
      }
    }
    return [...seen.values()]
  }

  sentCarriers(
    workspaceKey: string,
    workspace: string | null,
    throughSequence: number = Number.POSITIVE_INFINITY,
  ): SentCarrier[] {
    // The ledgers and the other families are not dated alike after a reload:
    // the last of each is asked, in one question per document.
    const typed = new Map<string, { order: number; carrier: SentCarrier }>()
    const latest = new Map<string, { order: [number, number]; carrier: SentCarrier }>()
    const set = this.ledgerSets.get(workspaceKey)
    for (const out of set?.unproved(workspace, throughSequence) ?? []) {
      const order = set!.sequence(out)
      for (const carrier of out.carriers) {
        const held = typed.get(carrier.documentId)
        if (!held || order > held.order) typed.set(carrier.documentId, { order, carrier })
      }
    }
    for (const [key, record] of this.sentByWorkspace.get(workspaceKey) ?? []) {
      if (!releasableIn(record, workspace)) continue
      const sequence = this.sentAt.get(sentKey(workspaceKey, key)) ?? 0
      if (sequence > throughSequence) continue
      const order: [number, number] = [sequence, record.revision]
      for (const carrier of record.sent!.carriers) {
        const held = latest.get(carrier.documentId)
        if (!held || order[0] > held.order[0] || (order[0] === held.order[0] && order[1] > held.order[1])) {
          latest.set(carrier.documentId, { order, carrier })
        }
      }
    }
    return [...new Set([...typed.keys(), ...latest.keys()])].map((documentId) => ({
      documentId,
      heads: [...new Set([...typed.get(documentId)?.carrier.heads ?? [], ...latest.get(documentId)?.carrier.heads ?? []])],
    }))
  }

  /**
   * Retire the SENT intents of `workspace` whose every carrier the server
   * acknowledged. `durable` answers for one carrier at its recorded heads; it
   * must be a POSITIVE server answer (see {@link SentMark}). A SENT intent with
   * no carrier is released at once — there is nothing to prove, which is the
   * behaviour every intent had before this stage existed.
   *
   * `throughSequence` is `sentSequenceNow` captured BEFORE the request whose
   * answers `durable` reads: an intent marked after it carries heads the
   * request never named. A SENT intent tagged `null` (a session that could not
   * name its workspace) is releasable in any workspace — asked there, a
   * document of another version answers `durable: false`, never a false yes.
   * Returns how many were released.
   */
  releaseSent(
    workspaceKey: string,
    workspace: string | null,
    durable: (carrier: SentCarrier) => boolean,
    throughSequence: number = Number.POSITIVE_INFINITY,
    /** Objects and connections: `LedgerSet.confirm`. */
    had?: (out: Output) => boolean,
  ): number {
    const records = this.sentByWorkspace.get(workspaceKey)
    let released = this.ledgerSets.get(workspaceKey)?.confirm(workspace, durable, throughSequence, had) ?? 0
    if (!records) return released
    for (const [key, record] of [...records]) {
      if (!releasableIn(record, workspace)) continue
      if ((this.sentAt.get(sentKey(workspaceKey, key)) ?? 0) > throughSequence) continue
      if (!record.sent!.carriers.every(durable)) continue
      if (record.keptByHold === true || this.holdingIn.get(workspaceKey) === record.sent!.workspace) this.keepHeld(workspaceKey, key, record)
      this.forgetSent(workspaceKey, key)
      released += 1
    }
    return released
  }

  /**
   * A repoint: the session now writes into `bootedWorkspace`, and every SENT
   * intent of ANOTHER named workspace was expressed only in documents nobody
   * opens any more. Put them back to PENDING, CARRIED, so the ordinary replays
   * plan them — conflict-averse — against the booted workspace's witnesses.
   * Each gets a fresh revision (an ack captured before the move must not
   * retire it) and loses its `writtenInBatchId`, which names a batch in the
   * OLD version's overlay shard. SENT intents with no workspace (`null`) are
   * left alone: nothing says they belong elsewhere. The same for a PENDING
   * intent already written into another version (`writtenInWorkspace`): the
   * session ended between its write and its SENT mark. Written into the old
   * version's documents, it may have synced: nothing proves otherwise.
   *
   * What the replay writes whatever the new version holds (`undelivered`):
   * the fields typed while no server was connected (`typedOffline`), and
   * those whose OWN carriers — the flush that SENT that field — the old
   * version's server read and found absent (`missing`: `missing: true`, never
   * a bare `durable: false`; absent when it read them, which is all the new
   * version needs: the fork copied before). Every other field is replayed
   * conflict-averse. Afterwards only those fields stay typed: a second move
   * decides again, from the new version's own carriers (review I-a).
   *
   * `left` is the version a FOLLOW has just left, when the
   * bridge knows it. A record with no workspace was then typed while the tab
   * showed `left` (under the « waiting » banner its write may be untagged: the
   * session could no longer name its documents), so it is carried from there
   * — the field-merge rule decides each field — instead of being taken by the new version for
   * its own and written over a colleague's value.
   * Returns the requeued `kind:id` keys.
   */
  requeueSent(workspaceKey: string, bootedWorkspace: string, missing: ProvedMissing = () => false, left: string | null = null): string[] {
    this.foldHeld(workspaceKey, bootedWorkspace)
    const requeued: string[] = this.ledgers(workspaceKey).arrive(bootedWorkspace, left)
    for (const [key, record] of [
      ...(this.sentByWorkspace.get(workspaceKey) ?? []),
      ...(this.byWorkspace.get(workspaceKey) ?? []),
    ]) {
      const workspace = workspaceOf(record) ?? (left !== null && left !== bootedWorkspace ? left : null)
      if (workspace === null || workspace === bootedWorkspace) continue
      const fields = new Set(record.typedOffline)
      for (const [field, mark] of Object.entries(record.fieldMarks ?? {})) {
        if (mark.carriers?.some((carrier) => missing(workspace, carrier))) fields.add(field)
      }
      const undelivered = fields.size > 0 ? [...fields] : undefined
      this.forgetSent(workspaceKey, key)
      const {
        sent: _sent, writtenInBatchId: _batch, writtenInWorkspace: _in, undelivered: _before,
        typed: _typed, fieldMarks: _marks, carriedTyped: _carriedTyped, keptByHold: _kept, keptBy: _by, ...rest
      } = record
      const carriedTyped = [...new Set([...record.carriedTyped ?? [], ...record.typed ?? [], ...fields])]
      const revision = ++this.revision
      this.records(workspaceKey).set(key, {
        ...rest, carried: true, revision, carriedFrom: rest.carriedFrom ?? workspace,
        // Always set, even empty: a record nobody typed (a re-expression from
        // a stale store) must not read as "every field typed", the rule kept
        // for records an older build carried — offered, it would erase a
        // colleague's value (the record of a stale store was measured in the
        // browser, an internal measurement record; the erasure is the planner's rule, unit-tested).
        carriedTyped,
        ...(undelivered ? {
          undelivered, typed: undelivered,
          fieldMarks: Object.fromEntries(undelivered.map((field) => [field, { revision }])),
        } : {}),
      } as SerializedEntityIntent)
      requeued.push(key)
    }
    return requeued
  }

  /**
   * the static-plane reaper: the server REAPED these documents — retired overlay
   * segments of a summary workspace, past their retention and its floor
   * (`server/src/readModel/staticPlaneReaper.ts`). A SENT intent one of them
   * carries can never be proven durable there, and what it holds that the
   * server lacks was written while this tab was away. Put it back PENDING and
   * CARRIED, exactly like a repoint ({@link requeueSent}), so the
   * conflict-averse replay (`planCarriedUpsert`) writes it into the current
   * head wherever nobody changed the field since — the later edit of another
   * user wins. Fresh revision, and — unlike a repoint — the `writtenInBatchId`
   * is KEPT: the batch belongs to THIS workspace, the server keeps its
   * acknowledgement across the reap, and the replay asks it first
   * (`landedBatchIds`): a batch the server already applied or parked in its
   * conflict register is satisfied without comparing values, so a colleague's
   * later edit is never re-asserted over (review M1). Returns the requeued
   * `kind:id` keys.
   */
  requeueSentCarriedBy(workspaceKey: string, documentIds: ReadonlySet<string>): string[] {
    const records = this.sentByWorkspace.get(workspaceKey)
    if (documentIds.size === 0) return []
    const requeued: string[] = this.ledgerSets.get(workspaceKey)?.reap(documentIds) ?? []
    for (const [key, record] of [...records ?? []]) {
      if (!record.sent?.carriers.some((carrier) => documentIds.has(carrier.documentId))) continue
      this.forgetSent(workspaceKey, key)
      const { sent: _sent, undelivered: _before, keptByHold: _kept, keptBy: _by, ...rest } = record
      this.records(workspaceKey).set(key, {
        ...rest, carried: true, revision: ++this.revision,
        ...(rest.carriedFrom ?? record.sent?.workspace ? { carriedFrom: rest.carriedFrom ?? record.sent?.workspace } : {}),
      } as SerializedEntityIntent)
      requeued.push(key)
    }
    return requeued
  }

  serialize(workspaceKey: string): SerializedEntityIntent[] {
    // stripUndefined both deep-copies (the live ref must not be shared with
    // IndexedDB's structured clone) and normalizes to exactly what the Automerge
    // write path persists — so a hydrated snapshot compares equal to the doc
    // value it produced. SENT intents ride in the same array, marked.
    const own = [...(this.byWorkspace.get(workspaceKey)?.values() ?? [])].sort((left, right) => left.revision - right.revision)
    const sent = [...(this.sentByWorkspace.get(workspaceKey)?.values() ?? [])]
      .sort((left, right) => left.revision - right.revision)
    const held = [...(this.heldByWorkspace.get(workspaceKey)?.values() ?? [])]
    const apart = [...(this.apartByWorkspace.get(workspaceKey)?.values() ?? [])]
      .map((record) => ({ ...cloneIntent(record), apart: true }) as SerializedEntityIntent)
    return [...[...own, ...sent, ...held].map(cloneIntent), ...apart,
      ...(this.ledgerSets.get(workspaceKey)?.serialize() ?? []) as unknown as SerializedEntityIntent[]]
  }

  hydrate(
    workspaceKey: string,
    serialized: readonly SerializedEntityIntent[] | undefined,
    /** The storage key they come from: names the records of a v4 entry. */
    sourceKey = 'v4',
  ): void {
    if (!serialized?.length) return
    const forLedgers = serialized.filter((source) => source.workspaceKey === workspaceKey && isLedgerEntry(source))
    if (forLedgers.length > 0) this.ledgers(workspaceKey).hydrate(forLedgers, sourceKey)
    for (const source of serialized) {
      if (source.workspaceKey !== workspaceKey || isLedgerEntry(source)) continue
      const key = intentKey(source.kind, source.id)
      // A carried record kept apart: beside
      // the stages too, until the newer record of its entity leaves.
      if (source.apart === true) {
        const { apart: _apart, ...kept } = source
        const waiting = this.apartByWorkspace.get(workspaceKey)?.get(key)
        if (!waiting || newerThan(kept as SerializedEntityIntent, waiting)) {
          this.apartRecords(workspaceKey).set(key, cloneIntent(kept as SerializedEntityIntent))
        }
        this.revision = Math.max(this.revision, source.revision)
        continue
      }
      // the default-version carry work (3): a record a hold kept lives beside the stages: it is
      // confirmed where it was written, and owed elsewhere.
      if (typeof source.heldIn === 'string' && isSentMark(source.sent)) {
        const held = this.heldByWorkspace.get(workspaceKey)?.get(key)
        if (!held || newerThan(source, held)) this.heldRecords(workspaceKey).set(key, cloneIntent(source))
        this.revision = Math.max(this.revision, source.revision)
        continue
      }
      // A key lives in ONE stage. Never let a stale entry (own disk state, or an
      // adopted sibling tab's) clobber a NEWER one already held in either.
      const existing = this.byWorkspace.get(workspaceKey)?.get(key)
        ?? this.sentByWorkspace.get(workspaceKey)?.get(key)
      // Freeze 6 (lens 5, N1): two copies SENT to one version keep the hold
      // either of them carries, whichever copy wins (a tie keeps the first
      // adopted, an order the registry decides).
      const sameSend = existing !== undefined && isSentMark(existing.sent) && isSentMark(source.sent)
        && existing.sent.workspace !== null && existing.sent.workspace === source.sent.workspace
      if (existing && !newerThan(source, existing)) {
        if (sameSend && source.keptByHold === true && existing.keptByHold !== true) {
          this.sentRecords(workspaceKey).set(key, { ...existing, keptByHold: true, keptBy: existing.keptBy ?? source.keptBy })
        }
        continue
      }
      // Checked BEFORE the clone, which would throw on it and abort the whole
      // adoption. A malformed mark cannot be released or requeued: keep the
      // intent PENDING, which is what it was before the stage existed.
      const { sent: mark, ...unmarked } = source
      const clone = cloneIntent(
        (isSentMark(mark)
          ? (sameSend && existing?.keptByHold === true ? { ...source, keptByHold: true, keptBy: source.keptBy ?? existing.keptBy } : source)
          : unmarked) as SerializedEntityIntent,
      )
      if (clone.sent) {
        this.byWorkspace.get(workspaceKey)?.delete(key)
        this.sentRecords(workspaceKey).set(key, clone)
      } else {
        this.forgetSent(workspaceKey, key)
        this.records(workspaceKey).set(key, clone)
      }
      this.revision = Math.max(this.revision, source.revision)
    }
    // An apart record whose newer record did not come back (acknowledged
    // before the persist) is pending again.
    // Against the SENT record of the same key when that one came back (its
    // retyped fields leave the carry, as `markSent` does: correctness N-2).
    for (const key of [...this.apartByWorkspace.get(workspaceKey)?.keys() ?? []]) {
      this.releaseApart(workspaceKey, key, this.sentByWorkspace.get(workspaceKey)?.get(key))
    }
  }

  /** drop from memory the intents a `current` session adopted
   * from a deep link of a version other than `workspace` (pinned): their copy
   * stays in that version's namespace, and holding them would carry them into
   * `workspace` (`carryRepointedWork`). Returns how many. */
  forgetPinnedElsewhere(workspaceKey: string, workspace: string): number {
    let dropped = this.ledgerSets.get(workspaceKey)?.discard((record) => pinnedElsewhere(record, workspace)) ?? 0
    const records = this.byWorkspace.get(workspaceKey)
    for (const [key, record] of [...(records ?? [])]) {
      if (pinnedElsewhere(record, workspace)) { records!.delete(key); dropped++ }
    }
    if (records?.size === 0) this.byWorkspace.delete(workspaceKey)
    // An apart record behind a dropped pending one is pending again (architect A11).
    for (const key of [...this.apartByWorkspace.get(workspaceKey)?.keys() ?? []]) {
      if (!pinnedElsewhere(this.apartByWorkspace.get(workspaceKey)!.get(key)!, workspace)) this.releaseApart(workspaceKey, key)
    }
    for (const [key, record] of [...(this.sentByWorkspace.get(workspaceKey) ?? [])]) {
      if (pinnedElsewhere(record, workspace)) { this.forgetSent(workspaceKey, key); dropped++ }
    }
    for (const [key, record] of [...(this.apartByWorkspace.get(workspaceKey) ?? [])]) {
      if (pinnedElsewhere(record, workspace)) { this.forgetApart(workspaceKey, key); dropped++ }
    }
    return dropped
  }

  private records(workspaceKey: string): Map<string, SerializedEntityIntent> {
    let records = this.byWorkspace.get(workspaceKey)
    if (!records) {
      records = new Map()
      this.byWorkspace.set(workspaceKey, records)
    }
    return records
  }

  private sentRecords(workspaceKey: string): Map<string, SerializedEntityIntent> {
    let records = this.sentByWorkspace.get(workspaceKey)
    if (!records) {
      records = new Map()
      this.sentByWorkspace.set(workspaceKey, records)
    }
    return records
  }

  private heldRecords(workspaceKey: string): Map<string, SerializedEntityIntent> {
    let records = this.heldByWorkspace.get(workspaceKey)
    if (!records) {
      records = new Map()
      this.heldByWorkspace.set(workspaceKey, records)
    }
    return records
  }

  /** Keep a record the held version confirmed. Two of the same entity make
   * one: the latest value of every field the user typed, over the value the
   * user saw BEFORE the first (so the new version, which holds that one, is
   * written rather than taken for someone else's later work). */
  private keepHeld(workspaceKey: string, key: string, record: SerializedEntityIntent): void {
    const held = this.heldRecords(workspaceKey)
    const older = held.get(key)
    const { keptByHold: _kept, ...kept } = cloneIntent(record)
    held.set(key, mergeHeld(older, { ...kept, heldIn: record.sent!.workspace ?? undefined, keptBy: this.ownerTabId } as SerializedEntityIntent))
  }

  /** Before a repoint: the kept records join the SENT ones of their version,
   * merged into a live record of the same entity (newer, typed after). Those
   * kept for the version the session booted on stay kept: landing there is no follow, and nothing says the default is
   * there (an offline reload lands on the cached root). */
  private foldHeld(workspaceKey: string, bootedWorkspace: string): void {
    const held = this.heldByWorkspace.get(workspaceKey)
    if (!held) return
    for (const [key, record] of [...held]) {
      if (record.heldIn === bootedWorkspace) continue
      held.delete(key)
      const { heldIn, keptBy: _by, ...kept } = record
      const live = this.byWorkspace.get(workspaceKey)?.get(key)
      if (live) {
        const merged = mergeHeld(kept as SerializedEntityIntent, live)
        // A live record not yet written anywhere now holds what the held
        // version confirmed: it is that version's, so the repoint CARRIES it
        // instead of the ordinary replay writing it over a
        // colleague's value (correctness review B2, the default-version carry work).
        const owned = workspaceOf(merged) === null && heldIn ? { ...merged, writtenInWorkspace: heldIn } : merged
        this.byWorkspace.get(workspaceKey)!.set(key, owned as SerializedEntityIntent)
        continue
      }
      const sent = this.sentByWorkspace.get(workspaceKey)?.get(key)
      if (sent) { this.sentByWorkspace.get(workspaceKey)!.set(key, mergeHeld(kept as SerializedEntityIntent, sent)); continue }
      this.sentRecords(workspaceKey).set(key, kept as SerializedEntityIntent)
    }
    if (held.size === 0) this.heldByWorkspace.delete(workspaceKey)
  }

  private apartRecords(workspaceKey: string): Map<string, SerializedEntityIntent> {
    let records = this.apartByWorkspace.get(workspaceKey)
    if (!records) {
      records = new Map()
      this.apartByWorkspace.set(workspaceKey, records)
    }
    return records
  }

  /** Put a carried record apart. One already waiting for the entity (a second
   * repoint carried the newer record too) makes one with it, the way held
   * records do: the value the user saw first, every field typed in either. */
  private keepApart(workspaceKey: string, key: string, record: SerializedEntityIntent): void {
    const apart = this.apartRecords(workspaceKey)
    const waiting = apart.get(key)
    apart.set(key, waiting ? { ...mergeHeld(waiting, record), carried: true } as SerializedEntityIntent : record)
  }

  private forgetApart(workspaceKey: string, key: string): void {
    const apart = this.apartByWorkspace.get(workspaceKey)
    if (!apart?.delete(key)) return
    if (apart.size === 0) this.apartByWorkspace.delete(workspaceKey)
  }

  /** The pending slot of `key` is free: its apart record is pending again,
   * with a fresh revision (an ack captured before must not retire it), and
   * the bridge replays it. A field `newer` typed is the user's latest in this
   * version: it leaves the carried set (neither written nor offered against
   * the user's own later value). Nothing left to carry: the record goes. */
  private releaseApart(workspaceKey: string, key: string, newer?: SerializedEntityIntent): void {
    const waiting = this.apartByWorkspace.get(workspaceKey)?.get(key)
    if (!waiting || this.byWorkspace.get(workspaceKey)?.has(key)) return
    this.forgetApart(workspaceKey, key)
    const retyped = new Set(newer?.op === 'upsert' ? newer.typed ?? [] : [])
    const keep = (fields: string[] | undefined) => fields?.filter((field) => !retyped.has(field))
    const carriedTyped = keep(waiting.carriedTyped)
    const undelivered = keep(waiting.undelivered)
    if (retyped.size > 0 && waiting.op === 'upsert' && carriedTyped?.length === 0 && !undelivered?.length) return
    const { undelivered: _undelivered, typed: _typed, ...rest } = waiting
    this.records(workspaceKey).set(key, {
      ...rest, revision: ++this.revision,
      ...(carriedTyped ? { carriedTyped } : {}),
      ...(undelivered?.length ? { undelivered, typed: keep(waiting.typed) } : waiting.typed && !waiting.undelivered ? { typed: keep(waiting.typed) } : {}),
    } as SerializedEntityIntent)
    this.carriedReady()
  }

  private forgetSent(workspaceKey: string, key: string): void {
    this.sentAt.delete(sentKey(workspaceKey, key))
    const records = this.sentByWorkspace.get(workspaceKey)
    if (!records?.delete(key)) return
    if (records.size === 0) this.sentByWorkspace.delete(workspaceKey)
  }
}

/** An object's or a connection's entry, v4 or v5, or one of a later form. */
function isLedgerEntry(entry: unknown): boolean {
  const { v, kind } = entry as { v?: unknown; kind?: unknown }
  return v !== undefined || kind === 'object' || kind === 'connection'
}

function pinnedElsewhere(record: unknown, workspace: string): boolean {
  const pin = (record as Record<string, unknown> | null)?.[PINNED_WORKSPACE_FIELD]
  return typeof pin === 'string' && pin !== workspace
}

/** What the carry compares an object/connection record against: its carry
 * baseline when it has one (`ObjectUpsertIntent.carryBaseline`), else its
 * merge baseline. */
export function carryBaselineOf(intent: SerializedEntityIntent): Record<string, unknown> | undefined {
  if (intent.op !== 'upsert') return undefined
  const base = ('carryBaseline' in intent && intent.carryBaseline !== undefined ? intent.carryBaseline : undefined) ?? intent.baseline
  return base ? stripUndefined(base) as unknown as Record<string, unknown> : undefined
}

/** What a crash replay of an object/connection upsert measures "typed
 * by the user" against — its MERGE baseline, the one `planEntityIntentReplay`
 * merges a present entity with, so that the replay and every later rebase of
 * the same pending edit count the same fields as the user's. Not the carry
 * baseline (`carryBaselineOf`): that is the carry's reference, and the
 * crash replay keeps the capture's own order (rendered, hydrated, last
 * written; see `knownServerObj` in bridge.ts). Undefined for a creation (no
 * baseline: nothing is known to be the server's), a delete, another kind, and
 * a CARRIED record, which `planCarriedUpsert` plans with its own rules. */
export function replayBaselineOf(intent: SerializedEntityIntent): Record<string, unknown> | undefined {
  if (intent.op !== 'upsert' || intent.carried === true) return undefined
  if (intent.kind !== 'object' && intent.kind !== 'connection') return undefined
  return intent.baseline ? stripUndefined(intent.baseline) as unknown as Record<string, unknown> : undefined
}

/** The base a value `local`, measured from `base`, is measured from once
 * rebased on `remote`: `remote` for every field `local` did not change from
 * `base`, `base`'s own value (or absence) for every field it did. Shared by
 * `advanceEditBase` (dirtyFieldRebase.ts) and the journal's carry
 * baseline. */
export function advanceBaseOver(
  local: Record<string, unknown>,
  base: Record<string, unknown>,
  remote: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...remote }
  for (const key of new Set([...Object.keys(local), ...Object.keys(base)])) {
    if (deepEqualPlain(local[key], base[key])) continue
    if (key in base) next[key] = base[key]
    else delete next[key]
  }
  return next
}

/**
 * the default-version carry work (3): `newer` over `older`, both of one entity. Upserts: the value the
 * user saw before `older` (its baseline), the fields typed in either, each at
 * its latest value. Anything else: the newer record alone.
 */
function mergeHeld(older: SerializedEntityIntent | undefined, newer: SerializedEntityIntent): SerializedEntityIntent {
  if (newer.op !== 'upsert' || (older && older.op !== 'upsert')) return newer
  const first = (older ?? newer) as typeof newer
  const typed = [...new Set([...first.typed ?? [], ...first.carriedTyped ?? [], ...newer.typed ?? [], ...newer.carriedTyped ?? []])]
  const baseline = first.baseline as Record<string, unknown> | undefined
  const { baseline: _later, ...rest } = newer
  if (!baseline) {
    // A creation: what the newer record holds is the whole entity.
    return {
      ...rest, ...(typed.length ? { carriedTyped: typed } : {}),
      ...(first.createIfAbsent || newer.createIfAbsent ? { createIfAbsent: true } : {}),
    } as SerializedEntityIntent
  }
  // Typed names unknown (a record of an older build): its whole value.
  if (typed.length === 0) return { ...newer, baseline } as unknown as SerializedEntityIntent
  // Only what the user typed differs from what they saw: a colleague's change
  // the held version synced meanwhile is not the user's to carry.
  const latest = newer.snapshot as unknown as Record<string, unknown>
  const snapshot: Record<string, unknown> = { ...baseline }
  for (const field of typed) {
    if (field in latest) snapshot[field] = latest[field]
    else delete snapshot[field]
  }
  const firstCarry = 'carryBaseline' in first ? first.carryBaseline : undefined
  return {
    ...rest, baseline, ...(firstCarry !== undefined ? { carryBaseline: firstCarry } : {}), snapshot, carriedTyped: typed,
    ...(first.createIfAbsent || newer.createIfAbsent ? { createIfAbsent: true } : {}),
  } as unknown as SerializedEntityIntent
}

function sentKey(workspaceKey: string, key: string): string {
  return `${workspaceKey}\u0000${key}`
}

/** A SENT intent the server of `workspace` may confirm: its own, or one whose
 * session could not name a workspace. */
function releasableIn(record: SerializedEntityIntent, workspace: string | null): boolean {
  const tag = record.sent?.workspace
  return record.sent !== undefined && (tag === workspace || tag === null)
}

export const pendingEntityIntents = new PendingEntityIntents()

// ── replay planning (pure — the bridge supplies state, this decides) ─────────

export interface EntityIntentReplayInput {
  intents: readonly SerializedEntityIntent[]
  /** CURRENT effective value per entity id (base + overlay, i.e. what the model
   * actually holds now) — not just the overlay: after the daily compaction the
   * overlay is empty and comparing against it alone would replay stale
   * snapshots over compacted, possibly newer values. */
  currentObjects: ReadonlyMap<string, C4Object>
  currentConnections: ReadonlyMap<string, Connection>
  /** The frames of this version (`groupIdsAfterReplay`): a connection may end
   * on one as well as on an object. `'unknown'`: ModelMeta's map has not
   * arrived, so an id no object answers to may still be a frame: the
   * connection waits. */
  currentGroupIds: ReadonlySet<string> | 'unknown'
  /** All batch ids carried by the resolved overlay shards (`writeBatchIds`),
   * per collection. Membership proves an intent's write happened. */
  objectBatchIds: ReadonlySet<string>
  connectionBatchIds: ReadonlySet<string>
  /** ModelMeta's durable tombstones. */
  deletedObjectIds: ReadonlySet<string>
  deletedConnectionIds: ReadonlySet<string>
  /** False when the witness set cannot vouch for ABSENCE (server read model
   * unreachable or disabled): a STAMPED intent missing from the batch ids may
   * then be "accomplished, then consumed+compacted" rather than "lost", and
   * blindly re-asserting its whole snapshot would clobber whatever followed.
   * Such intents are DEFERRED — kept journaled (the badge already counts
   * them) until a witness is reachable. Defaults to true. */
  witnessesReliable?: boolean
  /** Batch ids the SERVER acknowledges having received
   * (`read_model_overlay_batch_acks`, via the durability witness) — the same
   * proof as membership in `objectBatchIds`/`connectionBatchIds`, but one a
   * rotation, a fold or a compaction cannot take out of sight. the arrival-watermark work:
   * without it a stamped upsert whose segment left the loaded head reads as
   * "lost", and once the absence is provable its snapshot is replayed over
   * whatever followed — a colleague's deletion included (the entity came
   * back, measured on both the whole-model and the static plane). */
  landedBatchIds?: ReadonlySet<string>
  /** Entities whose value already waits in RAM for this session's next
   * overlay write (`dirtyObjectIds`/`dirtyConnectionIds`): an earlier replay
   * pass injected it, or the user edited it since. That write will stamp the
   * intent; replaying it again is the double replay (two passes on one boot,
   * measured on a stack). Such upserts are left journaled,
   * counted in `inFlight`. */
  inFlightObjectIds?: ReadonlySet<string>
  inFlightConnectionIds?: ReadonlySet<string>
  /** the arrival-watermark work, the boot-from-server replay only: a DURABLE DELETION wins over
   * an upsert that is not a re-add (`reAdded`), as it does everywhere else —
   * the projector drops a tombstoned id whatever the overlay holds, the
   * server's forwarder skips tombstoned ids, a live offline edit loses to a
   * colleague's tombstone, and `planCarriedUpsert` already applies it.
   *  - tombstoned in ModelMeta → acknowledged, not replayed;
   *  - not tombstoned, but ABSENT under a proof (`witnessesReliable`) while
   *    the intent has a baseline and owes no creation (`createIfAbsent`): the
   *    entity existed and is gone — a deletion a compaction applied and then
   *    cleared — so it is acknowledged too.
   * Left off by the resident replay: its witness is the local model, which
   * can be behind, so absence there proves nothing. */
  deletionWins?: boolean
  /** For each CARRIED object delete, every connection the new
   * version holds that touches the object (either end), by id. Not a window:
   * boot-from-server reads it from the server read model under the absence
   * proof (`absenceProvable`, with that proof's own documented gaps: a
   * connection arriving inside them is missed), joined with the overlay the
   * tab holds; the resident replay reads the whole local model, which can be
   * behind the server (a colleague's connection not synced yet is missed). An
   * id with no entry is UNKNOWN: the delete is deferred (journaled,
   * badge-counted), never applied blind. */
  incidentConnections?: ReadonlyMap<string, ReadonlyMap<string, Connection>>
  /** For each carried object delete, the connections to it that the
   * version the delete was made in holds (`carriedFrom`) — the ones the user
   * saw. Absent: none known as seen (the delete is held if any connection is
   * not among the user's own deletes: the safe direction). */
  seenConnections?: ReadonlyMap<string, ReadonlySet<string>>
}

export interface EntityIntentReplayPlan {
  replayObjects: C4Object[]
  replayConnections: Connection[]
  replayDeleteObjectIds: string[]
  replayDeleteConnectionIds: string[]
  /** Upserts whose id is durably tombstoned: the replay must also lift the
   * tombstone or the server read model keeps excluding the entity. */
  unTombObjectIds: string[]
  unTombConnectionIds: string[]
  /** Already durable — acknowledge WITHOUT re-writing. Re-asserting a value the
   * doc already holds would stamp a new last-writer timestamp over any colleague
   * edit that synced since the crash. */
  satisfied: Array<{ kind: EntityIntentKind; id: string; revision: number }>
  /** typed fields a carried replay kept out (`planCarriedUpsert`), to
   * offer back to their author BEFORE the intent is acknowledged. */
  overridden: CarriedOverrideFinding[]
  /** Stamped intents whose fate no reachable witness can settle: neither
   * replayed nor acknowledged this pass. Count only — they simply stay in the
   * journal for a later pass with a witness. */
  deferred: number
  /** Upserts left to the write already pending in RAM (`inFlight*Ids`):
   * neither replayed nor acknowledged this pass. Count only. */
  inFlight: number
  /** Upserts acknowledged WITHOUT a write because a durable deletion wins
   * over them (`deletionWins`). Also in `satisfied`; counted apart so the
   * bridge can say so (an intent the user made, deliberately not replayed). */
  droppedDeleted: number
}

/**
 * Three-way merge: assert onto `current` ONLY the fields the local edit changed
 * (snapshot vs baseline), leaving a colleague's concurrent edits to untouched
 * fields intact. Field granularity is top-level, the same contract as a
 * PowerSync column patch. No baseline (created entity) degrades to the full
 * snapshot over `current`.
 */
export function mergeChangedFields<T extends Record<string, unknown>>(
  snapshot: T,
  baseline: Record<string, unknown> | undefined,
  current: T,
): T {
  if (!baseline) return { ...current, ...snapshot }
  const merged: Record<string, unknown> = { ...current }
  for (const key of new Set([...Object.keys(snapshot), ...Object.keys(baseline)])) {
    if (deepEqualPlain(snapshot[key], baseline[key])) continue
    if (key in snapshot) merged[key] = snapshot[key]
    else delete merged[key]
  }
  return merged as T
}

/** the default-version carry work (the field-merge and re-apply rules): a field the user typed that the new version holds
 * otherwise — neither the value the user saw nor the one typed. The new
 * version's value stays; `mine` is offered back to its author
 * (`repointOverrides.ts`), never dropped without a word. */
export interface CarriedOverride {
  field: string
  /** What the user typed (`undefined`: the user removed the field). */
  mine: unknown
  /** What the new version holds, and keeps. */
  theirs: unknown
}

/** A connection of the new version that a held object delete would
 * take with it — what the review names (its ends, its label). */
export interface HeldDeleteConnection {
  id: string
  fromId: string
  toId: string
  label?: string
}

/** The diagram a member was put on, absent from the new version. */
export interface MissingDiagram { diagramId: string; diagramName: string; entityName: string }

/** A place on a diagram the review offers back to its author. */
export interface MemberRowValue {
  diagramId: string
  diagramName: string
  entityName: string
  list: 'objectIds' | 'connectionIds' | 'groupIds'
  /** What re-applying does: put it on the diagram, or take it off. */
  present: boolean
  /** `MemberRowReason` (diagramMemberReplay.ts). */
  why: string
  /** The connections that leave the diagram with it, as recorded: those of
   * others that kept it there, and those the user had taken off with it. */
  connections: Array<{ id: string; fromId: string; toId: string; label?: string }>
  layout?: unknown
  layout3d?: unknown
}

/** the places this user gave shapes of a diagram that someone
 * placed otherwise since. One row per diagram, applied together. */
export interface PlacesRowValue {
  diagramId: string
  diagramName: string
  places: Array<{ kind: 'object' | 'group'; id: string; space: '2d' | '3d'; at: number; position: { x: number; y: number }; size: { width: number; height: number } }>
}

/** One carried intent's typed fields a replay kept out. */
export interface CarriedOverrideFinding {
  kind: EntityIntentKind
  id: string
  /** The intent's revision: a replay planned twice records it once. */
  revision: number
  fields: CarriedOverride[]
  /** `deletedUnder`: the user's whole snapshot, the entity gone there. */
  deleted?: Record<string, unknown>
  /** A carried OBJECT DELETE held back, because the new version
   * holds connections to the object the user never saw. Every connection of
   * the new version touching it (re-applying deletes them with it, so none is
   * left hanging), and which of them the user did not delete (`unseen`). */
  heldDelete?: {
    connections: HeldDeleteConnection[]; unseen: string[]
    /** Held for another reason, someone changed it since. */
    changed?: true
  }
  /** Put on a diagram the new version does not have. */
  missingDiagram?: MissingDiagram
  /** Put on, or taken off, a diagram, and not applied as it is. */
  member?: MemberRowValue
  /** places on a diagram (`kind: 'diagram'`) someone else gave since. */
  places?: PlacesRowValue
  /** A comment's or a flow's diagram: the review can only re-apply it there
   * (the window holds the open diagram's comments and flows alone). */
  diagramId?: string
}

export function noteCarriedOverride(
  out: CarriedOverrideFinding[],
  intent: { kind: EntityIntentKind; id: string; revision: number },
  decision: { overridden?: CarriedOverride[]; deletedUnder?: true },
  snapshot: unknown,
): void {
  const owner = (snapshot as { diagramId?: unknown } | null | undefined)?.diagramId
  const where = (intent.kind === 'comment' || intent.kind === 'flow') && typeof owner === 'string' ? { diagramId: owner } : {}
  if (decision.deletedUnder) {
    out.push({ kind: intent.kind, id: intent.id, revision: intent.revision, fields: [], deleted: snapshot as Record<string, unknown>, ...where })
  } else if (decision.overridden?.length) {
    out.push({ kind: intent.kind, id: intent.id, revision: intent.revision, fields: decision.overridden, ...where })
  }
}

export type CarriedUpsertDecision<T> = (
  | { write: false }
  | { write: true; value: T; created: boolean }
) & {
  /** Typed fields the new version holds otherwise: kept there, offered back. */
  overridden?: CarriedOverride[]
  /** A patch with typed fields of an entity the new version TOMBSTONED (a
   * later delete there): not written, the whole snapshot offered back. */
  deletedUnder?: true
}

/**
 * The replay of a CARRIED upsert (`requeueSent`): the default moved, and this
 * intent goes into the version `current` names now. CONFLICT-AVERSE, because
 * nothing proves it did not reach the OLD version before the fork copied it —
 * a SENT intent outlives its delivery until a release round proves it, and a
 * tab can close in between (reviewer lens, 2026-10-31). Wherever the new
 * version differs from what the user saw (`baseline`), it is someone else's
 * later work, and it wins:
 *
 *  - entity absent: a creation (no baseline, or `createIfAbsent`) is created —
 *    unless the new version TOMBSTONED it, which is a later delete; a field
 *    patch of an absent entity has nothing left to patch;
 *  - entity present: a creation is already there (the fork copied it); a patch
 *    writes only the fields the user changed AND the new version still holds
 *    at the user's baseline.
 *
 * the default-version carry work, under the field-merge and re-apply rules: where the new version holds a
 * typed field OTHERWISE — neither the value the user saw nor the value typed —
 * the new version's value stays, and the typed value is returned in
 * `overridden`, for the caller to offer back to its author
 * (`repointOverrides.ts`). Before the default-version carry work two rules met here: a field the old
 * version never received (`undelivered`) was written over the new version
 * (the earlier provisional carry rule), and every other one was dropped without a
 * word. Both are now the same rule: nothing typed is dropped, and
 * nothing typed overwrites the new version.
 *
 * A typed field: one whose value differs from the baseline, or — with no
 * baseline (a creation the new version already holds) — one the old version
 * never received (`undelivered`). A patch of an entity the new version
 * TOMBSTONED, with typed fields, answers `deletedUnder`: offered back whole.
 * An ordinary crash replay never comes here: it keeps `mergeChangedFields`.
 */
export function planCarriedUpsert<T extends Record<string, unknown>>(input: {
  snapshot: T
  baseline: Record<string, unknown> | undefined
  current: T | undefined
  tombstoned: boolean
  createIfAbsent: boolean
  undelivered?: readonly string[]
  /** The fields the user typed (`carriedTyped`), whatever reached the old
   * version. Absent (a record of an older build): every field that differs
   * from the baseline is taken as typed. */
  typed?: readonly string[]
  /** The caller can prove the entity is absent from the new version (complete
   * collection, or reliable witnesses), not merely outside its window. */
  provedAbsent?: boolean
}): CarriedUpsertDecision<T> {
  const { snapshot, baseline, current, tombstoned, createIfAbsent } = input
  const undelivered = new Set(input.undelivered)
  const typedNames = input.typed ? new Set([...input.typed, ...undelivered]) : null
  /** Changed by this record: the old conflict-averse candidates. */
  // With no baseline (a creation, re-recorded whole on every change) the
  // typed names are the only witness of what the user changed: without them a
  // rename of a creation the old version already held was dropped silently
  // (correctness review B1, the default-version carry work).
  const changed = (key: string): boolean => (baseline
    ? !deepEqualPlain(snapshot[key], baseline[key])
    : undelivered.has(key) || (typedNames?.has(key) ?? false))
  /** Typed by this user: offered back when the new version keeps it out. A
   * field that only differs from an old baseline (confirmed long ago, or a
   * colleague's value the boot saw) is not (review I-b of the default-version placement work). */
  const typed = (key: string): boolean => changed(key) && (typedNames === null || typedNames.has(key))
  const keys = new Set([...Object.keys(snapshot), ...Object.keys(baseline ?? {}), ...undelivered])
  if (current === undefined) {
    if (tombstoned) {
      // A later delete there wins (it is not resurrected); what carried typed
      // fields — a patch, or a creation edited before its confirmation (QA
      // lens F2, the default-version carry rule) — is offered back whole rather than dropped.
      if ([...keys].some(typed)) return { write: false, deletedUnder: true }
      return { write: false }
    }
    if (baseline === undefined || createIfAbsent) return { write: true, value: snapshot, created: true }
    // proved absent with no tombstone — a
    // family that keeps none, or one a compaction cleared — is a delete there
    // too: the typed patch is offered back, never acknowledged without a row.
    if (input.provedAbsent === true && [...keys].some(typed)) return { write: false, deletedUnder: true }
    return { write: false }
  }
  const merged: Record<string, unknown> = { ...current }
  const overridden: CarriedOverride[] = []
  for (const key of keys) {
    // Only what the user typed is theirs to carry. A field that merely
    // differs from the carry baseline — a held record rebuilt from the merge
    // baseline, a colleague's value adopted into the store mid-series — is
    // neither written nor offered (architect lens B1/N1, the default-version carry work round 2; tests
    // « the carry writes only typed fields »). Typed names unknown (an older
    // build's record): every changed field, as before.
    if (!typed(key)) continue
    // Already there (the fork copied it, or it was written before).
    if (deepEqualPlain(current[key], snapshot[key])) continue
    // The new version still holds what the user saw: nobody changed it there.
    if (baseline && deepEqualPlain(current[key], baseline[key])) {
      if (key in snapshot) merged[key] = snapshot[key]
      else delete merged[key]
      continue
    }
    // Held otherwise there: by the field-merge rule, the new version wins; by the re-apply rule, what the user
    // typed is offered back. What they did not type is simply not written.
    if (typed(key)) overridden.push({ field: key, mine: snapshot[key], theirs: current[key] })
  }
  const extra = overridden.length > 0 ? { overridden } : {}
  if (deepEqualPlain(merged, current)) return { write: false, ...extra }
  return { write: true, value: merged as T, created: false, ...extra }
}

/**
 * Resident-mode partition: a delete intent whose id
 * is ABSENT from the locally materialized model must never reach the planner
 * with a fabricated "resident tombstone" — absence would then serve as its own
 * proof (`tombstoned && current === undefined` reduces to `current ===
 * undefined`), the witness deriving from the claim it proves. The local docs
 * can simply be BEHIND (the entity was created by a colleague and never synced
 * into this copy; under boot-from-server the model shards are never even
 * loaded, so a crashed BFS session's delete of an off-copy entity is the
 * ordinary case, not the edge). Acknowledging there loses the delete forever:
 * sync later catches the copy up and the entity resurrects with the journal
 * already purged. A delete is the ONE operation whose wrong resolution is not
 * self-correcting — an absent upsert is replayed (safe direction), an absent
 * delete would be acknowledged (losing direction) — so it is DEFERRED instead:
 * kept journaled, counted by the badge, retried when the entity is visible
 * locally or a boot-from-server session drains it against real meta
 * tombstones.
 */
export function splitResidentPlannableIntents(
  intents: readonly SerializedEntityIntent[],
  currentObjects: ReadonlyMap<string, C4Object>,
  currentConnections: ReadonlyMap<string, Connection>,
): { plannable: SerializedEntityIntent[]; deferredDeletes: SerializedEntityIntent[] } {
  const plannable: SerializedEntityIntent[] = []
  const deferredDeletes: SerializedEntityIntent[] = []
  for (const intent of intents) {
    if (intent.op === 'delete') {
      const present = intent.kind === 'object'
        ? currentObjects.has(intent.id)
        : currentConnections.has(intent.id)
      if (!present) {
        deferredDeletes.push(intent)
        continue
      }
    }
    plannable.push(intent)
  }
  return { plannable, deferredDeletes }
}

/**
 * The carried object deletes among `objectIds`, grouped by the version
 * each was made in (`carriedFrom`), whose connections to the object its author
 * saw. A record requeued by a reaped segment names the version it is
 * replayed INTO (`target`): that version's list is the one under review, not
 * what its author saw, so it is left out — origin unknown, none seen, held.
 * `target` must be the CONCRETE version (`documentsWorkspaceFor`): a tab
 * following the default holds the alias `current`, which no origin equals.
 * Null or the alias: the target cannot be told, so no
 * origin is trusted — none seen, every such delete held.
 */
export function carriedDeleteOrigins(
  intents: readonly SerializedEntityIntent[],
  objectIds: ReadonlySet<string>,
  target: { landscapeId: string; versionId: string } | null,
): Map<{ landscapeId: string; versionId: string }, string[]> {
  if (!target || target.versionId === CURRENT_VERSION_ID) return new Map()
  const byKey = new Map<string, { origin: { landscapeId: string; versionId: string }; ids: string[] }>()
  for (const intent of intents) {
    if (intent.op !== 'delete' || intent.kind !== 'object' || !intent.carriedFrom || !objectIds.has(intent.id)) continue
    const [landscapeId, versionId, ...rest] = intent.carriedFrom.split('/')
    if (!landscapeId || !versionId || rest.length > 0) continue
    if (landscapeId === target.landscapeId && versionId === target.versionId) continue
    const entry = byKey.get(intent.carriedFrom) ?? { origin: { landscapeId, versionId }, ids: [] }
    entry.ids.push(intent.id)
    byKey.set(intent.carriedFrom, entry)
  }
  return new Map([...byKey.values()].map((e) => [e.origin, e.ids]))
}

export function planEntityIntentReplay(input: EntityIntentReplayInput): EntityIntentReplayPlan {
  const witnessesReliable = input.witnessesReliable ?? true
  const plan: EntityIntentReplayPlan = {
    replayObjects: [],
    replayConnections: [],
    replayDeleteObjectIds: [],
    replayDeleteConnectionIds: [],
    unTombObjectIds: [],
    unTombConnectionIds: [],
    satisfied: [],
    overridden: [],
    deferred: 0,
    inFlight: 0,
    droppedDeleted: 0,
  }
  const landed = input.landedBatchIds ?? new Set<string>()
  const accomplished = (intent: SerializedEntityIntent): boolean => !!intent.writtenInBatchId
    && ((intent.kind === 'object' ? input.objectBatchIds : input.connectionBatchIds).has(intent.writtenInBatchId)
      || landed.has(intent.writtenInBatchId))
  // A CARRIED object delete is decided against the connections
  // the new version holds to the object. One the user never saw (not among
  // their own connection deletes — the cascade of the delete they made) is
  // someone else's later work: the delete waits for its author in the review,
  // and the connection deletes of the same cascade wait with it. Applied, it
  // took that connection away (resident path) or left it hanging from nothing
  // (boot-from-server path: « Unknown » in Model Connections and Dependencies,
  // measured). Connections not known
  // completely: the delete and its cascade stay journaled (deferred).
  const ownConnectionDeletes = new Set(input.intents
    .filter((intent) => intent.op === 'delete' && intent.kind === 'connection' && !accomplished(intent))
    .map((intent) => intent.id))
  const heldObjects = new Map<string, { connections: HeldDeleteConnection[]; unseen: string[] }>()
  const deferredObjects = new Set<string>()
  const appliedCascade = new Map<string, string[]>()
  for (const intent of input.intents) {
    if (intent.op !== 'delete' || intent.kind !== 'object' || intent.carried !== true || accomplished(intent)) continue
    if (input.deletedObjectIds.has(intent.id) && !input.currentObjects.has(intent.id)) continue
    const incident = input.incidentConnections?.get(intent.id)
    if (!incident) { deferredObjects.add(intent.id); continue }
    const connections = [...incident.values()]
      .filter((connection) => !input.deletedConnectionIds.has(connection.id))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    // Seen: a connection the version the delete was made in also holds (it
    // was there when the user deleted X, whatever window they deleted it
    // from), or one the user deleted themselves. Unknown origin: none seen.
    const seen = input.seenConnections?.get(intent.id)
    const unseen = connections
      .filter((connection) => !ownConnectionDeletes.has(connection.id) && !seen?.has(connection.id))
      .map(({ id }) => id)
    if (unseen.length === 0) {
      // Applied: the connections the user saw go with X
      // — boot-from-server deletes X from the overlay with no cascade of its
      // own, and the seen connections left would hang from nothing
      // (« Unknown »). Their own delete intents replay themselves.
      appliedCascade.set(intent.id, connections.map(({ id }) => id).filter((id) => !ownConnectionDeletes.has(id)))
      continue
    }
    heldObjects.set(intent.id, {
      connections: connections.map(({ id, fromId, toId, label }) => ({ id, fromId, toId, ...(label ? { label } : {}) })),
      unseen,
    })
  }
  /** A connection delete of the cascade of a held or deferred object delete. */
  const cascadeOf = (connectionId: string, objects: Iterable<string>): boolean => {
    for (const objectId of objects) {
      const incident = input.incidentConnections?.get(objectId)
      if (incident?.has(connectionId)) return true
      const known = input.currentConnections.get(connectionId)
      if (known && (known.fromId === objectId || known.toId === objectId)) return true
    }
    return false
  }
  for (const intent of input.intents) {
    const isObject = intent.kind === 'object'
    const current = isObject
      ? input.currentObjects.get(intent.id)
      : input.currentConnections.get(intent.id)
    const tombstoned = isObject
      ? input.deletedObjectIds.has(intent.id)
      : input.deletedConnectionIds.has(intent.id)
    const batchIds = isObject ? input.objectBatchIds : input.connectionBatchIds
    // Accomplished-by-batch: the shard carries the very batch that expressed
    // this intent — or the server says it received that batch (applied, or
    // parked in its conflict register under `conflict`: replaying would
    // bypass that register). No value comparison — whatever the value is NOW
    // is later history (possibly a colleague's, a deletion included), not
    // ours to re-assert.
    if (intent.writtenInBatchId
      && (batchIds.has(intent.writtenInBatchId) || landed.has(intent.writtenInBatchId))) {
      plan.satisfied.push({ kind: intent.kind, id: intent.id, revision: intent.revision })
      continue
    }
    if (intent.op === 'delete') {
      const held = isObject ? heldObjects.get(intent.id) : undefined
      if (held) {
        // Not applied, not dropped: offered to its author, acknowledged once
        // the row is recorded (`overridesRecorded`, before the SENT mark).
        plan.satisfied.push({ kind: intent.kind, id: intent.id, revision: intent.revision })
        plan.overridden.push({ kind: 'object', id: intent.id, revision: intent.revision, fields: [], heldDelete: held })
        continue
      }
      // A carried connection delete whose ends are not known while an object
      // delete waits: it may be that object's cascade, so it waits too
      // — applied alone, a later discard would keep X
      // without it.
      const endsUnknown = !isObject && intent.carried === true && deferredObjects.size > 0
        && !input.currentConnections.has(intent.id)
      if (isObject ? deferredObjects.has(intent.id) : (endsUnknown || cascadeOf(intent.id, deferredObjects))) {
        plan.deferred += 1
        continue
      }
      if (!isObject && cascadeOf(intent.id, heldObjects.keys())) {
        // Held with its object: re-applying the row deletes it, discarding
        // the row keeps it.
        plan.satisfied.push({ kind: intent.kind, id: intent.id, revision: intent.revision })
        continue
      }
      if (tombstoned && current === undefined) {
        plan.satisfied.push({ kind: intent.kind, id: intent.id, revision: intent.revision })
      } else if (isObject) {
        plan.replayDeleteObjectIds.push(intent.id)
        for (const connectionId of appliedCascade.get(intent.id) ?? []) {
          if (!plan.replayDeleteConnectionIds.includes(connectionId)) plan.replayDeleteConnectionIds.push(connectionId)
        }
      } else if (!plan.replayDeleteConnectionIds.includes(intent.id)) {
        plan.replayDeleteConnectionIds.push(intent.id)
      }
      continue
    }
    // Already on its way: the next overlay write expresses this entity and
    // stamps the intent. A second injection is a second replay.
    if ((isObject ? input.inFlightObjectIds : input.inFlightConnectionIds)?.has(intent.id)) {
      plan.inFlight += 1
      continue
    }
    const snapshot = stripUndefined(intent.snapshot)
    if (current !== undefined && deepEqualPlain(snapshot, stripUndefined(current))) {
      plan.satisfied.push({ kind: intent.kind, id: intent.id, revision: intent.revision })
      continue
    }
    if (intent.carried) {
      // the default-version carry work (QA lens F3): a field patch whose target the window does not show,
      // with no witness able to prove it absent, stays journaled (deferred,
      // badge-counted), the same rule as the stub planner: acknowledged here,
      // the typed edit was forgotten with no row.
      if (current === undefined && !tombstoned && !witnessesReliable
        && intent.baseline !== undefined && intent.createIfAbsent !== true) {
        plan.deferred += 1
        continue
      }
      const decision = planCarriedUpsert({
        snapshot: snapshot as unknown as Record<string, unknown>,
        baseline: carryBaselineOf(intent),
        current: current !== undefined ? stripUndefined(current) as unknown as Record<string, unknown> : undefined,
        tombstoned,
        createIfAbsent: intent.createIfAbsent === true,
        undelivered: intent.undelivered,
        typed: intent.carriedTyped,
        provedAbsent: witnessesReliable,
      })
      noteCarriedOverride(plan.overridden, intent, decision, snapshot)
      if (!decision.write) {
        plan.satisfied.push({ kind: intent.kind, id: intent.id, revision: intent.revision })
      } else if (isObject) {
        plan.replayObjects.push(decision.value as unknown as C4Object)
      } else {
        plan.replayConnections.push(decision.value as unknown as Connection)
      }
      continue
    }
    // a durable deletion wins over anything but a re-add — the
    // tombstone is ModelMeta's, a synced document, so no absence proof is
    // needed for it.
    const deletionWins = input.deletionWins === true && intent.reAdded !== true
    if (deletionWins && tombstoned) {
      plan.satisfied.push({ kind: intent.kind, id: intent.id, revision: intent.revision })
      plan.droppedDeleted += 1
      continue
    }
    // Stamped + no witness can vouch for absence: the write may have happened
    // and been consumed+compacted. Blindly re-asserting the whole snapshot here
    // is the one branch that could clobber an entity beyond the per-field
    // residual — defer instead; the journal keeps it and the badge counts it.
    if (intent.writtenInBatchId && current === undefined && !witnessesReliable) {
      plan.deferred += 1
      continue
    }
    // The entity EXISTED (a baseline) and owes no creation, yet it is proved
    // absent: someone deleted it and a compaction cleared the tombstone.
    if (deletionWins && witnessesReliable && current === undefined
      && intent.baseline !== undefined && intent.createIfAbsent !== true) {
      plan.satisfied.push({ kind: intent.kind, id: intent.id, revision: intent.revision })
      plan.droppedDeleted += 1
      continue
    }
    const baseline = intent.baseline ? stripUndefined(intent.baseline) : undefined
    const value = current !== undefined
      ? mergeChangedFields(
        snapshot as unknown as Record<string, unknown>,
        baseline as unknown as Record<string, unknown> | undefined,
        stripUndefined(current) as unknown as Record<string, unknown>,
      )
      : snapshot
    if (isObject) {
      plan.replayObjects.push(value as C4Object)
      if (tombstoned) plan.unTombObjectIds.push(intent.id)
    } else {
      plan.replayConnections.push(value as Connection)
      if (tombstoned) plan.unTombConnectionIds.push(intent.id)
    }
  }
  // A carried connection whose end is not in the new version (deleted there, or
  // created in the old one after the copy) would hang from nothing.
  const replayed = new Set(plan.replayObjects.map(({ id }) => id))
  const missing = (id: string) => connectionEndState(input, replayed, id) === 'gone'
  const orphans = new Set(input.intents.flatMap((intent) => intent.kind === 'connection' && intent.op === 'upsert'
    && intent.carried && [intent.snapshot.fromId, intent.snapshot.toId].some(missing) ? [intent] : []))
  plan.replayConnections = plan.replayConnections.filter((connection) => {
    const orphan = [...orphans].find(({ id }) => id === connection.id)
    if (!orphan) {
      if (![connection.fromId, connection.toId].some((id) => connectionEndState(input, replayed, id) === 'unread')) return true
      plan.deferred += 1
      return false
    }
    plan.satisfied.push({ kind: 'connection', id: orphan.id, revision: orphan.revision })
    plan.droppedDeleted += 1
    // never written (no orphan), never dropped without a word either —
    // a connection the user DREW is offered back whole; the review shows it
    // with its end deleted and cannot re-create it while that end is gone
    // (`rowStatuses`, `endpoint-deleted`).
    plan.overridden = plan.overridden.filter((finding) => !(finding.kind === 'connection' && finding.id === orphan.id))
    if (orphan.op === 'upsert' && (orphan.baseline === undefined || orphan.createIfAbsent === true)) {
      plan.overridden.push({
        kind: 'connection', id: orphan.id, revision: orphan.revision, fields: [],
        deleted: stripUndefined(orphan.snapshot) as unknown as Record<string, unknown>,
      })
    }
    return false
  })
  return plan
}

/**
 * The end `id` of a connection put back, in this version. `gone`: no object and
 * no frame answers to it, and that absence is proved. `unread`: it can be a
 * frame, and the frames have not arrived.
 *
 * Frames are asked of this browser's ModelMeta alone: the server witness
 * answers for objects only. That copy can be behind the server, so a frame it
 * lacks sends the connection to the review, never to nothing.
 */
export function connectionEndState(
  input: Pick<EntityIntentReplayInput, 'currentObjects' | 'currentGroupIds' | 'inFlightObjectIds' | 'deletedObjectIds' | 'witnessesReliable'>,
  putBack: ReadonlySet<string>,
  id: string,
): 'here' | 'gone' | 'unread' {
  if (input.currentObjects.has(id) || putBack.has(id) || input.inFlightObjectIds?.has(id)) return 'here'
  if (input.deletedObjectIds.has(id)) return 'gone'
  if (input.currentGroupIds === 'unknown') return 'unread'
  return !input.currentGroupIds.has(id) && (input.witnessesReliable ?? true) ? 'gone' : 'here'
}

/**
 * The frames this version holds once the journal is replayed: ModelMeta's map,
 * less the deletes and plus the creations `planSmallCollectionIntentReplay` is
 * about to write. That replay runs beside the one of the connections, not
 * before it.
 */
export function groupIdsAfterReplay(
  groups: Readonly<Record<string, unknown>> | undefined,
  intents: readonly SerializedEntityIntent[],
): ReadonlySet<string> | 'unknown' {
  if (groups === undefined) return 'unknown'
  const ids = new Set(Object.keys(groups))
  for (const intent of intents) {
    if (intent.kind !== 'group') continue
    if (intent.op === 'delete') ids.delete(intent.id)
    // A carried patch of a frame this version does not have is not written.
    else if (!intent.carried || intent.baseline === undefined || intent.createIfAbsent === true) ids.add(intent.id)
  }
  return ids
}

// ── small-collection replay planning ─────────────────────────────────────────

export interface SmallCollectionReplayInput {
  /** Only small-collection intents; the caller partitions (object/connection
   * intents go through `planEntityIntentReplay`, which speaks batch ids and
   * server witnesses this planner deliberately does not). */
  intents: readonly SerializedEntityIntent[]
  /** The durable ModelMeta maps, as resolved — the SAME witness in BFS and
   * resident mode, which is what makes this planner simpler than the entity
   * one: the carrier of these families IS their only durable home, so there is
   * no compaction ambiguity, no batch-id substrate and no reachability
   * question. `tagSnapshot` keys are canonical tagIds. */
  current: Readonly<Record<SmallCollectionIntentKind, ReadonlyMap<string, Record<string, unknown>>>>
  /** ModelMeta's ADR tombstones — the one small-collection family that HAS
   * durable delete artifacts (on delta/paged workspaces). */
  deletedDecisionRecordIds: ReadonlySet<string>
  /** Families whose ModelMeta map is not loaded (undefined under selective
   * sync: missing is not empty). A carried edit there cannot be judged
   * deleted by absence (correctness lens N4, the default-version carry work round 2). */
  unloaded?: ReadonlySet<SmallCollectionIntentKind>
}

export interface SmallCollectionReplayPlan {
  /** Values to write INTO the ModelMeta maps (per-field three-way merged). */
  replayUpserts: Record<SmallCollectionIntentKind, Record<string, unknown>[]>
  /** Keys to remove from the ModelMeta maps. Full-set families (groups,
   * domains, tagSnapshots) have NO delete tombstones by design — delete IS
   * absence — so an absent-target delete is planned anyway (a no-op removal,
   * then acknowledged). Why this is not "absence serving as its own proof"
   * (see the resident-mode partition above): a small-collection delete intent
   * can only be CAPTURED for an entity the store held, and the store's small
   * collections are projected from the LOCALLY RESIDENT ModelMeta — the very
   * document this replay reads. Absence at replay time therefore means our
   * own removal landed, or the entity never outlived RAM (created and
   * deleted between flushes) — not "a copy we cannot see may still hold it",
   * which is the objects' distributed-shards situation and the reason THEIR
   * absent-target deletes defer. Known residual risk: a laggard peer's CRDT put can resurrect the key, exactly as it
   * can against the live, non-crashed full-set write path today.
   * DecisionRecord deletes additionally re-assert the tombstone. */
  replayDeletes: Record<SmallCollectionIntentKind, string[]>
  /** ADR upserts whose id is durably tombstoned: the applier must lift the
   * tombstone or a delta-mode workspace keeps excluding the record. */
  unTombDecisionRecordIds: string[]
  /** Already durable — acknowledge WITHOUT re-writing (re-asserting an equal
   * value would stamp a new last-writer over a colleague's concurrent edit). */
  satisfied: Array<{ kind: EntityIntentKind; id: string; revision: number }>
  /** typed fields a carried replay kept out (`planCarriedUpsert`), to
   * offer back to their author BEFORE the intent is acknowledged. */
  overridden: CarriedOverrideFinding[]
}

export function planSmallCollectionIntentReplay(
  input: SmallCollectionReplayInput,
): SmallCollectionReplayPlan {
  const plan: SmallCollectionReplayPlan = {
    replayUpserts: { group: [], domain: [], tagSnapshot: [], decisionRecord: [] },
    replayDeletes: { group: [], domain: [], tagSnapshot: [], decisionRecord: [] },
    unTombDecisionRecordIds: [],
    satisfied: [],
    overridden: [],
  }
  for (const intent of input.intents) {
    if (!isSmallCollectionKind(intent.kind)) continue
    const kind = intent.kind
    const current = input.current[kind].get(intent.id)
    if (intent.op === 'delete') {
      if (kind === 'decisionRecord') {
        // ADRs have a positive artifact: tombstoned AND absent is proof.
        if (input.deletedDecisionRecordIds.has(intent.id) && current === undefined) {
          plan.satisfied.push({ kind, id: intent.id, revision: intent.revision })
          continue
        }
      }
      plan.replayDeletes[kind].push(intent.id)
      continue
    }
    const snapshot = stripUndefined(intent.snapshot) as unknown as Record<string, unknown>
    const baseline = intent.baseline
      ? stripUndefined(intent.baseline) as unknown as Record<string, unknown>
      : undefined
    if (intent.carried) {
      // Its family's map is not loaded: absence proves nothing, and the
      // record stays journaled until it is (acknowledged here, a typed patch
      // would be dropped with no row; correctness lens N4, the default-version carry work round 2).
      if (current === undefined && (input.unloaded?.has(kind) ?? false)) continue
      const decision = planCarriedUpsert({
        snapshot,
        baseline,
        current: current !== undefined ? stripUndefined(current) as Record<string, unknown> : undefined,
        tombstoned: kind === 'decisionRecord' && input.deletedDecisionRecordIds.has(intent.id),
        createIfAbsent: intent.createIfAbsent === true,
        undelivered: intent.undelivered,
        typed: intent.carriedTyped,
        // Full-set families, read from the resident ModelMeta (see
        // `replayDeletes`): absence is a delete. ADRs keep their tombstone.
        provedAbsent: kind !== 'decisionRecord' && !(input.unloaded?.has(kind) ?? false),
      })
      noteCarriedOverride(plan.overridden, intent, decision, snapshot)
      if (decision.write) plan.replayUpserts[kind].push(decision.value)
      else plan.satisfied.push({ kind, id: intent.id, revision: intent.revision })
      continue
    }
    let value: Record<string, unknown>
    if (current !== undefined) {
      // Satisfaction is the MERGE predicate, not raw equality: the intent is
      // expressed the moment the durable value already incorporates every
      // field the user changed — including a value a PREVIOUS replay merged
      // (raw equality against a merged value never holds, and calling that
      // unsatisfied re-plans the same write forever).
      const durable = stripUndefined(current) as Record<string, unknown>
      const merged = mergeChangedFields(snapshot, baseline, durable)
      if (deepEqualPlain(merged, durable)) {
        plan.satisfied.push({ kind, id: intent.id, revision: intent.revision })
        continue
      }
      value = merged
    } else {
      value = snapshot
    }
    plan.replayUpserts[kind].push(value)
    if (kind === 'decisionRecord' && input.deletedDecisionRecordIds.has(intent.id)) {
      plan.unTombDecisionRecordIds.push(intent.id)
    }
  }
  return plan
}

// ── diagram-collection replay planning ───────────────────────────────────────

export interface DiagramCollectionReplayInput {
  /** Only diagram-collection intents; the caller partitions. */
  intents: readonly SerializedEntityIntent[]
  /** The diagram whose DiagramDoc is attached and hydrated — the ONLY carrier
   * this pass can consult or write. */
  activeDiagramId: string
  /** The attached DiagramDoc's maps, as resolved — the carrier IS the witness,
   * same property as the small collections (their rationale transfers: a comment/flow intent can only be captured for an entity the
   * store held, and the store's slices are projected from this very doc, so
   * absence at replay time means our own removal landed or the entity never
   * outlived RAM — not "an unseen copy may still hold it"). */
  current: Readonly<Record<DiagramCollectionIntentKind, ReadonlyMap<string, Record<string, unknown>>>>
}

export interface DiagramCollectionReplayPlan {
  /** Values to write INTO the active DiagramDoc's maps (per-field merged). */
  replayUpserts: Record<DiagramCollectionIntentKind, Record<string, unknown>[]>
  /** Keys to remove from the active DiagramDoc's maps. Planned even for an
   * absent target (a no-op removal, then acknowledged) — see `current`. */
  replayDeletes: Record<DiagramCollectionIntentKind, string[]>
  /** Already durable — acknowledge WITHOUT re-writing. */
  satisfied: Array<{ kind: EntityIntentKind; id: string; revision: number }>
  /** typed fields a carried replay kept out (`planCarriedUpsert`), to
   * offer back to their author BEFORE the intent is acknowledged. */
  overridden: CarriedOverrideFinding[]
  /** Intents whose diagram is NOT the active one: untouched — they stay
   * journaled (badge-counted) until their diagram is activated. */
  remaining: number
}

export function planDiagramCollectionIntentReplay(
  input: DiagramCollectionReplayInput,
): DiagramCollectionReplayPlan {
  const plan: DiagramCollectionReplayPlan = {
    replayUpserts: { comment: [], flow: [] },
    replayDeletes: { comment: [], flow: [] },
    satisfied: [],
    overridden: [],
    remaining: 0,
  }
  for (const intent of input.intents) {
    if (!isDiagramCollectionKind(intent.kind)) continue
    const kind = intent.kind
    const diagramId = intent.op === 'delete'
      ? intent.diagramId
      : (intent.snapshot as { diagramId?: string }).diagramId
    if (diagramId !== input.activeDiagramId) {
      plan.remaining += 1
      continue
    }
    const current = input.current[kind].get(intent.id)
    if (intent.op === 'delete') {
      plan.replayDeletes[kind].push(intent.id)
      continue
    }
    const snapshot = stripUndefined(intent.snapshot) as unknown as Record<string, unknown>
    const baseline = intent.baseline
      ? stripUndefined(intent.baseline) as unknown as Record<string, unknown>
      : undefined
    if (intent.carried) {
      const decision = planCarriedUpsert({
        snapshot,
        baseline,
        current: current !== undefined ? stripUndefined(current) as Record<string, unknown> : undefined,
        tombstoned: false,
        createIfAbsent: intent.createIfAbsent === true,
        undelivered: intent.undelivered,
        typed: intent.carriedTyped,
        // The active DiagramDoc is resident whole: absent there is deleted.
        provedAbsent: true,
      })
      noteCarriedOverride(plan.overridden, intent, decision, snapshot)
      if (decision.write) plan.replayUpserts[kind].push(decision.value)
      else plan.satisfied.push({ kind, id: intent.id, revision: intent.revision })
      continue
    }
    let value: Record<string, unknown>
    if (current !== undefined) {
      // The MERGE predicate, not raw equality — same livelock rationale as the
      // small-collection planner. Deep: a reply or a flow
      // step a colleague added to the comment/flow this browser edited is
      // kept, as the write pass keeps it (`mergeEntityThreeWay`); the ack
      // (`planDiagramCollectionAck`) decides with the same function.
      const durable = stripUndefined(current) as Record<string, unknown>
      const merged = mergeEntityThreeWay(snapshot, baseline, durable)
      if (deepEqualPlain(merged, durable)) {
        plan.satisfied.push({ kind, id: intent.id, revision: intent.revision })
        continue
      }
      value = merged
    } else {
      value = snapshot
    }
    plan.replayUpserts[kind].push(value)
  }
  return plan
}

// ── persistence — per-tab key + registry, immediate by default ───────────────
//
// Per-tab keys because the alternative is a shared key each tab blindly
// rewrites/deletes: a clean sibling tab would erase the journal of the tab that
// still needs it (the placement journal has this defect today). Each tab only
// ever writes ITS key; the registry is the small discovery index. A registry
// read-modify-write can race between two tabs booting simultaneously — persist
// re-asserts the registration each time, so a lost registration self-heals on
// the next write.

const persistTimers = new Map<string, {
  timer: ReturnType<typeof setTimeout>
  pendingSince: number
}>()
const PERSIST_MAX_WAIT_MS = 500
let softCapWarned = false

export async function persistEntityIntents(store: KvStore, workspaceKey: string): Promise<void> {
  // the durability-journal namespace fix (architect R3-1): a write armed by an earlier session of the
  // active ref, into a namespace it is no longer bound to, is dropped.
  if (isStaleDurabilityStore(store, workspaceKey)) return
  // Cost note: serialize deep-copies EVERY pending
  // snapshot+baseline, and this runs on every tick that records anything —
  // the journal-size-dependent term of the capture cost. DEV-gated no-op.
  const finishSerialize = startClientTimelineMeasure('entity-intents.persist.serialize')
  const serialized = pendingEntityIntents.serialize(workspaceKey)
  finishSerialize({ intents: serialized.length })
  if (serialized.length > ENTITY_INTENT_SOFT_CAP && !softCapWarned) {
    softCapWarned = true
    console.warn(
      `entity intent journal holds ${serialized.length} pending intents; `
      + 'a bulk producer should not run through the crash journal',
    )
  }
  // Registry mutations are ATOMIC single-key updates (one IndexedDB readwrite
  // transaction), never a recompose from an earlier read: a get-then-set here
  // once let a sibling tab's survivor write erase a fresh registration, which
  // stranded that tab's journal key forever after a crash — a silent loss
  // inside the anti-loss mechanism.
  if (serialized.length > 0) {
    await store.set(tabStorageKey(entityIntentTabId), serialized)
    await store.update<string[]>(REGISTRY_KEY, (tabs) =>
      tabs?.includes(entityIntentTabId) ? tabs : [...(tabs ?? []), entityIntentTabId])
  } else {
    await store.del(tabStorageKey(entityIntentTabId))
    await store.update<string[]>(REGISTRY_KEY, (tabs) =>
      (tabs ?? []).filter((tabId) => tabId !== entityIntentTabId))
  }
}

/**
 * Adopt every journaled tab's intents — our own previous page load included (a
 * reload gets a fresh tab id, so recovery IS adoption).
 *
 * A foreign key is emptied only by a CONDITIONAL atomic update: inside the
 * update transaction its current content is compared to exactly what was
 * adopted, and a LIVE sibling that re-recorded since our read keeps its newer
 * content untouched (deleting foreign keys outright, or subtracting the
 * registry from a pre-computed set, would reintroduce the stale-read race the
 * atomic registry exists to prevent, one level up).
 * The registry then loses only the ids whose keys were actually emptied, plus
 * ids whose keys were empty at read time (nothing to lose there — and a live
 * owner re-registers itself on its next persist anyway).
 */
export async function hydrateEntityIntents(store: KvStore, workspaceKey: string): Promise<void> {
  const live = await liveEntityIntentTabs()
  await adoptJournalNamespace(store, workspaceKey, REGISTRY_KEY, tabStorageKey, true, live)
  // The legacy namespaces (storage versions v3 and v2) written by older
  // builds. Same adoption protocol; our tab id never writes there, so every
  // key is foreign.
  for (const prefix of LEGACY_STORAGE_PREFIXES) {
    await adoptJournalNamespace(
      store, workspaceKey, `${prefix}:tabs`, (tabId) => `${prefix}:tab:${tabId}`, false, live,
    )
  }
}

/** An object's or a connection's entry in the journal of a page still open is
 * that page's work: it writes it, and rule A reads it as another tab's. It
 * stays under that page's key, for the page that follows it. */
function ownersWork(entry: SerializedEntityIntent, tabId: string, live: ReadonlySet<string>): boolean {
  return tabId !== entityIntentTabId && live.has(tabId) && isLedgerEntry(entry)
}

/** What the other journals of this browser hold of its objects
 * and connections now, for the replay to compare dates with. */
export async function readOtherLedgers(store: KvStore, workspaceKey: string): Promise<void> {
  const others: unknown[] = []
  for (const { registryKey, keyOfTab } of ENTITY_INTENT_JOURNAL_LAYOUTS) {
    const tabs = await store.get<string[]>(registryKey)
    for (const tabId of Array.isArray(tabs) ? tabs : []) {
      if (tabId === entityIntentTabId && registryKey === REGISTRY_KEY) continue
      const entries = rekeyJournalEntries(await store.get<SerializedEntityIntent[]>(keyOfTab(tabId)), workspaceKey, store.namespace)
      for (const entry of (entries ?? []).filter(isLedgerEntry)) {
        others.push(...((entry as { v?: unknown }).v === undefined ? recordsFromV4([entry], keyOfTab(tabId)) : [entry]))
      }
    }
  }
  pendingEntityIntents.ledgers(workspaceKey).setOthers(others)
}

async function adoptJournalNamespace(
  store: KvStore,
  workspaceKey: string,
  registryKey: string,
  keyOfTab: (tabId: string) => string,
  includeSelf: boolean,
  live: ReadonlySet<string> = new Set(),
): Promise<void> {
  // The protocol lives in tabJournalAdoption.ts, shared with the placement
  // journal.
  await adoptTabJournalNamespace<SerializedEntityIntent>({
    store,
    registryKey,
    keyOfTab,
    ownTabId: entityIntentTabId,
    includeSelf,
    // a sibling ref's records of the same namespace are ours.
    hydrate: (entries, tabId) => pendingEntityIntents.hydrate(workspaceKey,
      withoutLiveTabsHolds(rekeyJournalEntries(entries.filter((entry) => !ownersWork(entry, tabId, live)), workspaceKey, store.namespace),
        live, entityIntentTabId), keyOfTab(tabId)),
    rehome: () => persistEntityIntents(store, workspaceKey),
    contentEquals: deepEqualPlain,
    leftToOwner: (entries, tabId) => {
      const held = heldByLiveTabs(entries, live, entityIntentTabId)
      return entries.filter((entry) => held.includes(entry) || ownersWork(entry, tabId, live))
    },
  })
}

/**
 * Persist NOW — the default for entity intents. Entity edits are discrete
 * commits, not a pointer stream: one immediate IndexedDB write per edit is
 * cheap, and it closes the capture→persist crash window the debounced variant
 * leaves open (a hard kill fires no pagehide).
 */
export function persistEntityIntentsNow(store: KvStore, workspaceKey: string): void {
  const pending = persistTimers.get(workspaceKey)
  if (pending) clearTimeout(pending.timer)
  persistTimers.delete(workspaceKey)
  void persistEntityIntents(store, workspaceKey).catch((error) => {
    console.warn('pending entity intent persistence failed', error)
  })
}

/** Coalescing variant for the one genuinely bursty producer (per-keystroke field
 * editing re-records the same entity): first write immediate, subsequent ones
 * within the window coalesce, 500 ms ceiling. */
export function schedulePersistEntityIntents(
  store: KvStore,
  workspaceKey: string,
  delayMs = 50,
): void {
  const pending = persistTimers.get(workspaceKey)
  if (!pending) {
    // Leading edge: nothing in flight for this workspace → do not wait at all.
    persistEntityIntentsNow(store, workspaceKey)
    // Arm a trailing write so re-records during the leading write's own
    // lifetime still land; it becomes a cheap no-op when nothing changed.
    const timer = setTimeout(() => {
      persistTimers.delete(workspaceKey)
      void persistEntityIntents(store, workspaceKey).catch((error) => {
        console.warn('pending entity intent persistence failed', error)
      })
    }, delayMs)
    persistTimers.set(workspaceKey, { timer, pendingSince: Date.now() })
    return
  }
  clearTimeout(pending.timer)
  const now = Date.now()
  const maxWaitRemaining = Math.max(0, PERSIST_MAX_WAIT_MS - (now - pending.pendingSince))
  const timer = setTimeout(() => {
    persistTimers.delete(workspaceKey)
    void persistEntityIntents(store, workspaceKey).catch((error) => {
      console.warn('pending entity intent persistence failed', error)
    })
  }, Math.min(delayMs, maxWaitRemaining))
  persistTimers.set(workspaceKey, { timer, pendingSince: pending.pendingSince })
}

export async function flushEntityIntentPersistence(
  store: KvStore,
  workspaceKey: string,
): Promise<void> {
  const pending = persistTimers.get(workspaceKey)
  if (pending) clearTimeout(pending.timer)
  persistTimers.delete(workspaceKey)
  await persistEntityIntents(store, workspaceKey)
}

/**
 * THE ordering that makes the journal a journal: the carrier document is
 * flushed FIRST, the intents are forgotten second, the forgetting is persisted
 * third. It lives here — in one unit-tested function — rather than inlined at
 * each bridge call site, where a "forget before flush" error is untestable. A
 * flush that never settles must keep the intents forever; a flush that rejects
 * must propagate without forgetting anything.
 */
export async function forgetIntentsOnceDurable(
  flushCarrier: () => Promise<unknown>,
  forget: () => void,
  persist: () => Promise<void>,
): Promise<void> {
  await flushCarrier()
  forget()
  await persist()
}
