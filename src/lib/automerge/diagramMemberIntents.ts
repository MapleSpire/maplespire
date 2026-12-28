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

import { workspaceKvStore, type KvStore } from '../modelQuery/kvStore'
import {
  cloneSentMark,
  deepEqualPlain,
  entityIntentTabId,
  isSentMark,
  liveEntityIntentTabs,
  type SentCarrier,
  type SentMark,
} from './entityIntents'
import { adoptTabJournalNamespace } from './tabJournalAdoption'
import { PINNED_WORKSPACE_FIELD, isStaleDurabilityStore, rekeyJournalEntries } from './durabilityNamespace'

/**
 * The journal of what the user puts on, or takes off, a diagram.
 *
 * A diagram's members live in three lists of its DiagramDoc (and their copy in
 * the registry). The gesture was remembered in memory only (`localDocEdits`),
 * written into the documents of the version the tab was on, and forgotten: when
 * the default version moved, the entity followed and its place on the diagram
 * did not (`bridgeDiagramMembershipCarry.test.ts`, 28 of 28 red on d7a275e30).
 *
 * One flat record per (diagram, list, member), latest gesture wins. A record is
 * in ONE stage, read off its fields:
 *  - pending: neither `sent` nor `heldIn`. Counted by the badge, replayed;
 *  - sent: the documents carrying it were flushed locally, no server confirmed
 *    it yet (`SentMark`, same contract as the entity and placement journals);
 *  - held: confirmed by `heldIn`, a version that is no longer the default. Owed
 *    to the next one, not counted.
 */

export const MEMBER_LISTS = ['objectIds', 'connectionIds', 'groupIds'] as const
export type MemberList = (typeof MEMBER_LISTS)[number]

export interface MemberLayout {
  position: { x: number; y: number }
  size: { width: number; height: number }
}

/** The gesture, as the capture sees it. */
export interface MemberGesture {
  diagramId: string
  diagramName: string
  list: MemberList
  id: string
  entityName: string
  /** Wanted: on the diagram, or off it. */
  present: boolean
  /** A connection's ends, read when the gesture was made. */
  fromId?: string
  toId?: string
  layout?: MemberLayout
  layout3d?: MemberLayout
  /** Where it was when the user took it off. Kept when they put it on again
   * before any write: put back elsewhere, the new place is theirs to save. */
  leftAt?: Pick<MemberGesture, 'layout' | 'layout3d'>
  /** Taking an object or a group off: the connections that left with it. */
  removedWith?: string[]
  /** The DiagramDoc the gesture was made on, and its first change: what tells
   * a copy by value from a copy with the whole history. */
  sourceDocId?: string
  sourceFirstChange?: string
  /** `landscapeId/versionId` the gesture was made in. */
  writtenInWorkspace?: string
}

export interface DiagramMemberIntent extends MemberGesture {
  workspaceKey: string
  /** Present before the series of gestures no server confirmed. */
  base: boolean
  /** Per document id: its heads right after a write pass expressed this
   * gesture there. A document whose history holds them needs nothing more,
   * whatever a colleague did to it since. */
  expressedIn?: Record<string, string[]>
  /** Came from another version: decided against the copy, not just applied. */
  carried?: true
  sent?: SentMark
  /** Marked sent (or already so) while the default was another version. */
  keptByHold?: true
  heldIn?: string
  /** Two tabs made opposite gestures and their order is unknown: the member is
   * kept, and taking it off is offered for confirmation. */
  contested?: true
  revision: number
  recordedAt: number
  /** The tab that made the gesture. With `recordedAt`, what names it. */
  by: string
  /** The tab that holds the record now. */
  owner: string
}

export type MemberStage = 'pending' | 'sent' | 'held'

export function memberStage(record: DiagramMemberIntent): MemberStage {
  if (record.heldIn !== undefined) return 'held'
  return record.sent ? 'sent' : 'pending'
}

export function memberKey(record: Pick<MemberGesture, 'diagramId' | 'list' | 'id'>): string {
  return JSON.stringify([record.diagramId, record.list, record.id])
}

/** The version a record's last write belongs to; null when nothing says. */
function workspaceOf(record: DiagramMemberIntent): string | null {
  return record.heldIn ?? record.sent?.workspace ?? record.writtenInWorkspace ?? null
}

function clone(record: DiagramMemberIntent): DiagramMemberIntent {
  return JSON.parse(JSON.stringify(record)) as DiagramMemberIntent
}

function isMemberIntent(value: unknown): value is DiagramMemberIntent {
  const v = value as Partial<DiagramMemberIntent> | null
  return !!v && typeof v === 'object' && typeof v.workspaceKey === 'string' && typeof v.diagramId === 'string'
    && typeof v.id === 'string' && typeof v.present === 'boolean' && typeof v.revision === 'number'
    && typeof v.recordedAt === 'number' && (MEMBER_LISTS as readonly unknown[]).includes(v.list)
}

export class DiagramMemberIntents {
  private revision = 0
  private readonly byWorkspace = new Map<string, Map<string, DiagramMemberIntent>>()
  /** The version whose confirmations are kept instead of forgotten. */
  private readonly holdingIn = new Map<string, string>()
  /** Mark order on a per-page counter; hydrated SENT records read 0. */
  private sentSequence = 0
  private readonly sentAt = new Map<string, Map<string, number>>()
  private readonly tabId: string

  constructor(tabId: string = entityIntentTabId) {
    this.tabId = tabId
  }

  get sentSequenceNow(): number {
    return this.sentSequence
  }

  /** The latest gesture on this member. It starts afresh (nothing expressed,
   * nothing sent) but keeps the base of the series it continues. */
  record(workspaceKey: string, gesture: MemberGesture, now: number = Date.now()): DiagramMemberIntent {
    const earlier = this.records(workspaceKey).get(memberKey(gesture))
    const unwritten = earlier && !earlier.expressedIn && !earlier.sent ? earlier.leftAt : undefined
    const leftAt = unwritten ?? gesture.leftAt
    const record = clone({
      ...gesture,
      ...(leftAt ? { leftAt } : {}),
      workspaceKey,
      base: earlier ? earlier.base : !gesture.present,
      revision: ++this.revision,
      recordedAt: now,
      by: this.tabId,
      owner: this.tabId,
    })
    this.put(workspaceKey, record)
    return record
  }

  /** The place of a member the user put on this diagram and moved since. True
   * when a record changed. */
  notePlace(workspaceKey: string, diagramId: string, place: (id: string) => Pick<MemberGesture, 'layout' | 'layout3d'>): boolean {
    let changed = false
    for (const [key, record] of this.records(workspaceKey)) {
      if (record.diagramId !== diagramId || !record.present || record.list === 'connectionIds') continue
      const { layout = record.layout, layout3d = record.layout3d } = place(record.id)
      if (deepEqualPlain(layout, record.layout) && deepEqualPlain(layout3d, record.layout3d)) continue
      this.records(workspaceKey).set(key, clone({ ...record, layout, layout3d }))
      changed = true
    }
    return changed
  }

  /** The ENTITY was deleted from the model: there is nothing left to put on a
   * diagram. What was taken off stays recorded (a delete can be undone, or
   * held back by the next version, and the member must still be off). */
  forgetPresent(workspaceKey: string, list: MemberList, ids: ReadonlySet<string>): number {
    return this.forgetWhere(workspaceKey, (record) => record.present && record.list === list && ids.has(record.id))
  }

  /** Every record of a diagram, whatever its stage. */
  ofDiagram(workspaceKey: string, diagramId: string): DiagramMemberIntent[] {
    return this.all(workspaceKey).filter((record) => record.diagramId === diagramId)
  }

  /** These records, unless a newer gesture replaced them. */
  settle(workspaceKey: string, settled: readonly DiagramMemberIntent[]): number {
    const revisions = new Map(settled.map((record) => [memberKey(record), record.revision]))
    return this.forgetWhere(workspaceKey, (record) => revisions.get(memberKey(record)) === record.revision)
  }

  pending(workspaceKey: string, diagramId?: string): DiagramMemberIntent[] {
    return this.all(workspaceKey)
      .filter((record) => memberStage(record) === 'pending' && (diagramId === undefined || record.diagramId === diagramId))
  }

  pendingDiagramIds(workspaceKey: string): string[] {
    return [...new Set(this.pending(workspaceKey).map((record) => record.diagramId))]
  }

  pendingCount(workspaceKey: string): number {
    return this.pending(workspaceKey).length
  }

  sentCount(workspaceKey: string): number {
    return this.all(workspaceKey).filter((record) => memberStage(record) === 'sent').length
  }

  /**
   * A write pass expressed these records in `document`, whose heads are now
   * `heads`. From here on that document is the one the gesture was made on.
   * Call it in the same task as the write, even when the pass changed nothing.
   */
  noteExpressed(
    workspaceKey: string,
    written: readonly DiagramMemberIntent[],
    document: { id: string; heads: readonly string[]; firstChange?: string },
  ): void {
    for (const item of written) {
      const record = this.current(workspaceKey, item)
      if (!record) continue
      const { sourceFirstChange: _first, ...rest } = record
      this.records(workspaceKey).set(memberKey(record), {
        ...rest,
        expressedIn: { ...record.expressedIn, [document.id]: [...document.heads] },
        sourceDocId: document.id,
        ...(document.firstChange ? { sourceFirstChange: document.firstChange } : {}),
      })
    }
  }

  /** The documents carrying these records were flushed locally. */
  markSent(workspaceKey: string, items: readonly DiagramMemberIntent[], mark: SentMark): void {
    for (const item of items) {
      const record = this.current(workspaceKey, item)
      if (!record || memberStage(record) === 'held') continue
      const { carried: _carried, writtenInWorkspace, ...rest } = record
      const written = mark.workspace ?? writtenInWorkspace
      const held = mark.workspace !== null && this.holdingIn.get(workspaceKey) === mark.workspace
      this.put(workspaceKey, { ...rest, ...(written ? { writtenInWorkspace: written } : {}), sent: cloneSentMark(mark), ...(held ? { keptByHold: true as const } : {}) })
      this.marks(workspaceKey).set(memberKey(record), ++this.sentSequence)
    }
  }

  sentWorkspaces(workspaceKey: string): string[] {
    const named = this.all(workspaceKey)
      .filter((record) => memberStage(record) === 'sent')
      .map((record) => record.sent!.workspace)
    return [...new Set(named.filter((workspace): workspace is string => typeof workspace === 'string'))]
  }

  /** One carrier per document, its latest capture. */
  sentCarriers(workspaceKey: string, workspace: string | null, throughSequence: number = Number.POSITIVE_INFINITY): SentCarrier[] {
    const latest = new Map<string, { order: [number, number]; carrier: SentCarrier }>()
    for (const { record, sequence } of this.releasable(workspaceKey, workspace, throughSequence)) {
      for (const carrier of record.sent!.carriers) {
        const known = latest.get(carrier.documentId)
        if (!known || sequence > known.order[0] || (sequence === known.order[0] && record.revision > known.order[1])) {
          latest.set(carrier.documentId, { order: [sequence, record.revision], carrier })
        }
      }
    }
    return [...latest.values()].map(({ carrier }) => ({ documentId: carrier.documentId, heads: [...carrier.heads] }))
  }

  /** The server confirmed: forgotten, or held when the default is elsewhere. */
  releaseSent(
    workspaceKey: string,
    workspace: string | null,
    durable: (carrier: SentCarrier) => boolean,
    throughSequence: number = Number.POSITIVE_INFINITY,
  ): number {
    let released = 0
    for (const { key, record } of this.releasable(workspaceKey, workspace, throughSequence)) {
      const sent = record.sent!
      if (!sent.carriers.every(durable)) continue
      released += 1
      if (sent.workspace !== null && (record.keptByHold || this.holdingIn.get(workspaceKey) === sent.workspace)) {
        const { keptByHold: _kept, ...rest } = record
        this.put(workspaceKey, { ...rest, heldIn: sent.workspace })
      } else this.drop(workspaceKey, key)
    }
    return released
  }

  /** See the entity journal's `holdReleasesIn`. How many records were stamped
   * now: the caller persists. */
  holdReleasesIn(workspaceKey: string, workspace: string | null): number {
    if (workspace === null) {
      this.holdingIn.delete(workspaceKey)
      return 0
    }
    this.holdingIn.set(workspaceKey, workspace)
    let stamped = 0
    for (const [key, record] of this.records(workspaceKey)) {
      if (memberStage(record) !== 'sent' || record.sent!.workspace !== workspace || record.keptByHold) continue
      this.records(workspaceKey).set(key, { ...record, keptByHold: true })
      stamped += 1
    }
    return stamped
  }

  /** What a hold left for `workspace`. */
  keptFor(workspaceKey: string, workspace: string): number {
    return this.all(workspaceKey)
      .filter((record) => record.heldIn === workspace || (record.keptByHold && record.sent?.workspace === workspace)).length
  }

  /** The default is back on `workspace`: what was kept is durable in it. */
  forgetHeldIn(workspaceKey: string, workspace: string): number {
    if (this.holdingIn.get(workspaceKey) === workspace) this.holdingIn.delete(workspaceKey)
    let changed = this.forgetWhere(workspaceKey, (record) => record.heldIn === workspace)
    for (const [key, record] of this.records(workspaceKey)) {
      if (!record.keptByHold || record.sent?.workspace !== workspace) continue
      const { keptByHold: _kept, ...rest } = record
      this.records(workspaceKey).set(key, rest)
      changed += 1
    }
    return changed
  }

  /**
   * The session's documents are `booted`'s: what was expressed in another
   * version only is pending again, carried. `left`: the version a follow has
   * just left, for a record that names none. Returns the diagrams concerned.
   */
  requeueSent(workspaceKey: string, booted: string, left: string | null = null): string[] {
    const diagrams = new Set<string>()
    for (const record of this.all(workspaceKey)) {
      const workspace = workspaceOf(record) ?? (record.carried ? null : left)
      if (workspace === null || workspace === booted) continue
      const { sent: _sent, heldIn: _held, keptByHold: _kept, writtenInWorkspace: _in, ...rest } = record
      this.put(workspaceKey, { ...rest, carried: true, revision: ++this.revision })
      diagrams.add(record.diagramId)
    }
    return [...diagrams]
  }

  /** As the other journals' `forgetPinnedElsewhere`. */
  forgetPinnedElsewhere(workspaceKey: string, workspace: string): number {
    return this.forgetWhere(workspaceKey, (record) => {
      const pin = (record as unknown as Record<string, unknown>)[PINNED_WORKSPACE_FIELD]
      return typeof pin === 'string' && pin !== workspace
    })
  }

  serialize(workspaceKey: string): DiagramMemberIntent[] {
    return this.all(workspaceKey).map((record) => clone({ ...record, owner: this.tabId }))
  }

  /**
   * Read back from the disk. The latest gesture wins, by wall clock (tabs of
   * one browser share it). Two OPPOSITE gestures of two tabs at the same
   * instant have no order: the member is kept and marked `contested`.
   */
  hydrate(workspaceKey: string, serialized: readonly unknown[] | undefined): void {
    for (const source of serialized ?? []) {
      if (!isMemberIntent(source) || source.workspaceKey !== workspaceKey) continue
      const { sent, ...unmarked } = clone(source)
      const read: DiagramMemberIntent = { ...unmarked, owner: this.tabId, ...(isSentMark(sent) ? { sent } : {}) }
      this.revision = Math.max(this.revision, read.revision)
      const known = this.records(workspaceKey).get(memberKey(read))
      if (!known) { this.put(workspaceKey, read); continue }
      if (known.recordedAt === read.recordedAt && known.by !== read.by && known.present !== read.present) {
        this.put(workspaceKey, { ...(known.present ? known : read), contested: true })
        continue
      }
      const newer = read.recordedAt !== known.recordedAt ? read.recordedAt > known.recordedAt : read.revision > known.revision
      if (newer) this.put(workspaceKey, read)
    }
  }

  /**
   * Compare the pending records `judged` accepts with the last gesture any tab
   * of this browser made on the same member. An older one is dropped: the later
   * gesture is its own tab's to carry. Opposite at the same instant: no order,
   * the member is kept and marked `contested`. Returns what changed.
   */
  arbitrate(
    workspaceKey: string, last: LastMemberGestures, judged: (record: DiagramMemberIntent) => boolean, now: number = Date.now(),
  ): DiagramMemberIntent[] {
    const changed: DiagramMemberIntent[] = []
    for (const record of this.pending(workspaceKey).filter(judged)) {
      const other = last[memberKey(record)]
      if (!other || other.by === record.by || other.recordedAt < record.recordedAt) continue
      // The clock was set back since: that date orders nothing.
      if (other.recordedAt > now) continue
      if (other.present === record.present) {
        // The same gesture, later: the place it gave stands too.
        if (record.present && record.leftAt && other.recordedAt > record.recordedAt) this.records(workspaceKey).set(memberKey(record), { ...record, leftAt: undefined })
        continue
      }
      if (other.recordedAt > record.recordedAt) this.drop(workspaceKey, memberKey(record))
      else if (record.contested) continue
      else {
        // Now wanted on: what the documents said of the removal is not that.
        const { expressedIn: _expressed, ...rest } = record
        this.put(workspaceKey, { ...rest, present: true, contested: true, revision: ++this.revision })
      }
      changed.push(record)
    }
    return changed
  }

  /** Test seam: what closing the tab leaves in memory. */
  __forgetInMemoryForTest(workspaceKey: string): void {
    this.byWorkspace.delete(workspaceKey)
    this.sentAt.delete(workspaceKey)
    this.holdingIn.delete(workspaceKey)
  }

  private records(workspaceKey: string): Map<string, DiagramMemberIntent> {
    let records = this.byWorkspace.get(workspaceKey)
    if (!records) this.byWorkspace.set(workspaceKey, records = new Map())
    return records
  }

  private marks(workspaceKey: string): Map<string, number> {
    let marks = this.sentAt.get(workspaceKey)
    if (!marks) this.sentAt.set(workspaceKey, marks = new Map())
    return marks
  }

  private all(workspaceKey: string): DiagramMemberIntent[] {
    return [...this.records(workspaceKey).values()]
  }

  /** The stored record `item` was read from; undefined once a newer gesture
   * replaced it. */
  private current(workspaceKey: string, item: DiagramMemberIntent): DiagramMemberIntent | undefined {
    const record = this.records(workspaceKey).get(memberKey(item))
    return record?.revision === item.revision ? record : undefined
  }

  /** A stage change forgets the mark order of the previous one. */
  private put(workspaceKey: string, record: DiagramMemberIntent): void {
    this.marks(workspaceKey).delete(memberKey(record))
    this.records(workspaceKey).set(memberKey(record), record)
  }

  private drop(workspaceKey: string, key: string): void {
    this.marks(workspaceKey).delete(key)
    this.records(workspaceKey).delete(key)
  }

  private forgetWhere(workspaceKey: string, match: (record: DiagramMemberIntent) => boolean): number {
    const keys = this.all(workspaceKey).filter(match).map(memberKey)
    for (const key of keys) this.drop(workspaceKey, key)
    return keys.length
  }

  private releasable(workspaceKey: string, workspace: string | null, throughSequence: number) {
    const marks = this.marks(workspaceKey)
    return [...this.records(workspaceKey)]
      .map(([key, record]) => ({ key, record, sequence: marks.get(key) ?? 0 }))
      .filter(({ record, sequence }) => memberStage(record) === 'sent' && sequence <= throughSequence
        && (record.sent!.workspace === workspace || record.sent!.workspace === null))
  }
}

export const diagramMemberIntents = new DiagramMemberIntents()

// ── the last gesture on each member, shared by the tabs of this browser ─────

export type LastMemberGestures = Record<string, Pick<DiagramMemberIntent, 'present' | 'recordedAt' | 'by'>>

/** Under the TEXT of the ref, which does not move when the default does. */
const LAST_GESTURES_KEY = 'diagram-member-last-gestures:v1'
/** Past either, a gesture is no longer compared across tabs. */
const LAST_GESTURES_MAX = 5_000
const LAST_GESTURES_MAX_AGE_MS = 30 * 24 * 3_600_000

/** Outlives the records: a tab that is done with its gesture must still be
 * heard by one that carries an older, opposite one. */
export async function noteLastGestures(workspaceKey: string, records: readonly DiagramMemberIntent[]): Promise<void> {
  if (records.length === 0) return
  await workspaceKvStore(workspaceKey).update<LastMemberGestures>(LAST_GESTURES_KEY, (stored) => {
    const now = Date.now()
    // One dated in the future comes from before the clock was set back.
    const next: LastMemberGestures = Object.fromEntries(Object.entries(stored ?? {}).filter(([, { recordedAt }]) => recordedAt <= now))
    for (const record of records) {
      const key = memberKey(record)
      const known = next[key]
      // At the same instant, keeping the member is the safe answer.
      if (known && (known.recordedAt > record.recordedAt || (known.recordedAt === record.recordedAt && known.by !== record.by && known.present))) continue
      next[key] = { present: record.present, recordedAt: record.recordedAt, by: record.by }
    }
    const oldest = now - LAST_GESTURES_MAX_AGE_MS
    const kept = Object.entries(next).filter(([, { recordedAt }]) => recordedAt > oldest)
    if (kept.length > LAST_GESTURES_MAX) kept.sort(([, a], [, b]) => b.recordedAt - a.recordedAt).length = LAST_GESTURES_MAX
    return Object.fromEntries(kept)
  })
}

export async function lastGestures(workspaceKey: string): Promise<LastMemberGestures> {
  return await workspaceKvStore(workspaceKey).get<LastMemberGestures>(LAST_GESTURES_KEY) ?? {}
}

// ── persistence: one key per tab, a registry of the tabs ────────────────────

const STORAGE_PREFIX = 'pending-diagram-member-intents:v1'
const REGISTRY_KEY = `${STORAGE_PREFIX}:tabs`
const tabStorageKey = (tabId: string) => `${STORAGE_PREFIX}:tab:${tabId}`

/** What a namespace move (`durabilityJournalMove.ts`) must carry. */
export const DIAGRAM_MEMBER_JOURNAL_LAYOUT = { registryKey: REGISTRY_KEY, keyOfTab: tabStorageKey } as const

/** Adopts what closed tabs left. A tab still open keeps its own records: it
 * holds them in memory and carries them itself. */
export async function hydrateDiagramMemberIntents(store: KvStore, workspaceKey: string): Promise<void> {
  const live = await liveEntityIntentTabs()
  const ofLiveTab = (entry: DiagramMemberIntent) => entry.owner !== entityIntentTabId && live.has(entry.owner)
  await adoptTabJournalNamespace<DiagramMemberIntent>({
    store,
    registryKey: REGISTRY_KEY,
    keyOfTab: tabStorageKey,
    ownTabId: entityIntentTabId,
    includeSelf: true,
    hydrate: (entries) => diagramMemberIntents.hydrate(workspaceKey,
      rekeyJournalEntries(entries.filter((entry) => !ofLiveTab(entry)), workspaceKey, store.namespace)),
    rehome: () => persistDiagramMemberIntents(store, workspaceKey),
    contentEquals: deepEqualPlain,
    leftToOwner: (entries) => entries.filter(ofLiveTab),
  })
}

export async function persistDiagramMemberIntents(store: KvStore, workspaceKey: string): Promise<void> {
  if (isStaleDurabilityStore(store, workspaceKey)) return
  const serialized = diagramMemberIntents.serialize(workspaceKey)
  if (serialized.length > 0) {
    await store.set(tabStorageKey(entityIntentTabId), serialized)
    await store.update<string[]>(REGISTRY_KEY, (tabs) =>
      tabs?.includes(entityIntentTabId) ? tabs : [...(tabs ?? []), entityIntentTabId])
  } else {
    await store.del(tabStorageKey(entityIntentTabId))
    await store.update<string[]>(REGISTRY_KEY, (tabs) => (tabs ?? []).filter((tabId) => tabId !== entityIntentTabId))
  }
}

/** A gesture is one discrete commit: written at once, never debounced (a hard
 * kill fires no pagehide). */
export function persistDiagramMemberIntentsNow(store: KvStore, workspaceKey: string): void {
  void persistDiagramMemberIntents(store, workspaceKey).catch((error) => {
    console.warn('pending diagram member persistence failed', error)
  })
}
